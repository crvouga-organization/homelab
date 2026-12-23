import {
  subscriptionSpend,
  type Assumptions,
  type Cache,
  type Hardware,
  type Model,
  type Serving,
} from './assumptions';
import { busiestDay } from './capacity';
import { electricityOf } from './costs';
import type { Interval } from './intervals';
import { inferring, type Scope } from './load';
import { cachesOf, fit, type Variant } from './memory';
import { groupBy, sourcesOf, table, type Cell, type Table } from './metrics';
import {
  ROUTINGS,
  simulate,
  type Engine,
  type Plan,
  type Replay,
  type Speed,
} from './simulate';
import { summarize } from './statistics';
import { traced, type Timed, type TracedRequest } from './trace';

/** How many independent replicas the recorded work needs, by replaying it
 * against each candidate at a speed somebody measured. Where nobody did, the
 * answer is unavailable, not a guess. */
const DAY = 86_400_000;

export interface SpeedPoint {
  hardware: string;
  model: string;
  precision: string;
  cache?: string | undefined;
  concurrency: number | null;
  promptTokens: number | null;
  decode: number | null;
  prefill: number | null;
}

export interface Candidate {
  hardware: Hardware;
  model: Model;
  variant: Variant;
  cache: Cache;
  engine: Engine;
  /** Who measured the speeds. */
  speeds: 'measured here' | 'published';
  /** The longest prompt its speed was measured with. */
  tested: number;
}

/** For each count of streams the slowest of the points nearest to the usual
 * prompt: decoding gets slower with the context. */
function decodePoints(points: SpeedPoint[], usual: number): Speed['decode'] {
  const known = points.filter(
    ({ decode, concurrency }) => decode !== null && concurrency !== null
  );
  const away = ({ promptTokens }: SpeedPoint) =>
    promptTokens === null ? Infinity : Math.abs(Math.log(promptTokens / usual));
  return [...groupBy(known, ({ concurrency }) => String(concurrency)).values()]
    .map((group) => {
      const nearest = Math.min(...group.map(away));
      const speeds = group
        .filter((point) => away(point) === nearest)
        .map(({ decode }) => decode!);
      return [group[0]!.concurrency!, Math.min(...speeds)] as const;
    })
    .sort(([a], [b]) => a - b);
}

function prefillPoints(points: SpeedPoint[]): Speed['prefill'] {
  // One cold prompt alone: with several at once their queue is in it.
  const known = points.filter(
    ({ prefill, promptTokens, concurrency }) =>
      prefill !== null && promptTokens !== null && concurrency === 1
  );
  return [
    ...groupBy(known, ({ promptTokens }) => String(promptTokens)).values(),
  ]
    .map(
      (group) =>
        [
          group[0]!.promptTokens!,
          Math.min(...group.map(({ prefill }) => prefill!)),
        ] as const
    )
    .sort(([a], [b]) => a - b);
}

/** A speed needs one stream, several streams and a cold prompt. */
export function speedOf(points: SpeedPoint[], usual: number): Speed | null {
  const decode = decodePoints(points, usual);
  const prefill = prefillPoints(points);
  return decode.length > 1 && prefill.length ? { decode, prefill } : null;
}

const measuredPoints = ({ benchmarks }: Assumptions): SpeedPoint[] =>
  benchmarks.map((result) => ({
    ...result,
    promptTokens: result.promptTokens ?? null,
    decode: result.decodeTokensPerSecond ?? null,
    prefill: result.promptTokensPerSecond,
  }));

/** Only what kept to one GPU and its memory: a run that did not says nothing
 * about one that must. */
const publishedPoints = ({ published }: Assumptions): SpeedPoint[] =>
  published
    .filter(({ gpus, offload }) => gpus === 1 && offload === 'none')
    .map((result) => ({
      ...result,
      decode: result.decode ? result.outputTokensPerSecond : null,
      prefill: result.promptTokensPerSecond,
    }));

/** Seconds each output token takes more for a token of context. */
export const slowing = (shown: Serving | undefined): number =>
  shown?.contextNanoseconds
    ? shown.contextNanoseconds / 1e9 / shown.tokensPerStep
    : 0;

