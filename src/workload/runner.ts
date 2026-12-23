import { isIP } from 'node:net';
import { z } from 'zod';
import type { BenchmarkResult } from './assumptions';
import {
  BENCHMARK_VERSION,
  PROFILES,
  type Benchmark,
  type BenchmarkRequest,
} from './benchmark';
import { row, list } from './collect/names';
import { share, sum } from './metrics';
import { summarize, type Summary } from './statistics';

/** Sends an exported load test to an endpoint that speaks the OpenAI chat
 * API. It is the only part of the profiler that talks to a model, and it
 * refuses any that is not on this network unless told otherwise. */
export interface RunnerServices {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

export interface RunnerOptions {
  endpoint: string;
  model: string;
  /** The most requests at once. */
  concurrency: number;
  /** The most requests started in any minute. */
  rate: number;
  /** Requests to send at all. */
  most: number;
  /** The longest prompt and reply the endpoint takes. */
  context: number;
  allowExternal: boolean;
  key?: string;
}

const REQUEST_TIMEOUT_MS = 1_800_000;

function privateAddress(host: string): boolean {
  if (isIP(host) === 6) return host === '::1' || /^f[cd]/i.test(host);
  const [a, b] = host.split('.').map(Number) as [number, number];
  return (
    a === 127 ||
    a === 10 ||
    (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b < 32) ||
    // Tailscale
    (a === 100 && b >= 64 && b < 128)
  );
}

/** Whether a host is on this machine, this network or this tailnet, by its
 * name alone. A public name is external wherever it leads. */
export function local(endpoint: string): boolean {
  const { hostname } = new URL(endpoint);
  const host = hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) return privateAddress(host);
  return (
    host === 'localhost' ||
    ['.localhost', '.local', '.ts.net'].some((end) => host.endsWith(end))
  );
}

/** Words that most tokenizers take as one token each with their space. */
const WORDS =
  'time year people way day man thing woman life child world school state family student group country problem hand part place case week company system program question work government number night point home water room mother area money story fact month lot right study book eye job word business issue side kind head house service friend father power hour game line end member law car city community name'.split(
    ' '
  );

/** The same seed gives the same words: a session's next prompt begins with
 * its last one, so a prefix cache has what it had in the recording. */
export function syntheticPrompt(
  session: number,
  epoch: number,
  tokens: number
): string {
  let state = (Math.imul(session + 1, 0x9e3779b1) ^ (epoch * 0x85ebca6b)) >>> 0;
  const words = new Array<string>(tokens);
  for (let index = 0; index < tokens; index++) {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    words[index] = WORDS[((mixed ^ (mixed >>> 14)) >>> 0) % WORDS.length]!;
  }
  return words.join(' ');
}

const count = z.number().int().nonnegative();
const workload = z.object({
  version: z.literal(BENCHMARK_VERSION),
  profile: z.enum(PROFILES),
  requests: z.array(
    z.object({
      session: count,
      parent: count.nullable(),
      at: z.number().nonnegative(),
      delay: z.number().nonnegative().nullable(),
      prompt: count.positive().max(4_000_000),
      cached: count,
      epoch: count,
      output: count.positive(),
      reasoning: count.nullable(),
    })
  ),
});

export function readBenchmark(
  text: string
): Pick<Benchmark, 'profile' | 'requests'> {
  try {
    return workload.parse(JSON.parse(text));
  } catch {
    throw new Error('WORKLOAD_BENCHMARK_INVALID');
  }
}

interface Outcome {
  ok: boolean;
  start: number;
  first: number | null;
  end: number;
  prompt: number;
  cached: number;
  output: number;
}

/** Reads a streamed reply to its end, keeping nothing of what it says. */
async function consume(
  response: Response,
  now: () => number
): Promise<Pick<Outcome, 'first' | 'prompt' | 'cached' | 'output'>> {
  const outcome = {
    first: null as number | null,
    prompt: 0,
    cached: 0,
    output: 0,
  };
  let rest = '';
  const decoder = new TextDecoder();
  const take = (line: string) => {
    if (!line.startsWith('data:') || line.includes('[DONE]')) return;
    const chunk = row(JSON.parse(line.slice(5)));
    const delta = row(row(list(chunk['choices'])[0])['delta']);
    if (
      outcome.first === null &&
      ['content', 'reasoning_content', 'reasoning'].some((key) => delta[key])
    )
      outcome.first = now();
    const usage = row(chunk['usage']);
    outcome.prompt = Number(usage['prompt_tokens'] ?? outcome.prompt);
    outcome.output = Number(usage['completion_tokens'] ?? outcome.output);
    outcome.cached = Number(
      row(usage['prompt_tokens_details'])['cached_tokens'] ?? outcome.cached
    );
  };
  for await (const bytes of response.body!) {
    rest += decoder.decode(bytes as Uint8Array, { stream: true });
    const lines = rest.split('\n');
    rest = lines.pop()!;
    lines.forEach(take);
  }
  take(rest);
  return outcome;
}

