import { accounting } from './accounting';
import type { Assumptions } from './assumptions';
import { pricesOf } from './costs';
import { hybrid, REASONS, type Gate, type Hybrid } from './hybrid';
import type { Request, Scope } from './load';
import { sum, table, type Cell, type Table } from './metrics';
import {
  candidates,
  loadsOf,
  slower,
  slowing,
  usualContext,
  type Candidate,
  type Load,
} from './replay';
import {
  accountsOf,
  measuredLimits,
  needed,
  peakWeek,
  withMeasuredLimits,
  type Account,
  type Needed,
} from './subscriptions';

/** What one GPU is worth with the cloud behind it: what it takes over, what
 * is left, which subscriptions that leaves unused and what a second one adds.
 * Whether the model does the work as well is a separate assumption. */
const SOURCES = ['claude', 'codex', 'antigravity', 'grok'] as const;
const HOURS = 24 * 30.4;
const HORIZONS = [24, 36];

/** A number for each of some names. */
class Names {
  private readonly known = new Map<string, number>();
  of(name: string): number {
    const found = this.known.get(name) ?? this.known.size;
    this.known.set(name, found);
    return found;
  }
  get size(): number {
    return this.known.size;
  }
}

const DAY = 86_400_000;
type Shares = Record<Counted, number>;
type Numbers = (of: (request: Request) => number) => Float64Array;

/** The recorded work of one stretch as columns, for many runs over it. */
class Work {
  private readonly value: Float64Array;
  /** What the cloud asks when a GPU had the prefix instead of it. */
  private readonly anew: Float64Array;
  private readonly input: Float64Array;
  private readonly fresh: Float64Array;
  private readonly session: Float64Array;
  private readonly task: Float64Array;
  private readonly day: Float64Array;
  private readonly sessions = new Names();
  private readonly tasks = new Names();
  private readonly everything: Request[];
  private readonly totals: Shares;
  /** Requests no replay can hold: the cloud keeps them. */
  private readonly rest: { request: Request; usd: number }[];
  private readonly counted = new WeakMap<Hybrid, Shares>();
  private readonly weeks = new WeakMap<object, Map<string, number>>();

  constructor(
    readonly load: Load,
    private readonly scope: Scope,
    cost: (request: Request) => number | null
  ) {
    const { origins, span } = load;
    const { lineage } = scope;
    const column: Numbers = (of) => Float64Array.from(origins, of);
    const taskOf = ({ session }: Request) =>
      this.tasks.of(lineage.rootOf(session));
    this.value = column((request) => cost(request) ?? 0);
    this.anew = column((request) => {
      const { cost: own, uncached, cached } = request;
      // What a client recorded as its price has no parts to take apart.
      if (own !== null) return own;
      const input = (uncached ?? 0) + (cached ?? 0);
      return cost({ ...request, uncached: input, cached: 0 }) ?? 0;
    });
    this.input = column(inputOf);
    this.fresh = column(freshOf);
    this.session = column(({ session }) => this.sessions.of(session));
    this.task = column(taskOf);
    this.day = column(({ end }) => this.dayOf(end));
    this.everything = scope.requests.filter((request) => {
      const at = request.start ?? request.end;
      return at >= span[0] && at < span[1];
    });
    const simulated = new Set<Request>(origins);
    this.rest = this.everything
      .filter((request) => !simulated.has(request))
      .map((request) => ({ request, usd: cost(request) ?? 0 }));
    for (const { request } of this.rest) {
      this.sessions.of(request.session);
      taskOf(request);
    }
    this.totals = {
      requests: this.everything.filter(({ turnTotal }) => !turnTotal).length,
      input: sum(this.everything.map(inputOf)),
      fresh: sum(this.everything.map(freshOf)),
      output: sum(this.everything.map(({ output }) => output)),
      sessions: this.sessions.size,
      tasks: this.tasks.size,
      value: sum(this.value) + sum(this.rest.map(({ usd }) => usd)),
    };
  }

  private dayOf(at: number): number {
    const [from, to] = this.load.span;
    const last = Math.max(0, Math.ceil((to - from) / DAY) - 1);
    return Math.min(last, Math.max(0, Math.floor((at - from) / DAY)));
  }