function candidateOf(
  [hardware, model, variant]: [Hardware, Model, Variant],
  assumptions: Assumptions,
  usual: number
): Candidate | null {
  const own = (points: SpeedPoint[]) =>
    points.filter(
      (point) =>
        point.hardware === hardware.name &&
        point.model === model.name &&
        point.precision === variant.precision
    );
  const sources = [
    ['measured here', own(measuredPoints(assumptions))],
    ['published', own(publishedPoints(assumptions))],
  ] as const;
  for (const [speeds, points] of sources) {
    const speed = speedOf(points, usual);
    if (!speed) continue;
    const named = points.find((point) => point.cache)?.cache;
    const caches = cachesOf(model, assumptions);
    const cache = caches.find(({ name }) => name === named) ?? caches[0]!;
    const found = fit(hardware, model, variant, { ...assumptions, cache });
    if (found.longest < 1) return null;
    const cacheTokens = Math.floor(found.budget / found.perToken);
    const sequenceTokens = Math.ceil(found.perSequence / found.perToken);
    const shown = assumptions.serving.find(
      (entry) => entry.hardware === hardware.name && entry.model === model.name
    );
    return {
      hardware,
      model,
      variant,
      cache,
      speeds,
      tested: Math.max(...speed.prefill.map(([tokens]) => tokens)),
      engine: {
        cacheTokens,
        sequenceTokens,
        longest: Math.min(found.longest, cacheTokens - sequenceTokens),
        maxSequences: Math.min(
          assumptions.maxSequences,
          shown?.maxSequences ?? Infinity
        ),
        ...(shown?.resumable ? { resumable: shown.resumable } : {}),
        // Speeds measured here are of the usual context already.
        speed:
          speeds === 'published'
            ? { ...speed, context: slowing(shown) }
            : speed,
      },
    };
  }
  return null;
}

/** Every candidate, or the hardware and model nobody has a speed for. */
export function candidates(assumptions: Assumptions, usual: number) {
  const found: Candidate[] = [];
  const missing: [Hardware, Model][] = [];
  const recent = assumptions.models.filter(({ checked }) => checked);
  const measured = new Set(assumptions.benchmarks.map(({ model }) => model));
  for (const hardware of assumptions.hardware)
    for (const model of assumptions.models) {
      const own = model.variants.flatMap(
        (variant) =>
          candidateOf([hardware, model, variant], assumptions, usual) ?? []
      );
      found.push(...own);
      if (!own.length && (recent.includes(model) || measured.has(model.name)))
        missing.push([hardware, model]);
    }
  return { found, missing };
}

export const meets = (
  { queue, firstToken, slowdown }: Replay,
  targets: Pick<
    Assumptions,
    'waitTargetSeconds' | 'firstTokenTargetSeconds' | 'slowdownTarget'
  >
): boolean =>
  (queue?.p95 ?? 0) <= targets.waitTargetSeconds &&
  (firstToken?.p95 ?? 0) <= targets.firstTokenTargetSeconds &&
  slowdown <= targets.slowdownTarget;

const PLAN: Plan = { replicas: 1, routing: 'cache-aware', order: 'arrival' };

const run = (
  requests: readonly TracedRequest[],
  engine: Engine,
  plan: Partial<Plan>
): Replay => simulate(requests, engine, { ...PLAN, ...plan })!;

/** The fewest replicas that meet the targets, or null when the most allowed
 * do not: then each one is too slow, however many there are. */
export function fewest(
  requests: readonly TracedRequest[],
  engine: Engine,
  assumptions: Assumptions,
  from = 1
): { replicas: number | null; replay: Replay } {
  const most = assumptions.maxReplicas;
  const limits = {
    queue: assumptions.waitTargetSeconds,
    firstToken: assumptions.firstTokenTargetSeconds,
    misses: requests.length - Math.ceil(0.95 * requests.length),
  };
  const runs = new Map<number, Replay | null>();
  const enough = (replicas: number) => {
    if (!runs.has(replicas))
      runs.set(
        replicas,
        simulate(requests, engine, { ...PLAN, replicas }, limits)
      );
    const replay = runs.get(replicas);
    return replay ? meets(replay, assumptions) : false;
  };
  const found = (replicas: number | null) => ({
    replicas,
    replay:
      runs.get(replicas ?? most) ??
      run(requests, engine, { replicas: replicas ?? most }),
  });
  let high = Math.min(from, most);
  let low = 0;
  while (!enough(high)) {
    if (high === most) return found(null);
    low = high;
    high = Math.min(most, high * 2);
  }
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (enough(middle)) high = middle;
    else low = middle;
  }
  return found(high);
}

