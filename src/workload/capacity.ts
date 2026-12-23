import type { Activity } from './activity';
import type { Assumptions, Hardware, Model } from './assumptions';
import {
  clip,
  durations,
  overlap,
  pieces,
  Timeline,
  type Interval,
} from './intervals';
import { inferring, type Scope } from './load';
import {
  groupBy,
  share,
  sourcesOf,
  sum,
  table,
  type Cell,
  type Table,
} from './metrics';
import { grown, quantile, slotsFor, waits, type Arrival } from './queue';
import {
  summarize,
  quantileHeld,
  summarizeTime,
  type Summary,
} from './statistics';
import { dayOf, demandRates, residentContexts } from './usage';

/** What a local inference service would have to carry. One rule holds for
 * every row: a model runs on one GPU, its weights and all of its KV cache in
 * that GPU's memory. Nothing is offloaded and nothing is split; more demand
 * means more independent replicas. */
const GIB = 2 ** 30;

type Variant = Model['variants'][number];

interface Fit {
  /** Bytes left for the KV cache; not above 0 when the model does not fit. */
  budget: number;
  perToken: number;
  /** Bytes of a sequence whatever its length: its sliding windows. */
  perSequence: number;
  /** The longest context of one request alone. */
  longest: number;
}

export function fit(
  hardware: Hardware,
  model: Model,
  variant: Variant,
  assumptions: Pick<Assumptions, 'kvBytesPerValue' | 'overheadGiB'>
): Fit {
  const perLayer =
    2 * model.kvHeads * model.headDim * assumptions.kvBytesPerValue;
  const perToken =
    perLayer *
    sum(
      model.attention.map(({ layers, window }) =>
        window === null ? layers : 0
      )
    );
  const perSequence =
    perLayer *
    sum(model.attention.map(({ layers, window }) => layers * (window ?? 0)));
  const budget =
    hardware.memoryGiB * GIB * hardware.usableShare -
    variant.weightsBytes -
    assumptions.overheadGiB * GIB;
  return {
    budget,
    perToken,
    perSequence,
    longest: Math.max(
      0,
      Math.min(model.maxContext, Math.floor((budget - perSequence) / perToken))
    ),
  };
}

interface Held {
  timeline: Timeline;
  tokens: Float64Array;
}
const held = (items: { interval: Interval; tokens: number }[]): Held => ({
  timeline: new Timeline(items.map(({ interval }) => interval)),
  tokens: Float64Array.from(items, ({ tokens }) => tokens),
});
const QUANTILES = { 0.9: 'p90', 0.95: 'p95', 0.99: 'p99' } as const;

/** The demand of the window, with every context cut to what a model takes: an
 * agent on that model would compact there. */
class Demand {
  readonly contexts: number[];
  readonly concurrency: Summary | null;
  /** Of the contexts. */
  readonly lengths: Summary | null;
  private readonly flying: Held;
  private readonly resident: Held;
  private readonly cache = new Map<string, number>();

  constructor(
    private readonly scope: Scope,
    activity: Activity,
    private readonly assumptions: Assumptions
  ) {
    this.contexts = scope.requests.flatMap(({ context }) =>
      context === null ? [] : [context]
    );
    this.lengths = summarize(this.contexts);
    this.flying = held(
      scope.requests.flatMap((request) => {
        const interval = inferring(request);
        return interval && request.context !== null
          ? [{ interval, tokens: request.context + (request.output ?? 0) }]
          : [];
      })
    );
    this.resident = held(residentContexts(scope, activity.spans));
    this.concurrency = summarizeTime(
      durations(overlap(clip(activity.inference, scope.span)), scope.span)
    );
  }

  /** Bytes of cache at the planning quantile of the time. */
  bytes(kind: 'flying' | 'resident', { perToken, perSequence, longest }: Fit) {
    const key = [kind, perToken, perSequence, longest].join();
    const known = this.cache.get(key);
    if (known !== undefined) return known;
    const { timeline, tokens } = this[kind];
    // In whole tokens, a sequence's fixed part as the tokens it is worth.
    const fixed = Math.ceil(perSequence / perToken);
    const steps = timeline.steps(
      (index) => Math.min(tokens[index]!, longest) + fixed
    );
    const { value, ms } = pieces(steps, this.scope.span);
    const found =
      quantileHeld(value, ms, this.assumptions.concurrencyQuantile) * perToken;
    this.cache.set(key, found);
    return found;
  }