  /** Of all that was recorded, the share that ran locally. A session or a
   * task counts when all of it did. */
  shares(run: Hybrid): Shares {
    const known = this.counted.get(run) ?? this.count(run);
    this.counted.set(run, known);
    return known;
  }
  private count(run: Hybrid): Shares {
    const { went } = run;
    const { origins } = this.load;
    const part = { requests: 0, input: 0, fresh: 0, output: 0 };
    const away = new Uint8Array(this.sessions.size);
    const awayTasks = new Uint8Array(this.tasks.size);
    for (const { request } of this.rest) {
      away[this.sessions.of(request.session)] = 1;
      awayTasks[this.tasks.of(this.scope.lineage.rootOf(request.session))] = 1;
    }
    for (let index = 0; index < went.length; index++) {
      if (went[index]) {
        away[this.session[index]!] = 1;
        awayTasks[this.task[index]!] = 1;
        continue;
      }
      part.requests++;
      part.input += this.input[index]!;
      part.fresh += this.fresh[index]!;
      part.output += origins[index]!.output;
    }
    const { totals } = this;
    const of = (key: Counted, amount: number) =>
      totals[key] ? amount / totals[key] : 0;
    const whole = (flags: Uint8Array) => flags.length - sum(flags);
    return {
      requests: of('requests', part.requests),
      input: of('input', part.input),
      fresh: of('fresh', part.fresh),
      output: of('output', part.output),
      value: of('value', this.moved(run)),
      sessions: of('sessions', whole(away)),
      tasks: of('tasks', whole(awayTasks)),
    };
  }

  /** List price moved off the cloud, less what moving sessions costs it. */
  moved({ went, cold }: Hybrid): number {
    let usd = 0;
    for (let index = 0; index < went.length; index++)
      if (!went[index]) usd += this.value[index]!;
      else if (cold[index]) usd -= this.anew[index]! - this.value[index]!;
    return usd;
  }

  /** The dearest week left to a provider, or to all of them together. */
  week(source: string | null, run: Hybrid | null): number {
    const weeks = this.weeks.get(run ?? this) ?? new Map<string, number>();
    this.weeks.set(run ?? this, weeks);
    const known = weeks.get(source ?? '') ?? this.dearest(source, run);
    weeks.set(source ?? '', known);
    return known;
  }
  private dearest(source: string | null, run: Hybrid | null): number {
    const { origins, span } = this.load;
    const own = ({ source: from }: Request) => !source || from === source;
    const days = new Float64Array(Math.max(1, this.dayOf(span[1]) + 1));
    for (let index = 0; index < origins.length; index++) {
      if (!own(origins[index]!) || (run && !run.went[index])) continue;
      const column = run?.cold[index] ? this.anew : this.value;
      days[this.day[index]!]! += column[index]!;
    }
    for (const { request, usd } of this.rest)
      if (own(request)) days[this.dayOf(request.end)]! += usd;
    return peakWeek(days);
  }

  /** What the replay holds of each source, for the audit. */
  coverage(): Cell[][] {
    const { origins } = this.load;
    return SOURCES.flatMap((source): Cell[][] => {
      const all = this.everything.filter((entry) => entry.source === source);
      if (!all.length) return [];
      const held = origins.filter((entry) => entry.source === source);
      const share = (of: (request: Request) => number) => {
        const whole = sum(all.map(of));
        return whole ? sum(held.map(of)) / whole : null;
      };
      const calls = all.filter(({ turnTotal }) => !turnTotal);
      return [
        [
          source,
          calls.length,
          calls.length ? held.length / calls.length : null,
          share(inputOf),
          share(({ output }) => output ?? 0),
          held.length >= calls.length
            ? 'nothing is missing'
            : held.length
              ? 'some have no known start'
              : 'tokens are known for whole turns only',
        ],
      ];
    });
  }

  /** Whether a task may go local when so large a share of them is trusted:
   * by a digest of its name, so the same ones each time. */
  trusted(share: number): (index: number) => boolean {
    const { lineage } = this.scope;
    const picked = new Map(
      this.load.origins.map(({ session }) => {
        const root = lineage.rootOf(session);
        return [
          this.tasks.of(root),
          Bun.hash.crc32(root) / 2 ** 32 < share,
        ] as const;
      })
    );
    return (index) => picked.get(this.task[index]!)!;
  }
  readonly helper = (index: number): boolean =>
    this.scope.lineage.of(this.load.origins[index]!.session).depth > 0;
  readonly from =
    (source: string) =>
    (index: number): boolean =>
      this.load.origins[index]!.source === source;
}

type Counted =
  'requests' | 'input' | 'fresh' | 'output' | 'sessions' | 'tasks' | 'value';

const inputOf = ({ uncached, cached, cacheWrite }: Request): number =>
  (uncached ?? 0) + (cached ?? 0) + (cacheWrite ?? 0);
