import {
  subscriptionSpend,
  type Assumptions,
  type Hardware,
} from './assumptions';
import { total, union, type Interval } from './intervals';
import { tokensOf, type Request, type Scope } from './load';
import {
  groupBy,
  Meter,
  share,
  sourcesOf,
  sum,
  table,
  type Metric,
  type Table,
  type Cell,
} from './metrics';
import type { FactOf } from './schema';
import { summarize } from './statistics';
import { completedTasks } from './tasks';

/** What the same tokens cost at public list prices. The accounts used here
 * are subscriptions: what was actually paid is in no history, so it is an
 * assumption the reader gives. */
type Rate = FactOf<'rate'>;

const HOUR = 3_600_000;
const DAY = 86_400_000;

export class Prices {
  private readonly rates = new Map<string, Rate>();
  private readonly found = new Map<string, Rate | null>();

  constructor(
    rates: Rate[],
    private readonly assumptions: Pick<
      Assumptions,
      'rateAliases' | 'rateSuffixes'
    >
  ) {
    for (const rate of rates) this.rates.set(rate.key, rate);
  }

  /** The price of a model, by its name, a declared alias of it, or its name
   * without the variant a client appends. */
  of(model: string): Rate | null {
    const known = this.found.get(model);
    if (known !== undefined) return known;
    let name = model;
    let rate = this.lookup(name);
    while (!rate) {
      const suffix = this.assumptions.rateSuffixes.find((end) =>
        name.endsWith(end)
      );
      if (!suffix) break;
      name = name.slice(0, -suffix.length);
      rate = this.lookup(name);
    }
    this.found.set(model, rate);
    return rate;
  }

  private lookup(name: string): Rate | null {
    const alias = this.assumptions.rateAliases[name];
    return this.rates.get(alias ?? name) ?? null;
  }

  /** US dollars, or null when no price is known. */
  cost(request: Request): number | null {
    if (request.cost !== null) return request.cost;
    const rate = this.of(request.model);
    if (!rate) return null;
    const above = rate.tier !== null && (request.context ?? 0) > rate.tier;
    const price = (base: number, tier: number | null) =>
      above ? (tier ?? base) : base;
    return (
      ((request.uncached ?? 0) * price(rate.input, rate.tierInput) +
        (request.cached ?? 0) * price(rate.cached, rate.tierCached) +
        (request.cacheWrite ?? 0) *
          price(rate.cacheWrite, rate.tierCacheWrite) +
        (request.output ?? 0) * price(rate.output, rate.tierOutput)) /
      1e6
    );
  }
}

export const pricesOf = (scope: Scope, assumptions: Assumptions): Prices =>
  new Prices(
    scope.store.all<Rate>('SELECT * FROM rate ORDER BY key'),
    assumptions
  );

/** Tasks whose pull request was merged within the window. */
function mergedPulls(scope: Scope): { merged: number; tasks: Set<string> } {
  const rows = scope.store.all<{ key: string; owner: string | null }>(
    "SELECT p.key AS key, l.owner AS owner FROM pull p LEFT JOIN pullLink l ON l.pull=p.key WHERE p.state='merged' AND p.merged>? AND p.merged<=? ORDER BY p.key, l.owner",
    scope.window.from,
    scope.window.to
  );
  return {
    merged: new Set(rows.map(({ key }) => key)).size,
    tasks: new Set(
      rows.flatMap(({ owner }) => (owner ? [scope.lineage.rootOf(owner)] : []))
    ),
  };
}

interface Limit {
  source: string;
  provider: string | null;
  fault: string;
  at: number;
  until: number | null;
}

const blockedBy = (rows: Limit[], to: number): Interval[] =>
  rows.flatMap(({ at, until }): Interval[] =>
    until !== null && until > at ? [[at, Math.min(until, to)]] : []
  );

/** One row for each provider: what its own history records, what T3 Code
 * records of it, and the time either says it was over a limit. */
