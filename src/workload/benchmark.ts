import type { Activity } from './activity';
import { buckets, clip, highest, overlap } from './intervals';
import { inferring, type Request, type Scope } from './load';
import { groupBy, share, sum } from './metrics';
import { summarize, type Summary } from './statistics';

/** Turns stretches of the recorded work into load tests. What is exported is
 * shape only: when requests came, how long they were and how they depended on
 * each other. Sessions are numbers, instants are offsets, and the prompts are
 * made up when the test runs. */
export const BENCHMARK_VERSION = 1;
export const PROFILES = ['normal', 'sustained', 'burst'] as const;
export type Profile = (typeof PROFILES)[number];

export interface BenchmarkRequest {
  /** Requests of one session are sent one after another. */
  session: number;
  /** The session that started this one, when it is in the same stretch. */
  parent: number | null;
  /** Milliseconds from the start of the stretch. */
  at: number;
  /** Milliseconds after the end of the session's last request: its tools. */
  delay: number | null;
  /** Tokens of the whole prompt. */
  prompt: number;
  /** Those of them a prefix cache had. */
  cached: number;
  /** Rises when the prefix is not the one before: a cache cannot help. */
  epoch: number;
  output: number;
  reasoning: number | null;
}

export interface Benchmark {
  version: typeof BENCHMARK_VERSION;
  profile: Profile;
  description: string;
  seconds: number;
  /** Requests at once as recorded: a guide for the limit of a run. */
  concurrency: { mean: number; max: number };
  statistics: Record<
    'prompt' | 'output' | 'delay' | 'interarrival',
    Summary | null
  >;
  prefixReuse: number | null;
  sessions: number;
  /** Requests of the stretch left out: their time or tokens are unknown. */
  omitted: number;
  requests: BenchmarkRequest[];
}

const DESCRIPTIONS: Record<Profile, string> = {
  normal: 'The hour with the median load of all hours that had any.',
  sustained: 'The hour with the highest load.',
  burst: 'The ten minutes around the most simultaneous requests.',
};
const HOUR = 3_600_000;
const BURST = 600_000;

/** Where each profile's stretch begins and how long it is. */
function stretch(
  scope: Scope,
  activity: Activity,
  profile: Profile
): [from: number, to: number] | null {
  const steps = overlap(clip(activity.inference, scope.span));
  if (!steps.at.length) return null;
  const [from] = scope.span;
  if (profile === 'burst') {
    const top = highest(steps);
    const start = Math.max(from, top.at - BURST / 2);
    return [start, start + BURST];
  }
  const hours = [...buckets(steps, scope.span, HOUR)]
    .map((load, index) => ({ load, index }))
    .filter(({ load }) => load > 0)
    .sort((a, b) => a.load - b.load || a.index - b.index);
  const at =
    profile === 'normal'
      ? Math.floor((hours.length - 1) / 2)
      : hours.length - 1;
  const start = from + hours[at]!.index * HOUR;
  return [start, start + HOUR];
}

type Timed = Request & { start: number; context: number; output: number };
const usable = (request: Request): request is Timed =>
  inferring(request) !== null &&
  request.context !== null &&
  request.context > 0 &&
  (request.output ?? 0) > 0;

/** One session's requests, with what each owed to the one before. */
function chain(requests: Timed[], session: number, from: number) {
  let last: Timed | null = null;
  let epoch = 0;
  return requests.map((request): BenchmarkRequest => {
    const cached = Math.min(request.cached ?? 0, request.context);
    // Compacted, or the cache had expired: nothing of the last prompt helps.
    if (last && cached < Math.min(last.context, request.context) / 2) epoch++;
    const delay = last ? Math.max(0, request.start - last.end) : null;
    last = request;
    return {
      session,
      parent: null,
      at: request.start - from,
      delay,
      prompt: request.context,
      cached,
      epoch,
      output: request.output,
      reasoning: request.reasoning,
    };
  });
}

export function benchmark(
  scope: Scope,
  activity: Activity,
  profile: Profile
): Benchmark | null {
  const found = stretch(scope, activity, profile);
  if (!found) return null;
  const [from, to] = found;
  const within = scope.requests.filter(
    (request) =>
      !request.turnTotal &&
      (request.start ?? request.end) >= from &&
      (request.start ?? request.end) < to
  );
  const kept = within
    .filter(usable)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const sessions = groupBy(kept, ({ session }) => session);
  const numbers = new Map(
    [...sessions.keys()].map((key, index) => [key, index])
  );
  const agents = new Map(
    [...sessions.keys()].map((key) => [
      scope.lineage.agentOf(key),
      numbers.get(key)!,
    ])
  );
  const parentOf = (session: string): number | null => {
    const { parent } = scope.lineage.of(session);
    return parent ? (agents.get(scope.lineage.agentOf(parent)) ?? null) : null;
  };
  const requests = [...sessions]
    .flatMap(([key, group]) => {
      const parent = parentOf(key);
      return chain(group, numbers.get(key)!, from).map((request) => ({
        ...request,
        parent,
      }));
    })
    .sort((a, b) => a.at - b.at || a.session - b.session);
  const steps = overlap(
    clip(
      kept.map((request) => inferring(request)!),
      [from, to]
    )
  );
  return {
    version: BENCHMARK_VERSION,
    profile,
    description: DESCRIPTIONS[profile],
    seconds: (to - from) / 1000,
    concurrency: {
      mean: buckets(steps, [from, to], to - from)[0] ?? 0,
      max: highest(steps).value,
    },
    statistics: {
      prompt: summarize(requests.map(({ prompt }) => prompt)),
      output: summarize(requests.map(({ output }) => output)),
      delay: summarize(
        requests.flatMap(({ delay }) => (delay === null ? [] : [delay]))
      ),
      interarrival: summarize(
        requests.slice(1).map(({ at }, index) => at - requests[index]!.at)
      ),
    },
    prefixReuse: share(
      sum(requests.map(({ cached }) => cached)),
      sum(requests.map(({ prompt }) => prompt))
    ),
    sessions: sessions.size,
    omitted: within.length - kept.length,
    requests,
  };
}