const freshOf = ({ uncached, cacheWrite }: Request): number =>
  (uncached ?? 0) + (cacheWrite ?? 0);

const MOST = [2, 4, 8, 16, 32, 64];
const PATIENCE = [0, 5, 30];
const READING = [10, 30];

interface Tried {
  gate: Gate;
  run: Hybrid;
  moved: number;
  /** Whether the agents stay within the accepted slowdown. */
  fine: boolean;
}

function tried(
  work: Work,
  engine: Candidate['engine'],
  { hybrid: { slowdownTarget } }: Assumptions
): Tried[] {
  const gates = MOST.filter((most) => most <= engine.maxSequences).flatMap(
    (most) =>
      PATIENCE.flatMap((patience) =>
        READING.map((reading): Gate => ({
          gpus: 1,
          most,
          patience,
          reading,
          commitment: 1,
        }))
      )
  );
  return gates.map((gate) => {
    const run = hybrid(work.load.requests, engine, gate);
    return {
      gate,
      run,
      moved: work.moved(run),
      fine: run.slowdown <= slowdownTarget,
    };
  });
}

/** The gate that takes most off the cloud without slowing the agents more
 * than accepted, or the one that slows them least. */
const best = (all: Tried[]): Tried => {
  const fine = all.filter((entry) => entry.fine);
  return fine.length
    ? fine.reduce((best, entry) => (entry.moved > best.moved ? entry : best))
    : all.reduce((best, entry) =>
        entry.run.slowdown < best.run.slowdown ? entry : best
      );
};

/** The best gate for each number of requests at once on the busiest day, and
 * of these the best over the longer stretch that also stays fine there. */
function chosen(
  all: Tried[],
  longer: Work,
  engine: Candidate['engine'],
  { hybrid: { slowdownTarget } }: Assumptions
): Gate {
  const fine = all.filter((entry) => entry.fine);
  const each = MOST.flatMap((most) => {
    const same = fine.filter((entry) => entry.gate.most === most);
    return same.length ? [best(same).gate] : [];
  });
  const again = (each.length ? each : [best(all).gate]).map((gate): Tried => {
    const run = hybrid(longer.load.requests, engine, gate);
    const moved = longer.moved(run);
    return { gate, run, moved, fine: run.slowdown <= slowdownTarget };
  });
  return best(again).gate;
}

const GATE = [
  'Requests at once',
  'Longest wait for a place (s)',
  'Longest reading of a prompt (s)',
];
const gateCells = ({ most, patience, reading }: Gate): Cell[] => [
  most,
  patience,
  reading,
];
const SHARES = [
  'Local requests',
  'Local input tokens',
  'Local uncached input tokens',
  'Local output tokens',
  'Local sessions, whole',
  'Local tasks, whole',
  'Local part of the list price',
];
const shareCells = (shares: Record<Counted, number>): Cell[] => [
  shares.requests,
  shares.input,
  shares.fresh,
  shares.output,
  shares.sessions,
  shares.tasks,
  shares.value,
];
const FIGURES = [
  'Share of time busy',
  'Share of prompts cached',
  'p95 wait for a place (s)',
  'p95 first token (s)',
  'Local request time against the cloud',
  'Agents’ time against recorded',
];
const figureCells = (run: Hybrid): Cell[] => [
  run.busy,
  run.hitRate,
  run.queue?.p95 ?? null,
  run.firstToken?.p95 ?? null,
  run.localPace,
  run.slowdown,
];
const AWAY = REASONS.slice(1).map((reason) => `Share overflowed: ${reason}`);
const awayCells = ({ went }: Hybrid): Cell[] => {
  const counts = REASONS.map(() => 0);
  for (const reason of went) counts[reason]!++;
  return counts.slice(1).map((count) => count / Math.max(1, went.length));
};

/** One provider or, with null, all as one pool. */
interface Demand {
  source: string | null;
  accounts: Account[] | null;
  before: Needed | null;
}

interface Saving {
  /** Dollars a month of accounts no longer needed thanks to the GPU. */
  usd: number | null;
  accounts: number | null;
  /** Accounts that would still have to be bought. */
  short: number | null;
}