export interface Load {
  name: string;
  requests: TracedRequest[];
  /** What each was recorded as. */
  origins: Timed[];
  span: Interval;
}

/** The busiest day, the last seven days and the whole window. */
export function loadsOf(scope: Scope): Load[] {
  const { day } = busiestDay(scope);
  if (!day) return [];
  const start = Date.parse(day);
  const [from, to] = scope.span;
  const of = (name: string, begin: number, end: number): Load => ({
    name,
    ...traced(scope, [begin, end]),
    span: [begin, end],
  });
  return [
    of(`busiest day, ${day}`, start, start + DAY),
    ...(to - from > 8 * DAY ? [of('last 7 days', to - 7 * DAY, to)] : []),
    ...(to - from > DAY ? [of(scope.window.label, from, to + 1)] : []),
  ].filter(({ requests }) => requests.length);
}

/** So many times the sessions, each copy a little later, sharing the
 * instructions they shared and nothing else. */
export function multiplied(
  requests: readonly TracedRequest[],
  growth: number
): TracedRequest[] {
  const SHIFT_MS = 397_000;
  const count = Math.max(...requests.map(({ session }) => session), 0) + 1;
  const copies: TracedRequest[] = [];
  for (let copy = 0; copy < growth; copy++) {
    const moved = (stream: string) =>
      stream.startsWith('s')
        ? `s${Number(stream.slice(1).split('.')[0]) + copy * count}.${stream.split('.')[1]}`
        : stream;
    for (const request of requests)
      copies.push({
        ...request,
        session: request.session + copy * count,
        parent: request.parent === null ? null : request.parent + copy * count,
        at: request.at + copy * SHIFT_MS,
        base: request.base && {
          ...request.base,
          stream: moved(request.base.stream),
        },
      });
  }
  return copies.sort((a, b) => a.at - b.at || a.session - b.session);
}

const named = ({ hardware, model, variant, cache, speeds }: Candidate) => [
  hardware.name,
  model.name,
  variant.precision,
  cache.name,
  speeds,
];
const NAMES = ['Hardware', 'Model', 'Precision', 'KV precision', 'Speeds'];

const figures = (replay: Replay): Cell[] => [
  replay.queue?.p95 ?? null,
  replay.firstToken?.median ?? null,
  replay.firstToken?.p95 ?? null,
  replay.interToken?.median === undefined
    ? null
    : replay.interToken.median * 1000,
  replay.hitRate,
  replay.recomputedShare,
  replay.outputPerSecond,
  replay.promptPerSecond,
  replay.busy,
  replay.peakCache,
  replay.slowdown,
];
const FIGURES = [
  'p95 queue (s)',
  'Median first token (s)',
  'p95 first token (s)',
  'Median time per token (ms)',
  'Share of prompt cached',
  'Share recomputed after eviction',
  'Output of a busy replica (tokens/s)',
  'Uncached prompt of a busy replica (tokens/s)',
  'Share of time busy',
  'Share of cache used at most',
  'Agents’ time against recorded',
];

/** Growth beyond this is not simulated. */
const SIMULATED = 2;

/** The same hardware at a part of the speed: what the answer turns on. */
export const slower = (engine: Engine, share: number): Engine => ({
  ...engine,
  speed: {
    decode: engine.speed.decode.map(([at, speed]) => [at, speed * share]),
    prefill: engine.speed.prefill.map(([at, speed]) => [at, speed * share]),
    context: (engine.speed.context ?? 0) / share,
  },
});