function limitTable(rows: Limit[], scope: Scope): Table {
  const by = groupBy(rows, (row) =>
    row.source === 't3' ? (row.provider ?? 'other') : row.source
  );
  const providers = new Set([
    ...scope.requests.map(({ source }) => source as string),
    ...by.keys(),
  ]);
  return table({
    id: 'limits_provider',
    title: 'Rate limits by provider',
    window: scope.window.label,
    basis: 'derived',
    sources: sourcesOf(rows),
    columns: [
      'Provider',
      'Refusals in the client’s history',
      'Refused turns in T3 Code',
      'Usage windows seen full',
      'Hours over a limit, at most',
      'Share of these with a known end',
    ],
    rows: [...providers].sort().map((provider): Cell[] => {
      const found = by.get(provider) ?? [];
      const refused = found.filter(({ fault }) => fault === 'rate_limit');
      const blocked = blockedBy(found, scope.window.to);
      return [
        provider,
        refused.filter(({ source }) => source !== 't3').length,
        refused.filter(({ source }) => source === 't3').length,
        found.length - refused.length,
        blocked.length || !found.length ? total(union(blocked)) / HOUR : null,
        share(found.filter(({ until }) => until !== null).length, found.length),
      ];
    }),
    note: 'A refusal can be in a client’s history and in T3 Code. Hours run from a refusal, or from the first sight of a full window, to the reset that was named, overlaps counted once. Other accounts may have carried on. Blank where nothing named an end. Claude records refusals; Codex refusals and full windows; Grok and Antigravity are known through T3 Code.',
  });
}

function quotas(meter: Meter, scope: Scope): Table {
  const rows = scope.store.all<Limit>(
    "SELECT source, provider, fault, at, until FROM fault WHERE fault IN ('rate_limit','limit_reached') AND at>? AND at<=? ORDER BY key",
    scope.window.from,
    scope.window.to
  );
  const sources = sourcesOf(rows);
  const refused = rows.filter(({ fault }) => fault === 'rate_limit');
  meter.add({
    id: 'limits.count',
    label: 'Requests or turns refused by a rate limit or quota',
    unit: 'refusals',
    basis: 'measured',
    sources: sourcesOf(refused),
    value: refused.length,
  });
  meter.add({
    id: 'limits.blocked',
    label: 'Time an account was over its limit',
    unit: 'h',
    sources,
    coverage: share(
      rows.filter(({ until }) => until !== null).length,
      rows.length
    ),
    value: rows.length
      ? total(union(blockedBy(rows, scope.window.to))) / HOUR
      : null,
    note: 'Of every provider together, overlaps counted once. Other accounts may have carried on: an upper bound of the downtime.',
  });
  return limitTable(rows, scope);
}

/** What one unit draws in a month, in US dollars. */
export const electricityOf = (
  { watts }: Pick<Hardware, 'watts'>,
  {
    electricityUsdPerKwh,
    powerDutyCycle,
  }: Pick<Assumptions, 'electricityUsdPerKwh' | 'powerDutyCycle'>
): number | null =>
  electricityUsdPerKwh === null
    ? null
    : (watts / 1000) * 24 * 30.4 * powerDutyCycle * electricityUsdPerKwh;

function payback(
  meter: Meter,
  assumptions: Assumptions,
  monthly: number | null
): Table {
  const spend = subscriptionSpend(assumptions);
  meter.add({
    id: 'cost.subscriptions',
    label: 'Subscriptions actually paid in a month',
    unit: 'USD/month',
    basis: 'estimated',
    sources: ['assumptions'],
    value: spend,
    note: 'No history records it. Set subscriptions, or monthlySubscriptionUsd, in the assumptions.',
  });
  const rows = assumptions.hardware.flatMap((hardware) =>
    assumptions.servedShares.map((served) => {
      const electricity = electricityOf(hardware, assumptions);
      const months = (saved: number | null) => {
        if (
          hardware.priceUsd === null ||
          saved === null ||
          electricity === null
        )
          return null;
        const left = saved * served - electricity;
        return left > 0 ? hardware.priceUsd / left : null;
      };
      return [
        hardware.name,
        served,
        hardware.priceUsd,
        electricity,
        months(spend),
        months(monthly),
      ];
    })
  );
  return table({
    id: 'payback',
    title: 'Cost figures for one unit',
    window: meter.window,
    basis: 'estimated',
    sources: ['assumptions'],
    columns: [
      'Hardware',
      'Share of work served',
      'Price (USD)',
      'Electricity (USD/month)',
      'Months against subscriptions',
      'Months against list price',
    ],
    rows: assumptions.hardware.some(({ priceUsd }) => priceUsd !== null)
      ? rows
      : [],
    note: 'Needs priceUsd of the hardware, electricityUsdPerKwh and, for the first of the two, subscriptions or monthlySubscriptionUsd in the assumptions. Blank where a price is not in the assumptions, or where the difference is not above zero. Only the subscription column is a charge, and it ends only with the subscription. It says nothing about whether the local model does the work as well.',
  });
}