async function send(
  request: BenchmarkRequest,
  options: RunnerOptions,
  services: RunnerServices
): Promise<Outcome> {
  const start = services.now();
  const failed = {
    ok: false,
    start,
    first: null,
    prompt: 0,
    cached: 0,
    output: 0,
  };
  try {
    const response = await services.fetch(
      `${options.endpoint.replace(/\/+$/, '')}/chat/completions`,
      {
        method: 'POST',
        // A redirect could lead off this network.
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: {
          'content-type': 'application/json',
          ...(options.key ? { authorization: `Bearer ${options.key}` } : {}),
        },
        body: JSON.stringify({
          model: options.model,
          messages: [
            {
              role: 'user',
              content: syntheticPrompt(
                request.session,
                request.epoch,
                request.prompt
              ),
            },
          ],
          max_tokens: request.output,
          temperature: 0,
          stream: true,
          stream_options: { include_usage: true },
          // Engines that know it write the full length; others stop early.
          ignore_eos: true,
        }),
      }
    );
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      return { ...failed, end: services.now() };
    }
    const read = await consume(response, services.now);
    return { ok: true, start, ...read, end: services.now() };
  } catch {
    return { ...failed, end: services.now() };
  }
}

/** Lets through at most so many at once and so many a minute. */
class Gate {
  private readonly started: number[] = [];
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  private turn: Promise<void> = Promise.resolve();

  constructor(
    private readonly options: Pick<RunnerOptions, 'concurrency' | 'rate'>,
    private readonly services: Pick<RunnerServices, 'now' | 'sleep'>
  ) {}

  enter(): Promise<void> {
    // One at a time through the door, so no two take the same place.
    this.turn = this.turn.then(() => this.admit());
    return this.turn;
  }
  private async admit(): Promise<void> {
    while (this.active >= this.options.concurrency)
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    const oldest = this.started.at(-this.options.rate);
    if (oldest !== undefined) {
      const left = oldest + 60_000 - this.services.now();
      if (left > 0) await this.services.sleep(left);
    }
    this.active++;
    this.started.push(this.services.now());
  }
  leave(): void {
    this.active--;
    this.waiting.shift()?.();
  }
}

export interface BenchmarkRun {
  profile: string;
  sent: number;
  failed: number;
  /** Too long for the endpoint, or beyond the number asked for. */
  skipped: number;
  seconds: number;
  firstToken: Summary | null;
  generation: Summary | null;
  prefixReuse: number | null;
  outputTokensPerSecond: number;
  promptTokensPerSecond: number | null;
}

function checked(options: RunnerOptions): void {
  let url: URL;
  try {
    url = new URL(options.endpoint);
  } catch {
    throw new Error('WORKLOAD_ENDPOINT_INVALID');
  }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password)
    throw new Error('WORKLOAD_ENDPOINT_INVALID');
  if (!options.allowExternal && !local(options.endpoint))
    throw new Error('WORKLOAD_ENDPOINT_EXTERNAL');
}

export async function runBenchmark(
  workload: Pick<Benchmark, 'profile' | 'requests'>,
  options: RunnerOptions,
  services: RunnerServices
): Promise<BenchmarkRun> {
  checked(options);
  const requests = workload.requests
    .filter(({ prompt, output }) => prompt + output <= options.context)
    .slice(0, options.most);
  const gate = new Gate(options, services);
  const began = services.now();
  const outcomes: Outcome[] = [];
  const sessions = new Map<number, BenchmarkRequest[]>();
  for (const request of requests)
    sessions.set(request.session, [
      ...(sessions.get(request.session) ?? []),
      request,
    ]);
  // An agent asks again only once it was answered and its tools have run.
  await Promise.all(
    [...sessions.values()].map(async (chain) => {
      let end = -Infinity;
      for (const request of chain) {
        const due = Math.max(began + request.at, end + (request.delay ?? 0));
        const wait = due - services.now();
        if (wait > 0) await services.sleep(wait);
        await gate.enter();
        const outcome = await send(request, options, services);
        gate.leave();
        outcomes.push(outcome);
        ({ end } = outcome);
      }
    })
  );
  return summarizeRun(workload.profile, outcomes, {
    skipped: workload.requests.length - requests.length,
    seconds: (services.now() - began) / 1000,
  });
}

function summarizeRun(
  profile: string,
  outcomes: Outcome[],
  { skipped, seconds }: { skipped: number; seconds: number }
): BenchmarkRun {
  const done = outcomes.filter(({ ok }) => ok);
  const prompt = sum(done.map((outcome) => outcome.prompt));
  const cached = sum(done.map((outcome) => outcome.cached));
  const began = done.filter(
    (outcome): outcome is Outcome & { first: number } => outcome.first !== null
  );
  return {
    profile,
    sent: outcomes.length,
    failed: outcomes.length - done.length,
    skipped,
    seconds,
    firstToken: summarize(
      began.map(({ first, start }) => (first - start) / 1000)
    ),
    generation: summarize(
      began.flatMap(({ first, end, output }) =>
        end > first && output > 1 ? [((output - 1) * 1000) / (end - first)] : []
      )
    ),
    prefixReuse: share(cached, prompt),
    outputTokensPerSecond: seconds
      ? sum(done.map(({ output }) => output)) / seconds
      : 0,
    promptTokensPerSecond:
      seconds && prompt > cached ? (prompt - cached) / seconds : null,
  };
}

/** A run in the form the assumptions import. Its rates are what the endpoint
 * carried under this load: only a load that fills it shows what it can. */
export const importable = (
  run: BenchmarkRun,
  about: Pick<
    BenchmarkResult,
    'hardware' | 'model' | 'precision' | 'concurrency'
  >
): BenchmarkResult | null =>
  run.outputTokensPerSecond > 0
    ? {
        ...about,
        outputTokensPerSecond: run.outputTokensPerSecond,
        promptTokensPerSecond: run.promptTokensPerSecond,
        source: `homelab workload, ${run.profile}, ${run.sent - run.failed} requests`,
      }
    : null;