class Subscriptions {
  readonly separate: Demand[];
  readonly pool: Demand;
  constructor(
    private readonly work: Work,
    private readonly assumptions: Assumptions
  ) {
    const { subscriptions } = assumptions;
    const of = (source: string | null): Demand => {
      const accounts = accountsOf(subscriptions, source ?? undefined);
      const before = accounts && this.after({ source, accounts }, null);
      return { source, accounts, before };
    };
    this.separate = SOURCES.map(of);
    this.pool = of(null);
  }
  after(
    { source, accounts }: Pick<Demand, 'source' | 'accounts'>,
    run: Hybrid | null
  ): Needed | null {
    return (
      accounts &&
      needed(accounts, this.work.week(source, run), this.assumptions.headroom)
    );
  }
  saving(run: Hybrid, pooled: boolean): Saving {
    const demands = (pooled ? [this.pool] : this.separate).filter(
      ({ accounts }) => accounts
    );
    if (!demands.length) return { usd: null, accounts: null, short: null };
    const after = demands.map((demand) => this.after(demand, run)!);
    const before = demands.map((demand) => demand.before!);
    return {
      usd:
        sum(after.map(({ savedUsd }) => savedUsd)) -
        sum(before.map(({ savedUsd }) => savedUsd)),
      accounts:
        sum(before.map(({ kept }) => kept)) -
        sum(after.map(({ kept }) => kept)),
      short: sum(after.map(({ short }) => short)),
    };
  }
}

interface Outcome {
  candidate: Candidate;
  speed: number;
  gpus: number;
  gate: Gate;
  /** By load. */
  runs: Hybrid[];
}

const powerOf = (
  { candidate, gpus }: Outcome,
  { busy }: Hybrid,
  { electricityUsdPerKwh: price }: Assumptions
): number | null =>
  price === null
    ? null
    : (candidate.hardware.watts / 1000) * HOURS * busy * gpus * price;

const months = (price: number | null, saved: number | null): Cell =>
  price === null || saved === null ? null : saved > 0 ? price / saved : 'never';

/** For each number of requests at once, the waits that move most. */
const stepRows = (all: Tried[], work: Work, about: Cell[]): Cell[][] =>
  MOST.flatMap((most): Cell[][] => {
    const same = all.filter((entry) => entry.gate.most === most);
    if (!same.length) return [];
    const { gate, run, fine } = same.reduce((top, entry) =>
      entry.moved > top.moved ? entry : top
    );
    const { requests, value } = work.shares(run);
    return [
      [
        ...about,
        ...gateCells(gate),
        requests,
        value,
        ...figureCells(run),
        fine ? 'yes' : 'no',
      ],
    ];
  });

export interface HybridReport {
  tables: Table[];
  findings: string[];
}

const pct = (share: number) => `${(share * 100).toFixed(0)}%`;
const usd = (amount: number) =>
  `$${Math.round(amount).toLocaleString('en-US')}`;