export function costs(
  scope: Scope,
  assumptions: Assumptions
): { metrics: Metric[]; tables: Table[] } {
  const meter = new Meter(scope.window.label);
  const prices = pricesOf(scope, assumptions);
  const { requests, lineage, span } = scope;
  const priced = requests.map((request) => ({
    request,
    usd: prices.cost(request),
  }));
  const all = sum(priced.map(({ usd }) => usd));
  const counted = priced.filter(({ usd }) => usd !== null);
  const coverage = share(
    sum(counted.map(({ request }) => tokensOf(request))),
    sum(requests.map(tokensOf))
  );
  const sources = [...sourcesOf(requests), 'list prices'];
  const estimate = { basis: 'estimated' as const, sources, coverage };
  const known = counted.length > 0;
  const monthly = known ? (all * 30 * DAY) / (span[1] - span[0]) : null;
  meter.add({
    ...estimate,
    id: 'cost.list',
    label: 'Cost of the window at API list prices',
    unit: 'USD',
    value: known ? all : null,
    note: 'What the tokens would cost through the APIs today, not what was paid.',
  });
  meter.add({
    ...estimate,
    id: 'cost.list.month',
    label: 'Cost at API list prices at this rate in 30 days',
    unit: 'USD/30 days',
    value: monthly,
  });
  const byTask = new Map<string, number>();
  for (const { request, usd } of counted) {
    const root = lineage.rootOf(request.session);
    byTask.set(root, (byTask.get(root) ?? 0) + usd!);
  }
  const completed = completedTasks(scope);
  meter.add({
    ...estimate,
    id: 'cost.task',
    label: 'Cost of a completed task at list prices',
    unit: 'USD',
    summary: summarizeOf([...byTask].filter(([root]) => completed.has(root))),
    note: 'Its requests within the window, sub-agents included.',
  });
  const { merged, tasks } = mergedPulls(scope);
  meter.add({
    id: 'pulls.merged',
    label: 'Pull requests of agents merged',
    unit: 'pull requests',
    basis: 'measured',
    sources: ['t3', 'claude', 'github'],
    value: merged,
  });
  meter.add({
    ...estimate,
    id: 'cost.pull',
    label: 'Cost of a merged pull request at list prices',
    unit: 'USD',
    value: merged
      ? sum([...byTask].map(([root, usd]) => (tasks.has(root) ? usd : 0))) /
        merged
      : null,
    note: 'All of the tasks that merged one, divided by the pull requests they merged.',
  });
  meter.add({
    ...estimate,
    id: 'cost.pull.all',
    label: 'All cost for each merged pull request at list prices',
    unit: 'USD',
    value: merged && known ? all / merged : null,
    note: 'Work that led to none is in it.',
  });
  const limits = quotas(meter, scope);
  const rows = [
    ...groupBy(priced, ({ request }) => `${request.source}\n${request.model}`),
  ]
    .map(([name, group]) => {
      const usd = group.filter((entry) => entry.usd !== null);
      const cost = usd.length ? sum(usd.map((entry) => entry.usd)) : null;
      return [
        ...name.split('\n'),
        sum(group.map(({ request }) => tokensOf(request))),
        cost,
        cost === null ? null : share(cost, all),
      ];
    })
    .sort(
      (a, b) =>
        Number(b[3] ?? -1) - Number(a[3] ?? -1) ||
        (String(a[1]) < String(b[1]) ? -1 : 1)
    );
  return {
    metrics: meter.metrics,
    tables: [
      table({
        id: 'cost_model',
        title: 'List-price cost by provider and model',
        window: scope.window.label,
        basis: 'estimated',
        sources,
        columns: ['Provider', 'Model', 'Tokens', 'Cost (USD)', 'Share of cost'],
        rows,
        note: 'A blank cost: no list price is known for the name.',
      }),
      limits,
      payback(meter, assumptions, monthly),
    ],
  };
}

function summarizeOf(entries: [string, number][]) {
  return summarize(entries.map(([, usd]) => usd));
}
