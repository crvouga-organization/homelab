import type { BenchmarkResult } from './assumptions';
import { LENGTHS, lengthName } from './memory';
import { sum } from './metrics';
import { Prompts, type Prompted } from './prompts';
import {
  checked,
  engineMetrics,
  Observer,
  send,
  summarizeRun,
  type About,
  type BenchmarkRun,
  type Outcome,
  type RunnerOptions,
  type RunnerServices,
} from './runner';

/** Every length of context at every number of requests at once: what the
 * replay takes its speeds from. In each cell the requests come twice, first
 * with prompts no cache has, then with the same ones a little longer, as an
 * agent's next request is. */
export const CONCURRENCIES = [1, 2, 4, 8, 16, 32, 64];
const OUTPUT = 256;
/** Tokens the second prompt has more: a tool's answer. */
const MORE = 1024;
/** Left free for what a chat template adds. */
const MARGIN = 256;

export interface Cell {
  context: number;
  concurrency: number;
  /** Why it was not run: closed phrases. */
  skipped: string | null;
  cold: BenchmarkRun | null;
  warm: BenchmarkRun | null;
  /** The speeds of all streams added up, when all wrote at once. */
  decodeTokensPerSecond: number | null;
  /** All prompts over the time until the last had its first token. */
  coldTokensPerSecond: number | null;
}

type Sent = Outcome & { due: number };

/** Output of all streams together, if there was a time when all wrote. */
function together(sent: Sent[]): number | null {
  const wrote = sent.filter(
    (entry): entry is Sent & { first: number } =>
      entry.ok && entry.first !== null && entry.output > 1
  );
  if (!wrote.length || wrote.length < sent.length) return null;
  const from = Math.max(...wrote.map(({ first }) => first));
  const to = Math.min(...wrote.map(({ end }) => end));
  if (to <= from) return null;
  return sum(
    wrote.map(
      ({ first, end, output }) =>
        ((output - 1) * 1000) / Math.max(1, end - first)
    )
  );
}

async function burst(
  asked: (Prompted & { tokens: number })[],
  prompts: Prompts,
  options: RunnerOptions,
  services: RunnerServices
): Promise<{ sent: Sent[]; run: BenchmarkRun }> {
  const texts = asked.map((request) => prompts.of(request, request.tokens));
  const observer = new Observer(options, services);
  await observer.start();
  const due = services.now();
  const sent = await Promise.all(
    texts.map(async (prompt) => ({
      ...(await send({ prompt, output: OUTPUT }, options, services)),
      due,
    }))
  );
  const seconds = (Math.max(...sent.map(({ end }) => end)) - due) / 1000;
  const observed = await observer.stop();
  return {
    sent,
    run: {
      ...summarizeRun('sweep', sent, { skipped: 0, seconds }),
      ...observed,
    },
  };
}

async function cell(
  [context, concurrency]: readonly [number, number],
  words: number,
  options: RunnerOptions,
  services: RunnerServices
): Promise<Cell> {
  const second = context - OUTPUT - MARGIN;
  const first = second - MORE;
  const requests = Array.from({ length: concurrency }, (_, index) => ({
    // No two cells share a prompt, whatever ran before.
    session: context * 1000 + concurrency * 100 + index,
    epoch: 0,
    base: null,
    prompt: second,
  }));
  const prompts = new Prompts(requests, words);
  const of = (tokens: number) =>
    burst(
      requests.map((request) => ({ ...request, tokens })),
      prompts,
      options,
      services
    );
  const cold = await of(first);
  const warm = await of(second);
  const firsts = cold.sent.flatMap(({ ok, first, due }) =>
    ok && first !== null ? [first - due] : []
  );
  const read = sum(
    cold.sent.map(({ ok, prompt, cached }) => (ok ? prompt - cached : 0))
  );
  return {
    context,
    concurrency,
    skipped: null,
    cold: cold.run,
    warm: warm.run,
    decodeTokensPerSecond: together(warm.sent),
    coldTokensPerSecond:
      firsts.length === concurrency
        ? (read * 1000) / Math.max(1, ...firsts)
        : null,
  };
}

/** Runs the cells the smallest first, so that a limit on the time leaves out
 * the dearest. */
export async function sweep(
  options: RunnerOptions,
  services: RunnerServices,
  words: number,
  lengths: readonly number[] = LENGTHS
): Promise<Cell[]> {
  checked(options);
  const until = services.now() + (options.minutes ?? Infinity) * 60_000;
  const capacity = (await engineMetrics(options, services))?.capacity ?? null;
  const grid = lengths
    .flatMap((context) =>
      CONCURRENCIES.filter((count) => count <= options.concurrency).map(
        (count) => [context, count] as const
      )
    )
    .sort(([a, x], [b, y]) => a * x - b * y || a - b);
  const cells: Cell[] = [];
  for (const [context, concurrency] of grid) {
    const skipped =
      context > options.context
        ? 'longer than the endpoint takes'
        : capacity !== null && context * concurrency > capacity
          ? 'more than the KV cache holds'
          : services.now() > until
            ? 'out of time'
            : null;
    const made = skipped
      ? {
          context,
          concurrency,
          skipped,
          cold: null,
          warm: null,
          decodeTokensPerSecond: null,
          coldTokensPerSecond: null,
        }
      : await cell([context, concurrency], words, options, services);
    cells.push(made);
  }
  return cells;
}

/** The cells in the form the assumptions import. */
export const sweepResults = (
  cells: Cell[],
  about: Omit<About, 'concurrency'>
): BenchmarkResult[] =>
  cells.flatMap((entry) => {
    const { cold, warm, context, concurrency } = entry;
    if (!cold || !warm || !warm.outputTokensPerSecond) return [];
    const spread = (summary: BenchmarkRun['firstToken']) =>
      summary && { median: summary.median, p95: summary.p95 };
    return [
      {
        ...about,
        concurrency,
        promptTokens: context,
        outputTokensPerSecond: warm.outputTokensPerSecond,
        decodeTokensPerSecond: entry.decodeTokensPerSecond,
        promptTokensPerSecond: entry.coldTokensPerSecond,
        firstTokenSeconds: spread(cold.firstToken),
        interTokenSeconds: spread(warm.interToken),
        queueSeconds: cold.engineQueue,
        cacheHitRate: warm.engineReuse ?? warm.prefixReuse,
        memoryGiB: warm.memoryGiB ?? cold.memoryGiB,
        source: `homelab workload, sweep, ${lengthName(context)} × ${concurrency}`,
      },
    ];
  });

/** The shortest prompt a cell can be made of. */
const SHORTEST = 4096;

/** The contexts half, 90%, 95% and 99% of the recorded requests stay within,
 * in whole thousands of tokens. */
export function recordedLengths(contexts: readonly number[]): number[] {
  const sorted = contexts.filter((tokens) => tokens > 0).sort((a, b) => a - b);
  if (!sorted.length) return [];
  return [
    ...new Set(
      [0.5, 0.9, 0.95, 0.99].map((share) => {
        const at = sorted[Math.ceil(share * sorted.length) - 1]!;
        return Math.max(SHORTEST, Math.ceil(at / 1024) * 1024);
      })
    ),
  ];
}