export function hybridReport(
  scope: Scope,
  assumptions: Assumptions
): HybridReport {
  const { hybrid: wanted } = assumptions;
  const loads = loadsOf(scope);
  const common = {
    window: scope.window.label,
    basis: 'estimated' as const,
    sources: ['recorded requests', 'published speeds', 'assumptions'],
  };
  const prices = pricesOf(scope, assumptions);
  assumptions = {
    ...assumptions,
    subscriptions: withMeasuredLimits(
      assumptions.subscriptions,
      measuredLimits(scope, (request) => prices.cost(request))
    ),
  };
  const works = loads.map(
    (load) => new Work(load, scope, (request) => prices.cost(request))
  );
  const found = candidates(assumptions, usualContext(scope)).found.filter(
    ({ hardware, model, variant }) =>
      wanted.hardware.includes(hardware.name) &&
      model.name === wanted.model &&
      variant.precision === wanted.precision
  );
  if (!works.length || !found.length) return { tables: [], findings: [] };
  const [busiest] = works as [Work, ...Work[]];
  const whole = works.at(-1)!;
  const longer = works.length > 2 ? works[1]! : busiest;
  const frontier: Cell[][] = [];
  const steps: Cell[][] = [];
  const outcomes: Outcome[] = [];
  for (const candidate of found)
    for (const speed of wanted.speeds) {
      const engine = slower(candidate.engine, speed);
      const all = tried(busiest, engine, assumptions);
      const gate = chosen(all, longer, engine, assumptions);
      for (const entry of all)
        frontier.push([
          candidate.hardware.name,
          speed,
          ...gateCells(entry.gate),
          ...shareCells(busiest.shares(entry.run)),
          ...figureCells(entry.run),
          ...awayCells(entry.run),
        ]);
      if (speed === wanted.plannedSpeed || speed === 1)
        steps.push(...stepRows(all, busiest, [candidate.hardware.name, speed]));
      for (const gpus of [1, 2])
        outcomes.push({
          candidate,
          speed,
          gpus,
          gate: { ...gate, gpus },
          runs: works.map(({ load }) =>
            hybrid(load.requests, engine, { ...gate, gpus })
          ),
        });
    }
  const perLoad = (
    cells: (run: Hybrid, index: number, outcome: Outcome) => Cell[]
  ) =>
    outcomes.flatMap((outcome) =>
      outcome.runs.map((run, index): Cell[] => [
        outcome.candidate.hardware.name,
        outcome.speed,
        outcome.gpus,
        works[index]!.load.name,
        ...cells(run, index, outcome),
      ])
    );
  const plans = new Subscriptions(whole, assumptions);
  const shown = outcomes.filter(
    ({ speed }) => speed === 1 || speed === wanted.plannedSpeed
  );
  const trust = trusted(whole, plans, outcomes, assumptions);
  return {
    findings: conclusions(works, plans, outcomes, assumptions),
    tables: [
      table({
        ...common,
        id: 'hybrid_replacement',
        title: 'Local shares with one GPU and with two',
        columns: [
          'Hardware',
          'Share of the known speed',
          'GPUs',
          'Load',
          ...SHARES,
        ],
        rows: perLoad((run, index) => shareCells(works[index]!.shares(run))),
        note: `A simulation. It is about capacity alone: every session may go local, whatever the model can do. Shares are of all that was recorded, with what the replay cannot hold counted as cloud. A session or task is local when no request of it went to the cloud. `,
      }),
      table({
        ...common,
        id: 'hybrid_gpu',
        title: 'GPU performance and reasons for overflow',
        columns: [
          'Hardware',
          'Share of the known speed',
          'GPUs',
          'Load',
          ...GATE,
          ...FIGURES,
          ...AWAY,
        ],
        rows: perLoad((run, _index, { gate }) => [
          ...gateCells(gate),
          ...figureCells(run),
          ...awayCells(run),
        ]),
        note: `The gate is the one that took most of the list price off the cloud over the last 7 days and the busiest day while all agents together took at most ${wanted.slowdownTarget} times their recorded time; the window and the second GPU use the same one. Overflow is by the reason the session left, and is a share of the replayed requests. “Local request time against the cloud” is the mean pace of a local request, its waiting included.`,
      }),
      table({
        ...common,
        id: 'hybrid_thresholds',
        title: 'How many requests to let in at once, on the busiest day',
        columns: [
          'Hardware',
          'Share of the known speed',
          ...GATE,
          'Local requests',
          'Local part of the list price',
          ...FIGURES,
          `Within ${wanted.slowdownTarget}× the time`,
        ],
        rows: steps,
        note: 'For each number of requests at once, the waits that took most off the cloud. Letting in more moves more work and makes each local agent slower. Every combination is in hybrid_thresholds_all.csv.',
      }),
      table({
        ...common,
        id: 'hybrid_thresholds_all',
        title: 'Every gate tried on the busiest day',
        columns: [
          'Hardware',
          'Share of the known speed',
          ...GATE,
          ...SHARES,
          ...FIGURES,
          ...AWAY,
        ],
        rows: frontier,
        series: true,
      }),
      cloudTable(plans, shown, whole, common),
      {
        ...cloudTable(plans, outcomes, whole, common),
        id: 'hybrid_cloud_all',
        series: true,
      },
      table({ ...common, ...money(plans, outcomes, whole, assumptions) }),
      secondTable(plans, outcomes, assumptions, common),
      table({ ...common, ...trust }),
      depthTable(assumptions, common),
      table({
        ...common,
        basis: 'derived',
        id: 'hybrid_coverage',
        title: 'Audit: how much of the record the replay holds',
        columns: [
          'Provider',
          'Requests recorded',
          'Share of requests replayed',
          'Share of input tokens replayed',
          'Share of output tokens replayed',
          'What is missing',
        ],
        rows: whole.coverage(),
        note: 'What is not replayed stays with the cloud in every share and cost here, so the local shares are lower than they could be, never higher.',
      }),
      auditTable(whole, outcomes, assumptions, common),
      { ...accounting(scope), title: 'Audit: whether the token counts add up' },
    ],
  };
}

type Common = Pick<Table, 'window' | 'basis' | 'sources'>;