  servable(longest: number): number | null {
    return share(
      this.contexts.filter((context) => context <= longest).length,
      this.contexts.length
    );
  }

  /** The planning context among the requests the model can take. */
  context(longest: number): number {
    return Math.min(
      longest,
      this.lengths?.[QUANTILES[this.assumptions.contextQuantile]] ?? 0
    );
  }
}

/** Hardware with the same memory holds the same: named once, together. */
function kinds(hardware: Hardware[]): Hardware[] {
  return [
    ...groupBy(hardware, (entry) =>
      [entry.memoryGiB, entry.usableShare].join()
    ).values(),
  ].map((group) => {
    const words = group.map(({ name }) => name.split(' '));
    const [first] = words;
    let same = 0;
    while (
      group.length > 1 &&
      words.every(
        (name) => name.length > same + 1 && name[same] === first![same]
      )
    )
      same++;
    const rest = words.map((name) => name.slice(same).join(' ')).join(' / ');
    return {
      ...group[0]!,
      name: [...first!.slice(0, same), rest].join(' '),
    };
  });
}

function memoryRows(demand: Demand, assumptions: Assumptions): Cell[][] {
  return kinds(assumptions.hardware).flatMap((hardware) =>
    assumptions.models.flatMap((model) =>
      model.variants.map((variant): Cell[] => {
        const name = [hardware.name, model.name, variant.precision];
        const weights = variant.weightsBytes / GIB;
        const found = fit(hardware, model, variant, assumptions);
        if (found.longest < 1)
          return [
            ...name,
            variant.basis,
            weights,
            'no',
            ...Array<null>(5 + 2 * assumptions.growth.length).fill(null),
          ];
        const context = demand.context(found.longest);
        const slots = Math.floor(
          found.budget / (context * found.perToken + found.perSequence)
        );
        const replicas = (kind: 'flying' | 'resident') =>
          assumptions.growth.map((growth) =>
            Math.ceil(
              (demand.bytes(kind, found) *
                growth *
                (1 + assumptions.headroom)) /
                found.budget
            )
          );
        return [
          ...name,
          variant.basis,
          weights,
          'yes',
          found.budget / GIB,
          found.longest,
          demand.servable(found.longest),
          context,
          slots,
          ...replicas('flying'),
          ...replicas('resident'),
        ];
      })
    )
  );
}

/** For each model on each hardware the most precise variant that still takes
 * the planning context, or the one that takes the longest. */
function choices(rows: Cell[][], columns: string[]): Cell[][] {
  const at = (name: string) => columns.indexOf(name);
  const [weights, longest, context] = [
    at('Weights (GiB)'),
    at('Longest context'),
    at('Planning context'),
  ];
  const fits = rows.filter((row) => row[at('Fits')] === 'yes');
  return [...groupBy(fits, (row) => `${row[0]}\n${row[1]}`).values()].map(
    (variants) => {
      const most = Math.max(...variants.map((row) => Number(row[context])));
      const able = variants.filter((row) => Number(row[longest]) >= most);
      return able.sort((a, b) => Number(b[weights]) - Number(a[weights]))[0]!;
    }
  );
}

interface Rates {
  output: Summary | null;
  fresh: Summary | null;
}

function throughputRows(rates: Rates, assumptions: Assumptions): Cell[][] {
  const needed = (demand: Summary | null, speed: number | null) =>
    assumptions.growth.map((growth) =>
      demand && speed
        ? Math.ceil((demand.p95 * growth * (1 + assumptions.headroom)) / speed)
        : null
    );
  return assumptions.benchmarks.map((result) => {
    const output = needed(rates.output, result.outputTokensPerSecond);
    const prompt = needed(rates.fresh, result.promptTokensPerSecond);
    return [
      result.hardware,
      result.model,
      result.precision,
      result.concurrency,
      result.outputTokensPerSecond,
      result.promptTokensPerSecond,
      ...output.map((replicas, index) =>
        replicas === null ? null : Math.max(replicas, prompt[index] ?? 0)
      ),
      result.source,
    ];
  });
}

