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
import { readMetrics, type EngineMetrics } from './engine';
import { groupBy, share, sum } from './metrics';
import { Prompts } from './prompts';
import { summarize, type Summary } from './statistics';

/** Sends an exported load test to an endpoint that speaks the OpenAI chat
 * API. It is the only part of the profiler that talks to a model, and it
 * refuses any that is not on this network unless told otherwise. */
export interface RunnerServices {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** GiB in use on the GPU under test, when it can be looked at. */
  memory?: () => Promise<number | null>;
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
  /** Send only the work one of so many replicas would get. */
  replicas?: number;
  /** Start nothing after this many minutes. */
  minutes?: number;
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
      stage: count,
      base: z
        .object({
          stream: z.string().regex(/^(s\d+\.\d+|f\d+)$/),
          tokens: count.positive().max(4_000_000),
        })
        .nullable(),
      warm: count.max(4_000_000),
      service: z.number().nonnegative(),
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

export interface Outcome {
  ok: boolean;
  start: number;
  first: number | null;
  end: number;
  prompt: number;
  cached: number;
  output: number;
  /** The longest pause between two pieces of the reply. */
  pause: number;
}

/** Reads a streamed reply to its end, keeping nothing of what it says. */
async function consume(
  response: Response,
  now: () => number
): Promise<Pick<Outcome, 'first' | 'prompt' | 'cached' | 'output' | 'pause'>> {
  const outcome = {
    first: null as number | null,
    prompt: 0,
    cached: 0,
    output: 0,
    pause: 0,
  };
  let last: number | null = null;
  let rest = '';
  const decoder = new TextDecoder();
  const take = (line: string) => {
    if (!line.startsWith('data:') || line.includes('[DONE]')) return;
    const chunk = row(JSON.parse(line.slice(5)));
    const delta = row(row(list(chunk['choices'])[0])['delta']);
    if (
      ['content', 'reasoning_content', 'reasoning'].some((key) => delta[key])
    ) {
      const at = now();
      outcome.first ??= at;
      if (last !== null) outcome.pause = Math.max(outcome.pause, at - last);
      last = at;
    }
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

export interface Asked {
  prompt: string;
  output: number;
}

export async function send(
  { prompt, output }: Asked,
  options: Pick<RunnerOptions, 'endpoint' | 'model' | 'key'>,
  services: Pick<RunnerServices, 'fetch' | 'now'>
): Promise<Outcome> {
  const start = services.now();
  const failed = {
    ok: false,
    start,
    first: null,
    prompt: 0,
    cached: 0,
    output: 0,
    pause: 0,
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
          messages: [{ role: 'user', content: prompt }],
          max_tokens: output,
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
  /** Seconds, from when the agent asked: the wait for a place included. */
  firstToken: Summary | null;
  /** Tokens a second of one reply. */
  generation: Summary | null;
  /** Seconds for each further token of a reply. */
  interToken: Summary | null;
  /** The longest pause within each reply, seconds. */
  pause: Summary | null;
  /** Seconds a request waited here for a place. */
  held: Summary | null;
  /** Mean seconds a request waited in the engine, by its own clock. */
  engineQueue: number | null;
  /** The most that waited in the engine when it was looked at. */
  mostWaiting: number | null;
  prefixReuse: number | null;
  /** The same as the engine counted it. */
  engineReuse: number | null;
  preemptions: number | null;
  /** GiB in use at most, and the fullest the KV cache was. */
  memoryGiB: number | null;
  cacheUse: number | null;
  outputTokensPerSecond: number;
  promptTokensPerSecond: number | null;
}

export function checked(
  options: Pick<RunnerOptions, 'endpoint' | 'allowExternal'>
): void {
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

const LOOK_MS = 5000;
const METRICS_TIMEOUT_MS = 5000;

/** Asks the engine for its own counts. One without them says nothing. */
export async function engineMetrics(
  options: Pick<RunnerOptions, 'endpoint' | 'key'>,
  services: Pick<RunnerServices, 'fetch'>
): Promise<EngineMetrics | null> {
  try {
    const url = new URL(options.endpoint);
    url.pathname = `${url.pathname.replace(/\/+$/, '').replace(/\/v1$/, '')}/metrics`;
    const response = await services.fetch(url.href, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(METRICS_TIMEOUT_MS),
      headers: options.key ? { authorization: `Bearer ${options.key}` } : {},
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    return readMetrics(await response.text());
  } catch {
    return null;
  }
}

/** Looks at the engine and its GPU from time to time while a test runs. */
export class Observer {
  private before: EngineMetrics | null = null;
  private stopped = false;
  private memory: number | null = null;
  private cache: number | null = null;
  private waiting: number | null = null;

  constructor(
    private readonly options: Pick<RunnerOptions, 'endpoint' | 'key'>,
    private readonly services: RunnerServices
  ) {}

  async start(): Promise<void> {
    this.before = await this.look();
    void this.watch();
  }
  private async watch(): Promise<void> {
    while (!this.stopped) {
      await this.services.sleep(LOOK_MS);
      if (!this.stopped) await this.look();
    }
  }
  private async look(): Promise<EngineMetrics | null> {
    const most = (a: number | null, b: number | null | undefined) =>
      b == null ? a : Math.max(a ?? 0, b);
    const [metrics, memory] = await Promise.all([
      engineMetrics(this.options, this.services),
      this.services.memory?.().catch(() => null) ?? null,
    ]);
    this.memory = most(this.memory, memory);
    this.cache = most(this.cache, metrics?.cache);
    this.waiting = most(this.waiting, metrics?.waiting);
    return metrics;
  }
  /** What the engine counted since the start. */
  async stop(): Promise<
    Pick<
      BenchmarkRun,
      | 'engineQueue'
      | 'mostWaiting'
      | 'engineReuse'
      | 'preemptions'
      | 'memoryGiB'
      | 'cacheUse'
    >
  > {
    this.stopped = true;
    const after = await this.look();
    const since = (name: keyof EngineMetrics): number | null => {
      const [from, to] = [this.before?.[name], after?.[name]];
      return from == null || to == null ? null : to - from;
    };
    const ratio = (part: number | null, whole: number | null) =>
      part === null || !whole ? null : part / whole;
    return {
      engineQueue: ratio(since('queueSeconds'), since('queueCount')),
      mostWaiting: this.waiting,
      engineReuse: ratio(since('hit'), since('queried')),
      preemptions: since('preemptions'),
      memoryGiB: this.memory,
      cacheUse: this.cache,
    };
  }
}

const SAMPLES = [500, 2500];

/** Words of a made-up prompt for each token the model counts, from two short
 * requests. 1 where the endpoint does not count. */
export async function wordsPerToken(
  options: RunnerOptions,
  services: RunnerServices
): Promise<number> {
  checked(options);
  const request = { session: 0, epoch: 0, base: null, prompt: 0 };
  const counted: number[] = [];
  for (const words of SAMPLES) {
    const prompt = new Prompts([request]).of(request, words);
    counted.push((await send({ prompt, output: 1 }, options, services)).prompt);
  }
  const [few = 0, many = 0] = counted;
  // The difference leaves out what the chat template adds to each.
  return many > few && few > 0 ? (SAMPLES[1]! - SAMPLES[0]!) / (many - few) : 1;
}

/** The part of the work one of several replicas gets when every task stays
 * together on one: the fullest of the parts. */
export function shareOf<
  T extends Pick<BenchmarkRequest, 'session' | 'parent' | 'prompt'>,
>(requests: readonly T[], replicas: number): T[] {
  const parents = new Map(
    requests.map(({ session, parent }) => [session, parent])
  );
  const rootOf = (session: number): number => {
    const seen = new Set<number>();
    let node = session;
    for (;;) {
      seen.add(node);
      const above = parents.get(node);
      if (above == null || seen.has(above)) return node;
      node = above;
    }
  };
  const weights = new Map<number, number>();
  for (const { session, prompt } of requests) {
    const root = rootOf(session);
    weights.set(root, (weights.get(root) ?? 0) + prompt);
  }
  const loads = new Array<number>(replicas).fill(0);
  const placed = new Map<number, number>();
  for (const [root, weight] of [...weights].sort(
    ([a, x], [b, y]) => y - x || a - b
  )) {
    const at = loads.indexOf(Math.min(...loads));
    loads[at]! += weight;
    placed.set(root, at);
  }
  const fullest = loads.indexOf(Math.max(...loads));
  return requests.filter(
    ({ session }) => placed.get(rootOf(session)) === fullest
  );
}

interface Sent extends Outcome {
  /** When the agent asked. */
  due: number;
}

/** Sends one stage, each session's requests one after another. */
async function stage(
  requests: BenchmarkRequest[],
  context: {
    prompts: Prompts;
    options: RunnerOptions;
    services: RunnerServices;
    gate: Gate;
    until: number;
  }
): Promise<Sent[]> {
  const { prompts, options, services, gate, until } = context;
  const guarded = async (asked: () => Asked, due: number): Promise<Sent> => {
    await gate.enter();
    const outcome = await send(asked(), options, services);
    gate.leave();
    return { ...outcome, due };
  };
  // What a cache held before the stretch began is put there first.
  await Promise.all(
    requests
      .filter(({ warm }) => warm > 0)
      .map((request) =>
        guarded(
          () => ({ prompt: prompts.of(request, request.warm), output: 1 }),
          0
        )
      )
  );
  const began = services.now();
  const sessions = groupBy(requests, ({ session }) => String(session));
  const outcomes: Sent[] = [];
  // An agent asks again only once it was answered and its tools have run.
  await Promise.all(
    [...sessions.values()].map(async (chain) => {
      let end = -Infinity;
      for (const request of chain) {
        const due = Math.max(began + request.at, end + (request.delay ?? 0));
        const wait = due - services.now();
        if (wait > 0) await services.sleep(wait);
        if (services.now() > until) return;
        const outcome = await guarded(
          () => ({ prompt: prompts.of(request), output: request.output }),
          due
        );
        outcomes.push(outcome);
        ({ end } = outcome);
      }
    })
  );
  return outcomes;
}

export async function runBenchmark(
  workload: Pick<Benchmark, 'profile' | 'requests'>,
  options: RunnerOptions,
  services: RunnerServices,
  words = 1
): Promise<BenchmarkRun> {
  checked(options);
  const mine = shareOf(workload.requests, options.replicas ?? 1);
  const requests = mine
    .filter(({ prompt, output }) => prompt + output <= options.context)
    .slice(0, options.most);
  const context = {
    prompts: new Prompts(workload.requests, words),
    options,
    services,
    gate: new Gate(options, services),
    until: services.now() + (options.minutes ?? Infinity) * 60_000,
  };
  const observer = new Observer(options, services);
  await observer.start();
  const outcomes: Sent[] = [];
  let seconds = 0;
  for (const part of groupBy(requests, ({ stage }) => String(stage)).values()) {
    if (services.now() > context.until) break;
    const sent = await stage(part, context);
    outcomes.push(...sent);
    if (!sent.length) continue;
    const from = Math.min(...sent.map(({ due }) => due));
    const to = Math.max(...sent.map(({ end }) => end));
    seconds += (to - from) / 1000;
  }
  return {
    ...summarizeRun(workload.profile, outcomes, {
      skipped: mine.length - outcomes.length,
      seconds,
    }),
    ...(await observer.stop()),
  };
}

export type Counted = Omit<
  BenchmarkRun,
  | 'engineQueue'
  | 'mostWaiting'
  | 'engineReuse'
  | 'preemptions'
  | 'memoryGiB'
  | 'cacheUse'
>;

export function summarizeRun(
  profile: string,
  outcomes: Sent[],
  { skipped, seconds }: { skipped: number; seconds: number }
): Counted {
  const done = outcomes.filter(({ ok }) => ok);
  const prompt = sum(done.map((outcome) => outcome.prompt));
  const cached = sum(done.map((outcome) => outcome.cached));
  const began = done.filter(
    (outcome): outcome is Sent & { first: number } => outcome.first !== null
  );
  const written = began.filter(
    ({ first, end, output }) => end > first && output > 1
  );
  return {
    profile,
    sent: outcomes.length,
    failed: outcomes.length - done.length,
    skipped,
    seconds,
    firstToken: summarize(began.map(({ first, due }) => (first - due) / 1000)),
    generation: summarize(
      written.map(
        ({ first, end, output }) => ((output - 1) * 1000) / (end - first)
      )
    ),
    interToken: summarize(
      written.map(
        ({ first, end, output }) => (end - first) / 1000 / (output - 1)
      )
    ),
    pause: summarize(written.map(({ pause }) => pause / 1000)),
    held: summarize(done.map(({ start, due }) => (start - due) / 1000)),
    prefixReuse: share(cached, prompt),
    outputTokensPerSecond: seconds
      ? sum(done.map(({ output }) => output)) / seconds
      : 0,
    promptTokensPerSecond:
      seconds && prompt > cached ? (prompt - cached) / seconds : null,
  };
}

const spread = (summary: Summary | null) =>
  summary && { median: summary.median, p95: summary.p95 };

/** What a result says of where it was measured. */
export type About = Pick<
  BenchmarkResult,
  'hardware' | 'model' | 'precision' | 'concurrency' | 'cache' | 'rules'
>;

/** A run in the form the assumptions import. Its rates are what the endpoint
 * carried under this load: only a load that fills it shows what it can. */
export const importable = (
  run: BenchmarkRun,
  about: About
): BenchmarkResult | null =>
  run.outputTokensPerSecond > 0
    ? {
        ...about,
        outputTokensPerSecond: run.outputTokensPerSecond,
        promptTokensPerSecond: run.promptTokensPerSecond,
        firstTokenSeconds: spread(run.firstToken),
        interTokenSeconds: spread(run.interToken),
        queueSeconds: run.engineQueue,
        cacheHitRate: run.engineReuse ?? run.prefixReuse,
        memoryGiB: run.memoryGiB,
        source: `homelab workload, ${run.profile}, ${run.sent - run.failed} requests`,
      }
    : null;