function growthRows(
  candidate: Candidate,
  { requests }: Pick<Load, 'requests'>,
  assumptions: Assumptions,
  today: number | null
): Cell[] {
  let from = today ?? 1;
  return assumptions.growth.map((growth) => {
    if (growth === 1) return today;
    // Each request alone is already too slow: more work changes nothing.
    if (today === null || !Number.isInteger(growth) || growth > SIMULATED)
      return null;
    const { replicas } = fewest(
      multiplied(requests, growth),
      candidate.engine,
      assumptions,
      from
    );
    from = replicas ?? from;
    return replicas;
  });
}

const WAYS: readonly (readonly [Plan['routing'], Plan['order']])[] = [
  ...ROUTINGS.map((way) => [way, 'arrival'] as const),
  ['cache-aware', 'prefix'],
];

/** Months a purchase may take to pay for itself, for the highest price. */
const HORIZON = 24;

function returnRow(
  { hardware, ...candidate }: Candidate,
  replicas: number | null,
  assumptions: Assumptions
): Cell[] {
  const spend = subscriptionSpend(assumptions);
  const each = electricityOf(hardware, assumptions);
  const known = replicas !== null && each !== null;
  const electricity = known ? each * replicas : null;
  const price =
    replicas === null || hardware.priceUsd === null
      ? null
      : hardware.priceUsd * replicas;
  const left = (served: number) =>
    spend === null || electricity === null
      ? null
      : spend * served - electricity;
  return [
    ...named({ hardware, ...candidate }),
    replicas,
    price,
    electricity,
    spend,
    ...assumptions.servedShares.map((served) => {
      const saved = left(served);
      return price === null || saved === null || saved <= 0
        ? null
        : price / saved;
    }),
    ...assumptions.servedShares.map((served) => {
      const saved = left(served);
      return saved === null || replicas === null
        ? null
        : Math.max(0, (saved * HORIZON) / replicas);
    }),
  ];
}

/** The median context of a request. */
export const usualContext = (scope: Scope): number =>
  summarize(
    scope.requests.flatMap((request) =>
      inferring(request) && request.context ? [request.context] : []
    )
  )?.median ?? 100_000;