function cloudTable(
  plans: Subscriptions,
  outcomes: Outcome[],
  whole: Work,
  common: Common
): Table {
  const rows: Cell[][] = [];
  for (const demand of [...plans.separate, plans.pool]) {
    const name = demand.source ?? 'all as one pool';
    const before = whole.week(demand.source, null);
    const row = (label: Cell[], week: number, left: Needed | null): Cell[] => [
      name,
      ...label,
      week,
      before ? week / before : null,
      demand.accounts?.length ?? null,
      left?.kept ?? null,
      left?.short ?? null,
      left && demand.before ? demand.before.kept - left.kept : null,
    ];
    rows.push(row(['no GPU', null, 0], before, demand.before));
    for (const outcome of outcomes) {
      const run = outcome.runs.at(-1)!;
      rows.push(
        row(
          [outcome.candidate.hardware.name, outcome.speed, outcome.gpus],
          whole.week(demand.source, run),
          plans.after(demand, run)
        )
      );
    }
  }
  return table({
    ...common,
    id: 'hybrid_cloud',
    title: 'Cloud demand that remains, and the accounts it needs',
    columns: [
      'Provider',
      'Hardware',
      'Share of the known speed',
      'GPUs',
      'Dearest 7 days left (USD at list price)',
      'Share of it left',
      'Accounts now',
      'Of them needed',
      'Accounts short',
      'Accounts the GPU makes unneeded',
    ],
    rows,
    note: 'An account is needed as long as the dearest 7 days need it, with headroom, so a smaller share of tokens may free none. List price stands for what providers meter, which they do not publish. “All as one pool” assumes that any provider’s model may do any of the overflow. Blank accounts: nobody gave the limit of one, see weeklyListUsd of subscriptions.',
  });
}

function money(
  plans: Subscriptions,
  outcomes: Outcome[],
  whole: Work,
  assumptions: Assumptions
) {
  const paid = assumptions.subscriptions.length
    ? sum(
        assumptions.subscriptions.map(
          ({ monthlyUsd, count }) => monthlyUsd * count
        )
      )
    : null;
  const rows = outcomes.flatMap((outcome) =>
    [false, true].map((pooled): Cell[] => {
      const run = outcome.runs.at(-1)!;
      const { hardware } = outcome.candidate;
      const { usd: saved, accounts } = plans.saving(run, pooled);
      const power = powerOf(outcome, run, assumptions);
      const price =
        hardware.priceUsd === null ? null : hardware.priceUsd * outcome.gpus;
      const net = saved === null || power === null ? null : saved - power;
      return [
        hardware.name,
        outcome.speed,
        outcome.gpus,
        pooled ? 'one pool' : 'each on its own',
        whole.shares(run).value,
        price,
        paid,
        accounts,
        saved,
        power,
        paid === null || net === null ? null : paid - net,
        net,
        months(price, net),
        ...HORIZONS.map((horizon) =>
          price === null || power === null ? null : price / horizon + power
        ),
      ];
    })
  );
  return {
    id: 'hybrid_money',
    title: 'Monthly cost',
    columns: [
      'Hardware',
      'Share of the known speed',
      'GPUs',
      'Providers',
      'Local part of the list price',
      'Hardware (USD)',
      'Subscriptions now (USD/month)',
      'Accounts unneeded because of the GPU',
      'Price of those accounts (USD/month)',
      'Electricity (USD/month)',
      'Operating cost with it (USD/month)',
      'Subscriptions now less operating cost (USD/month)',
      'Hardware price ÷ that difference (months)',
      ...HORIZONS.map(
        (horizon) => `Hardware price ÷ ${horizon}, plus electricity (USD/month)`
      ),
    ],
    rows,
    note: 'An account counts as unneeded only when the 7 days with the highest list price fit without all of it. Accounts that are unneeded even without a GPU are not counted. Electricity is the rated power for the time the GPU works; idling, cooling, the computer around it, repairs and resale are not in it.',
  };
}