/** The requests of the day with the most inference time. */
export function busiestDay(scope: Scope): { day: string; arrivals: Arrival[] } {
  const timed = scope.requests.flatMap((request) => {
    const interval = inferring(request);
    return interval
      ? [{ at: interval[0], service: interval[1] - interval[0] }]
      : [];
  });
  let best = { day: '', arrivals: [] as Arrival[], work: 0 };
  for (const [day, arrivals] of [...groupBy(timed, ({ at }) => dayOf(at))].sort(
    ([a], [b]) => (a < b ? -1 : 1)
  )) {
    const work = sum(arrivals.map(({ service }) => service));
    if (work > best.work) best = { day, arrivals, work };
  }
  return {
    day: best.day,
    arrivals: best.arrivals.sort(
      (a, b) => a.at - b.at || a.service - b.service
    ),
  };
}

const SLOTS = [1, 2, 4, 8, 16, 32, 64, 128];

function queueing(scope: Scope, assumptions: Assumptions): Table[] {
  const { day, arrivals } = busiestDay(scope);
  const common = {
    window: day || scope.window.label,
    sources: sourcesOf(scope.requests),
    basis: 'estimated' as const,
  };
  const target = {
    wait: assumptions.waitTargetSeconds * 1000,
    share: assumptions.waitQuantile,
  };
  const percent = assumptions.waitQuantile * 100;
  return [
    table({
      ...common,
      id: 'queue_slots',
      title: 'Slots needed on the busiest day',
      columns: [
        'Growth',
        'Requests',
        `Slots for ${percent}% to wait at most ${assumptions.waitTargetSeconds} s`,
      ],
      rows: arrivals.length
        ? assumptions.growth.filter(Number.isInteger).map((growth) => {
            const load = grown(arrivals, growth);
            return [growth, load.length, slotsFor(load, target)];
          })
        : [],
      note: 'Recorded arrivals, first come first served, each request as long as it took in the cloud. Local hardware that is slower for each request needs more in proportion. Agents that wait would also ask later, so this is an upper bound.',
    }),
    table({
      ...common,
      id: 'queue_waits',
      title: 'Waiting on the busiest day, today’s demand',
      columns: [
        'Slots',
        'Share that waits',
        'Median wait (s)',
        'p95 wait (s)',
        'Max wait (s)',
      ],
      rows: arrivals.length
        ? SLOTS.map((slots) => {
            const waited = waits(arrivals, slots);
            return [
              slots,
              share(waited.filter((wait) => wait > 0).length, waited.length),
              quantile(waited, 0.5) / 1000,
              quantile(waited, 0.95) / 1000,
              quantile(waited, 1) / 1000,
            ];
          })
        : [],
    }),
  ];
}

function demandRows(
  scope: Scope,
  demand: Demand,
  rates: Rates,
  { growth, headroom, concurrencyQuantile, contextQuantile }: Assumptions
): Cell[][] {
  const calls = scope.requests.filter(({ turnTotal }) => !turnTotal);
  const timed = calls.filter((call) => inferring(call)).length;
  const upscale = timed ? calls.length / timed : 1;
  const at = QUANTILES[concurrencyQuantile];
  const plain = { perToken: 1, perSequence: 0, longest: Infinity, budget: 0 };
  const rows: [string, string, number | null][] = [
    [
      `Simultaneous requests, ${at} of the time`,
      'requests',
      demand.concurrency ? demand.concurrency[at] * upscale : null,
    ],
    [
      'Simultaneous requests, most',
      'requests',
      demand.concurrency ? demand.concurrency.max * upscale : null,
    ],
    [
      `Context and output in flight, ${at} of the time`,
      'tokens',
      demand.bytes('flying', plain) || null,
    ],
    [
      `Contexts of all active agents, ${at} of the time`,
      'tokens',
      demand.bytes('resident', plain) || null,
    ],
    ['Output, p95 of busy minutes', 'tokens/s', rates.output?.p95 ?? null],
    [
      'Uncached input, p95 of busy minutes',
      'tokens/s',
      rates.fresh?.p95 ?? null,
    ],
  ];
  return [
    ...rows.map(([name, unit, value]): Cell[] => [
      name,
      unit,
      ...growth.map((times) =>
        value === null ? null : value * times * (1 + headroom)
      ),
    ]),
    [
      `Context of one request, ${QUANTILES[contextQuantile]}`,
      'tokens',
      ...growth.map(() => demand.lengths?.[QUANTILES[contextQuantile]] ?? null),
    ],
  ];
}