export function replayTables(scope: Scope, assumptions: Assumptions): Table[] {
  const loads = loadsOf(scope);
  const { found, missing } = candidates(assumptions, usualContext(scope));
  const common = {
    window: scope.window.label,
    sources: [...sourcesOf(scope.requests), 'assumptions'],
    basis: 'estimated' as const,
  };
  const replicas: Cell[][] = [];
  const routing: Cell[][] = [];
  const growth: Cell[][] = [];
  const returns: Cell[][] = [];
  for (const candidate of loads.length ? found : []) {
    let from = 1;
    loads.forEach((load, index) => {
      const best = fewest(load.requests, candidate.engine, assumptions, from);
      // Quieter loads need no more, seldom fewer. None if this had none.
      if (index === 0) from = best.replicas ?? assumptions.maxReplicas;
      replicas.push([
        ...named(candidate),
        load.name,
        load.requests.length,
        best.replicas ?? `more than ${assumptions.maxReplicas}`,
        ...figures(best.replay),
        best.replay.cut / best.replay.requests,
        candidate.tested,
      ]);
      if (index) return;
      growth.push([
        ...named(candidate),
        ...growthRows(candidate, load, assumptions, best.replicas),
        fewest(
          load.requests,
          slower(candidate.engine, 0.5),
          assumptions,
          best.replicas ?? 1
        ).replicas,
      ]);
      returns.push(returnRow(candidate, best.replicas, assumptions));
      const used = best.replicas ?? assumptions.maxReplicas;
      for (const [way, order] of WAYS)
        routing.push([
          ...named(candidate),
          used,
          way,
          order,
          ...figures(
            run(load.requests, candidate.engine, {
              replicas: used,
              routing: way,
              order,
            })
          ),
        ]);
    });
  }
  const { waitTargetSeconds, firstTokenTargetSeconds, slowdownTarget } =
    assumptions;
  return [
    table({
      ...common,
      id: 'capacity_replay',
      title: 'Fewest replicas that carry the recorded work',
      columns: [
        ...NAMES,
        'Load',
        'Requests',
        'Replicas',
        ...FIGURES,
        'Share cut to the longest context',
        'Longest prompt with a known speed',
      ],
      rows: [
        ...replicas,
        ...missing.map(([hardware, model]): Cell[] => [
          hardware.name,
          model.name,
          null,
          null,
          'none: unavailable',
          ...Array<null>(5 + FIGURES.length).fill(null),
        ]),
      ],
      note: `A simulation, not a measurement. Enough replicas: 95% of requests queue at most ${waitTargetSeconds} s and have their first token within ${firstTokenTargetSeconds} s, and the agents take at most ${slowdownTarget} times their recorded time. Each session goes to the replica that would answer first, its cached prefix counted; the least recently used prefixes are evicted; a request starts only when its whole prompt and reply fit. “Published” speeds were measured by others, mostly on short prompts. Where an engine’s step was timed at long contexts too, decoding slows down with the context of all requests; elsewhere it does not, and the replicas are a lower bound. A model and hardware without a published speed at one and at several streams and for a cold prompt has no row of numbers.`,
    }),
    table({
      ...common,
      id: 'capacity_growth',
      title:
        'Replicas for the busiest day as the work grows or the hardware is slower',
      columns: [
        ...NAMES,
        ...assumptions.growth.map((times) => `Replicas ${times}×`),
        'Replicas at half the speed',
      ],
      rows: growth,
      note: `Copies of the same sessions, each 397 seconds later. Beyond ${SIMULATED}× nothing is simulated. Blank where no number of replicas up to the most allowed meets the targets. The last column is today’s work on hardware half as fast as its speeds say: if it differs from 1×, measure before buying.`,
    }),
    table({
      ...common,
      id: 'capacity_return',
      title: 'Whether the replicas for the busiest day pay for themselves',
      columns: [
        ...NAMES,
        'Replicas',
        'Hardware (USD)',
        'Electricity (USD/month)',
        'Subscriptions paid (USD/month)',
        ...assumptions.servedShares.map(
          (served) => `Months when ${served * 100}% of them are given up`
        ),
        ...assumptions.servedShares.map(
          (served) =>
            `Highest unit price for ${HORIZON} months at ${served * 100}% (USD)`
        ),
      ],
      rows: returns,
      note: 'Set what you pay in subscriptions, the hardware’s priceUsd and electricityUsdPerKwh in the assumptions; until then the columns stay blank. Months are blank as well when electricity costs more than is saved. The machine around a GPU, repairs and resale are not in it.',
    }),
    table({
      ...common,
      id: 'capacity_routing',
      title: 'Routing and scheduling on the busiest day',
      columns: [...NAMES, 'Replicas', 'Routing', 'Order', ...FIGURES],
      rows: routing,
      series: true,
      note: 'Cache-aware: where the request would be answered first. Session: always where the session began. Round-robin knows no cache. Order “prefix” serves the waiting request with the longest cached prefix, and any that waited 30 s first.',
    }),
  ];
}

export function publishedTable(assumptions: Assumptions, window: string) {
  return table({
    id: 'capacity_published',
    title: 'Speeds others published',
    window,
    basis: 'published',
    sources: ['published'],
    columns: [
      'Hardware',
      'Model',
      'Precision',
      'Workload',
      'Requests at once',
      'Prompt',
      'Output (tokens/s)',
      'Output is',
      'Cold prompt (tokens/s)',
      'Used',
      'Source',
    ],
    rows: assumptions.published.map((result): Cell[] => [
      result.hardware,
      result.model,
      result.precision,
      result.workload,
      result.concurrency,
      result.promptTokens,
      result.outputTokensPerSecond,
      result.outputTokensPerSecond === null
        ? null
        : result.decode
          ? 'while decoding'
          : 'end to end',
      result.promptTokensPerSecond,
      result.gpus > 1
        ? `no: ${result.gpus} GPUs`
        : result.offload === 'none'
          ? 'yes'
          : `no: ${result.offload === 'cpu' ? 'host memory' : 'disk'}`,
      result.source,
    ]),
    note: 'Measured by the authors of each source on their machine, not here and not by homelab. Those that split the model or offloaded part of it are listed but used for nothing.',
  });
}
