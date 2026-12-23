import type { Activity } from './activity';
import { busiestDay } from './capacity';
import {
  buckets,
  clip,
  highest,
  overlap,
  type Interval,
  type Steps,
} from './intervals';
import { inferring, type Scope } from './load';
import { share, sum } from './metrics';
import { summarize, type Summary } from './statistics';
import { Numbering, traced, type TracedRequest } from './trace';

/** Turns stretches of the recorded work into load tests. What is exported is
 * shape only: when requests came, how long they were and how they depended on
 * each other. Sessions are numbers, instants are offsets, and the prompts are
 * made up when the test runs. */
export const BENCHMARK_VERSION = 2;
export const PROFILES = [
  'normal',
  'sustained',
  'burst',
  'busiest-day',
  'window',
] as const;
export type Profile = (typeof PROFILES)[number];

export interface BenchmarkRequest extends TracedRequest {
  /** Stages are sent one after another, each from a cold start of its own. */
  stage: number;
}

export interface Benchmark {
  version: typeof BENCHMARK_VERSION;
  profile: Profile;
  description: string;
  seconds: number;
  stages: number;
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
  'busiest-day': 'The day with the most inference time, whole.',
  window:
    'Twelve stretches of ten minutes, one from each twelfth of the busy time of the window by load: together they stand for all of it.',
};
const HOUR = 3_600_000;
const BURST = 600_000;

const DAY = 24 * HOUR;
const STAGES = 12;

/** The stretches of a length with any load, the least loaded first. */
function loaded(steps: Steps, span: Interval, length: number): number[] {
  return [...buckets(steps, span, length)]
    .map((load, index) => ({ load, index }))
    .filter(({ load }) => load > 0)
    .sort((a, b) => a.load - b.load || a.index - b.index)
    .map(({ index }) => span[0] + index * length);
}

/** The stretches a profile is made of. */
function stretches(
  scope: Scope,
  activity: Activity,
  profile: Profile
): Interval[] {
  const steps = overlap(clip(activity.inference, scope.span));
  if (!steps.at.length) return [];
  const [from] = scope.span;
  const lasting = (start: number, length: number): Interval => [
    start,
    start + length,
  ];
  switch (profile) {
    case 'burst':
      return [lasting(Math.max(from, highest(steps).at - BURST / 2), BURST)];
    case 'busiest-day': {
      const start = Date.parse(busiestDay(scope).day);
      return [lasting(start, DAY)];
    }
    case 'window': {
      const all = loaded(steps, scope.span, BURST);
      const count = Math.min(STAGES, all.length);
      return Array.from({ length: count }, (_, index) =>
        lasting(all[Math.floor(((index + 0.5) * all.length) / count)]!, BURST)
      );
    }
    default: {
      const hours = loaded(steps, scope.span, HOUR);
      const at =
        profile === 'normal'
          ? Math.floor((hours.length - 1) / 2)
          : hours.length - 1;
      return [lasting(hours[at]!, HOUR)];
    }
  }
}

export function benchmark(
  scope: Scope,
  activity: Activity,
  profile: Profile
): Benchmark | null {
  const parts = stretches(scope, activity, profile);
  if (!parts.length) return null;
  const numbering = new Numbering();
  const stages = parts.map((part) => traced(scope, part, numbering));
  const requests = stages.flatMap(({ requests }, stage) =>
    requests.map((request): BenchmarkRequest => ({ stage, ...request }))
  );
  const seconds = sum(parts.map(([from, to]) => (to - from) / 1000));
  const levels = stages.map(({ kept }, index) =>
    overlap(
      clip(
        kept.map((request) => inferring(request)!),
        parts[index]!
      )
    )
  );
  return {
    version: BENCHMARK_VERSION,
    profile,
    description: DESCRIPTIONS[profile],
    seconds,
    stages: stages.length,
    concurrency: {
      mean:
        sum(
          levels.map(
            (steps, index) =>
              buckets(
                steps,
                parts[index]!,
                parts[index]![1] - parts[index]![0]
              )[0] ?? 0
          )
        ) / stages.length,
      max: Math.max(...levels.map((steps) => highest(steps).value)),
    },
    statistics: {
      prompt: summarize(requests.map(({ prompt }) => prompt)),
      output: summarize(requests.map(({ output }) => output)),
      delay: summarize(
        requests.flatMap(({ delay }) => (delay === null ? [] : [delay]))
      ),
      interarrival: summarize(
        requests
          .slice(1)
          .flatMap(({ at, stage }, index) =>
            requests[index]!.stage === stage ? [at - requests[index]!.at] : []
          )
      ),
    },
    prefixReuse: share(
      sum(requests.map(({ cached }) => cached)),
      sum(requests.map(({ prompt }) => prompt))
    ),
    sessions: numbering.sessions,
    omitted: sum(stages.map(({ omitted }) => omitted)),
    requests,
  };
}