export function capacity(
  scope: Scope,
  activity: Activity,
  assumptions: Assumptions
): Table[] {
  const demand = new Demand(scope, activity, assumptions);
  const { output, fresh } = demandRates(scope);
  const rates: Rates = {
    output: summarize([...output.filter((value) => value > 0)]),
    fresh: summarize([...fresh.filter((value) => value > 0)]),
  };
  const times = assumptions.growth.map((growth) => `${growth}×`);
  const common = {
    window: scope.window.label,
    sources: [...sourcesOf(scope.requests), 'assumptions'],
    basis: 'estimated' as const,
  };
  const columns = [
    'Hardware',
    'Model',
    'Precision',
    'Weights are',
    'Weights (GiB)',
    'Fits',
    'KV cache (GiB)',
    'Longest context',
    'Requests that fit it',
    'Planning context',
    'Requests at once',
    ...times.map((growth) => `Replicas ${growth}, requests in flight`),
    ...times.map((growth) => `Replicas ${growth}, all active agents cached`),
  ];
  const chosen = [
    'Longest context',
    'Requests that fit it',
    'Requests at once',
    ...times.map((growth) => `Replicas ${growth}, requests in flight`),
    `Replicas ${times[0]}, all active agents cached`,
  ];
  const memory = memoryRows(demand, assumptions);
  const percent = `${assumptions.headroom * 100}%`;
  return [
    table({
      ...common,
      id: 'capacity_demand',
      title: `Demand to plan for, ${percent} headroom included`,
      columns: ['Demand', 'Unit', ...times],
      rows: demandRows(scope, demand, rates, assumptions),
      note: 'Growth is linear: that many times the same work at the same hours. Simultaneous requests are scaled up for those whose time is unknown.',
    }),
    table({
      ...common,
      id: 'capacity_choice',
      title: 'What one GPU holds, by memory alone',
      columns: columns.slice(0, 3).concat(chosen),
      rows: choices(memory, columns).map((row) => [
        ...row.slice(0, 3),
        ...chosen.map((name) => row[columns.indexOf(name)] ?? null),
      ]),
      note: 'For each model the most precise variant that takes the planning context, or else the longest. Replicas are a lower bound: contexts are taken to fill each one without gaps. Whether a replica is fast enough only a benchmark shows. A longer request counts as compacted to the longest context.',
    }),
    table({
      ...common,
      id: 'capacity_memory',
      title: 'Every model and precision in the memory of one GPU',
      columns,
      rows: memory,
      series: true,
      note: 'A prefix that two requests share is counted twice.',
    }),
    table({
      ...common,
      id: 'capacity_throughput',
      title: 'Replicas by measured throughput',
      columns: [
        'Hardware',
        'Model',
        'Precision',
        'Concurrency',
        'Output (tokens/s)',
        'Prompt (tokens/s)',
        ...times.map((growth) => `Replicas ${growth}`),
        'Benchmark',
      ],
      rows: throughputRows(rates, assumptions),
      note: assumptions.benchmarks.length
        ? 'The larger of the replicas for output and for uncached input, both at the p95 of busy minutes.'
        : 'Unavailable: no benchmark was imported. Nothing here is guessed from a data sheet.',
    }),
    ...queueing(scope, assumptions),
  ];
}