function secondTable(
  plans: Subscriptions,
  outcomes: Outcome[],
  assumptions: Assumptions,
  common: Common
): Table {
  const { load } = { load: outcomes[0]!.runs.length - 1 };
  const rows: Cell[][] = [];
  for (let index = 0; index + 1 < outcomes.length; index += 2) {
    const [one, two] = [outcomes[index]!, outcomes[index + 1]!];
    const { hardware } = one.candidate;
    const [a, b] = [one.runs[load]!, two.runs[load]!];
    const local = (run: Hybrid) =>
      run.went.filter((went) => !went).length / Math.max(1, run.went.length);
    const power = [powerOf(one, a, assumptions), powerOf(two, b, assumptions)];
    const more =
      power[0] === null || power[1] === null ? null : power[1]! - power[0]!;
    for (const pooled of [false, true]) {
      const [first, second] = [
        plans.saving(a, pooled),
        plans.saving(b, pooled),
      ];
      const saved =
        first.usd === null || second.usd === null
          ? null
          : second.usd - first.usd;
      const net = saved === null || more === null ? null : saved - more;
      rows.push([
        hardware.name,
        one.speed,
        pooled ? 'one pool' : 'each on its own',
        local(a),
        local(b),
        b.busy,
        first.accounts,
        second.accounts,
        saved,
        more,
        net,
        months(hardware.priceUsd, net),
      ]);
    }
  }
  return table({
    ...common,
    id: 'hybrid_second',
    title: 'A second independent GPU',
    columns: [
      'Hardware',
      'Share of the known speed',
      'Providers',
      'Local requests with one',
      'Local requests with two',
      'Share of time busy, each of two',
      'Unneeded accounts with one',
      'Unneeded accounts with two',
      'Further price of unneeded accounts (USD/month)',
      'More electricity (USD/month)',
      'Change in subscriptions less operating cost (USD/month)',
      'Price of the second ÷ that change (months)',
    ],
    rows,
    note: 'Local shares here are of the replayed requests. Each GPU runs its own copy of the model and a session stays on one of them.',
  });
}

interface Trust {
  name: string;
  /** Null for everybody. */
  eligible: ((index: number) => boolean) | null;
  /** The provider whose accounts it is about, or all of them. */
  source: string | null;
}

function trustRow(
  { name, eligible, source }: Trust,
  { candidate, speed, gate, runs }: Outcome,
  whole: Work,
  plans: Subscriptions
): Cell[] {
  const run = eligible
    ? hybrid(
        whole.load.requests,
        slower(candidate.engine, speed),
        gate,
        eligible
      )
    : runs.at(-1)!;
  const before = whole.week(source, null);
  const demand =
    plans.separate.find((entry) => source && entry.source === source) ??
    plans.pool;
  const left = plans.after(demand, run);
  const shares = whole.shares(run);
  return [
    candidate.hardware.name,
    speed,
    name,
    shares.requests,
    shares.value,
    run.busy,
    source ?? 'all as one pool',
    before ? whole.week(source, run) / before : null,
    demand.accounts?.length ?? null,
    left?.kept ?? null,
    left && demand.before ? demand.before.kept - left.kept : null,
  ];
}

/** Trust is an assumption apart from capacity: here it decides who may go
 * local, and nothing else changes. */
function trusted(
  whole: Work,
  plans: Subscriptions,
  outcomes: Outcome[],
  { hybrid: wanted }: Assumptions
) {
  const cases: Trust[] = [
    ...wanted.trusted.map((share) => ({
      name: `${share * 100}% of the tasks`,
      eligible: whole.trusted(share),
      source: null,
    })),
    { name: 'every task', eligible: null, source: null },
    { name: 'sub-agents only', eligible: whole.helper, source: null },
    ...SOURCES.map((source) => ({
      name: `${source} sessions only`,
      eligible: whole.from(source),
      source,
    })),
  ];
  const rows = outcomes
    .filter(({ gpus, speed }) => gpus === 1 && speed === wanted.plannedSpeed)
    .flatMap((outcome) =>
      cases.map((entry) => trustRow(entry, outcome, whole, plans))
    );
  return {
    id: 'hybrid_trust',
    title: 'If only some of the work may go local',
    columns: [
      'Hardware',
      'Share of the known speed',
      'Trusted with',
      'Local requests',
      'Local part of the list price',
      'Share of time busy',
      'Provider',
      'Share of its dearest 7 days left',
      'Accounts now',
      'Of them needed',
      'Accounts the GPU makes unneeded',
    ],
    rows,
    note: 'An assumption about quality, not a finding: no model was evaluated unless the report’s table of engineering tasks says so. The tasks are picked by a digest of their name, not by how hard they are. “Sessions only” rows give the GPU to one provider’s work first.',
  };
}

function depthTable({ serving }: Assumptions, common: Common): Table {
  return table({
    ...common,
    id: 'hybrid_depth',
    title: 'Audit: decoding at long contexts',
    columns: [
      'Hardware',
      'Context (tokens)',
      'Measured by its author (tokens/s)',
      'Used here (tokens/s)',
      'Ignoring the context (tokens/s)',
    ],
    rows: serving.flatMap((shown) => {
      const [first] = shown.depth;
      if (!first) return [];
      const [from, speed] = first;
      return shown.depth.map(([tokens, measured]): Cell[] => [
        shown.hardware,
        tokens,
        measured,
        1 / (1 / speed + slowing(shown) * (tokens - from)),
        speed,
      ]);
    }),
    note: 'One stream. A step takes longer the more context all running requests have together. With 16 requests of 140,000 tokens that is 2.2 million tokens, far beyond any published test, so the speed of many long requests at once is the least certain number here.',
  });
}

function auditTable(
  whole: Work,
  outcomes: Outcome[],
  assumptions: Assumptions,
  common: Common
): Table {
  const rows = outcomes.flatMap((outcome): Cell[][] => {
    if (outcome.gpus > 1 || outcome.speed !== 1) return [];
    const { candidate, gate } = outcome;
    const { engine, hardware } = candidate;
    const { context: _context, ...speed } = engine.speed;
    const { resumable: _resumable, ...plain } = engine;
    const open = { ...gate, most: assumptions.maxSequences };
    const row = (name: string, changed: typeof engine, own: Gate): Cell[] => {
      const run =
        changed === engine
          ? outcome.runs.at(-1)!
          : hybrid(whole.load.requests, changed, own);
      return [
        hardware.name,
        name,
        own.most,
        whole.shares(run).requests,
        run.localPace,
        run.slowdown,
      ];
    };
    return [
      row('as used here', engine, gate),
      row('decoding as fast at any context', { ...engine, speed }, gate),
      row('any number of sessions can go on', plain, gate),
      row(
        `${open.most} requests at once, whatever was shown to work`,
        { ...engine, maxSequences: open.most },
        open
      ),
    ];
  });
  return table({
    ...common,
    id: 'hybrid_audit',
    title: 'Audit: what the assumptions about the engine change',
    columns: [
      'Hardware',
      'Assumption',
      'Requests at once',
      'Local requests',
      'Local request time against the cloud',
      'Agents’ time against recorded',
    ],
    rows,
    note: 'At the full published speed, over the whole window. The first row of each is what the other tables use.',
  });
}

/** Sentences that follow from the numbers by a fixed rule. */
function conclusions(
  works: Work[],
  plans: Subscriptions,
  outcomes: Outcome[],
  assumptions: Assumptions
): string[] {
  const { plannedSpeed } = assumptions.hybrid;
  const lines = outcomes
    .filter(({ gpus, speed }) => gpus === 1 && speed === plannedSpeed)
    .map((outcome) => {
      const { hardware } = outcome.candidate;
      const shares = outcome.runs.map((run, index) =>
        works[index]!.shares(run)
      );
      const run = outcome.runs.at(-1)!;
      const power = powerOf(outcome, run, assumptions);
      const must =
        power === null || hardware.priceUsd === null
          ? ''
          : ` Hardware price ÷ ${HORIZONS[1]}, plus electricity: ${usd(hardware.priceUsd / HORIZONS[1]! + power)} a month.`;
      const money = [false, true].map((pooled) => {
        const { usd: saved, accounts } = plans.saving(run, pooled);
        const how = pooled ? 'as one pool' : 'each provider on its own';
        if (saved === null || power === null || hardware.priceUsd === null)
          return null;
        const back = months(hardware.priceUsd, saved - power);
        return `${how}: ${accounts} (${usd(saved)} a month), ${typeof back === 'number' ? `${back.toFixed(0)} months` : 'no positive difference'}`;
      });
      return `**One ${hardware.name}** at ${pct(plannedSpeed)} of the published speed: ${pct(shares.at(-1)!.requests)} of all requests in the window are local, ${pct(shares[0]!.requests)} on the busiest day, with every session allowed to go local. ${money.every(Boolean) ? `Accounts unneeded because of the GPU, with their price, and hardware price ÷ (subscriptions now less operating cost): ${money.join('; ')}.` : 'The money figures are unknown until prices, electricity and the limits of the subscriptions are given.'}${must}`;
    });
  const unneeded = plans.separate.flatMap(({ source, accounts, before }) =>
    accounts && before && before.given.length
      ? [
          `**${source}**: ${before.given.length} of ${accounts.length} accounts (${usd(before.savedUsd)} a month) were not needed in the 7 days with the highest list price, without a GPU.`,
        ]
      : []
  );
  const short = plans.separate.flatMap(({ source, before }) =>
    before?.short
      ? [
          `**${source}**: in the 7 days with the highest list price, ${before.short} more ${before.short === 1 ? 'account was' : 'accounts were'} needed than there are.`,
        ]
      : []
  );
  return [
    ...lines,
    ...unneeded,
    ...short,
    ...(assumptions.benchmarks.length ? [] : ['No speed was measured here.']),
    ...(assumptions.evaluations.length
      ? []
      : ['No model was evaluated on the recorded tasks.']),
  ];
}
