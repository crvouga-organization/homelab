import type { Activity } from './activity';
import { overlap, pieces, rates, sustained } from './intervals';
import type { Interval } from './intervals';
import { inferring, type Request, type Scope } from './load';
import {
  groupBy,
  Meter,
  share,
  sourcesOf,
  sum,
  table,
  type Cell,
  type Metric,
  type Table,
} from './metrics';
import { summarize, summarizeHeld, type Summary } from './statistics';

/** Tokens and contexts. The prompt of one request is its context; what a
 * session or a day adds up to is a volume. The two are never mixed. */
const MINUTE = 60_000;
const DAY = 86_400_000;

const KINDS = [
  ['uncached', 'Uncached input', 'uncached'],
  ['cached', 'Cached input', 'cached'],
  ['output', 'Output', 'output'],
  ['reasoning', 'Reasoning output', 'reasoning'],
] as const;

/** What a request had to have read afresh, writing to a cache included. */
export const fresh = (request: Request): number | null =>
  request.uncached === null
    ? null
    : request.uncached + (request.cacheWrite ?? 0);
const amount = (request: Request, kind: (typeof KINDS)[number][2]) =>
  kind === 'uncached' ? fresh(request) : request[kind];

const present = (values: (number | null)[]): number[] =>
  values.filter((value): value is number => value !== null);

function perRequest(meter: Meter, calls: Request[]): void {
  const sources = sourcesOf(calls);
  const contexts = present(calls.map(({ context }) => context));
  meter.add({
    id: 'context.request',
    label: 'Context of a request',
    unit: 'tokens',
    basis: 'measured',
    sources,
    coverage: share(contexts.length, calls.length),
    summary: summarize(contexts),
  });
  for (const [id, label, kind] of KINDS) {
    const values = present(calls.map((call) => amount(call, kind)));
    meter.add({
      id: `tokens.${id}.request`,
      label: `${label} of a request`,
      unit: 'tokens',
      basis: 'measured',
      sources: sourcesOf(calls.filter((call) => amount(call, kind) !== null)),
      coverage: share(values.length, calls.length),
      summary: summarize(values),
      ...(id === 'reasoning'
        ? { note: 'Part of the output, not added to it.' }
        : {}),
    });
  }
}

/** Contexts at their largest: what one agent can come to hold. */
function perOwner(meter: Meter, scope: Scope, owner: 'session' | 'task'): void {
  const groups = groupBy(scope.requests, ({ session }) =>
    owner === 'session' ? session : scope.lineage.rootOf(session)
  );
  const sources = sourcesOf(scope.requests);
  for (const [id, label, kind] of KINDS)
    meter.add({
      id: `tokens.${id}.${owner}`,
      label: `${label} of a ${owner}`,
      unit: 'tokens',
      sources,
      summary: summarize(
        [...groups.values()].map((group) =>
          sum(group.map((request) => amount(request, kind)))
        )
      ),
      note: 'Cumulative over its requests within the window. Not a context.',
    });
  meter.add({
    id: `requests.${owner}`,
    label: `Requests of a ${owner}`,
    unit: 'requests',
    sources,
    summary: summarize(
      [...groups.values()].map((group) => sum(group.map(({ calls }) => calls)))
    ),
  });
  if (owner === 'session')
    meter.add({
      id: 'context.session_peak',
      label: 'Largest context of a session',
      unit: 'tokens',
      sources,
      summary: summarize(
        [...groups.values()].flatMap((group) => {
          const peak = group.reduce(
            (most, { context }) => Math.max(most, context ?? 0),
            0
          );
          return peak ? [peak] : [];
        })
      ),
    });
}

/** What every active agent's cache would hold: its latest context, from the
 * request that built it until the next one or until the agent rests. */
export function residentContexts(
  scope: Scope,
  spans: Activity['spans']
): { interval: Interval; tokens: number }[] {
  const held: { interval: Interval; tokens: number }[] = [];
  for (const [session, requests] of groupBy(
    scope.requests.filter(({ context }) => context !== null),
    ({ session }) => session
  )) {
    const active = spans.get(session) ?? [];
    const at = requests
      .map((request) => ({
        from: inferring(request)?.[0] ?? request.end,
        tokens: request.context!,
      }))
      .sort((a, b) => a.from - b.from);
    let spell = 0;
    at.forEach(({ from, tokens }, index) => {
      while (spell < active.length && active[spell]![1] < from) spell++;
      const rest = active[spell]?.[1] ?? from;
      const to = Math.min(at[index + 1]?.from ?? Infinity, rest);
      if (to > from) held.push({ interval: [from, to], tokens });
    });
  }
  return held;
}

function weighted(
  items: readonly { interval: Interval; tokens: number }[],
  span: Interval
): Summary | null {
  const steps = overlap(
    items.map(({ interval }) => interval),
    (index) => items[index]!.tokens
  );
  const { value, ms } = pieces(steps, span);
  // While there is any.
  return summarizeHeld(
    value,
    ms.map((length, index) => (value[index]! > 0 ? length : 0))
  );
}

function simultaneous(meter: Meter, scope: Scope, activity: Activity): void {
  const inFlight = scope.requests.flatMap((request) => {
    const interval = inferring(request);
    return interval && request.context !== null
      ? [{ interval, tokens: request.context }]
      : [];
  });
  const sources = sourcesOf(scope.requests);
  meter.add({
    id: 'context.in_flight',
    label: 'Context of all simultaneous requests together',
    unit: 'tokens',
    sources,
    coverage: share(
      inFlight.length,
      scope.requests.filter(({ turnTotal }) => !turnTotal).length
    ),
    summary: weighted(inFlight, scope.span),
    note: 'Time-weighted while there is any. The least a KV cache must hold.',
  });
  meter.add({
    id: 'context.resident',
    label: 'Latest context of all active agents together',
    unit: 'tokens',
    sources,
    coverage: 1,
    summary: weighted(residentContexts(scope, activity.spans), scope.span),
    note: 'Time-weighted while there is any. What a KV cache must hold for no active agent to be read again.',
  });
}

function reuse(meter: Meter, calls: Request[]): void {
  const known = calls.filter(
    ({ context, cached }) => context !== null && cached !== null && context > 0
  );
  const sources = sourcesOf(known);
  const coverage = share(known.length, calls.length);
  meter.add({
    id: 'prefix.reuse',
    label: 'Prompt tokens answered from a prefix cache',
    unit: 'ratio',
    sources,
    coverage,
    value: share(
      sum(known.map(({ cached }) => cached)),
      sum(known.map(({ context }) => context))
    ),
    note: 'Of all prompt tokens, as the providers cached them.',
  });
  meter.add({
    id: 'prefix.reuse.request',
    label: 'Prefix reuse of a request',
    unit: 'ratio',
    sources,
    coverage,
    summary: summarize(
      known.map(({ context, cached }) => Math.min(1, cached! / context!))
    ),
  });
}

function speeds(meter: Meter, scope: Scope): void {
  const calls = scope.requests.filter(({ turnTotal }) => !turnTotal);
  const streamed = calls.filter(
    (call) => call.first !== null && call.start !== null && call.output
  );
  const generation = streamed.flatMap((call) =>
    call.end - call.first! >= 500
      ? [(call.output! * 1000) / (call.end - call.first!)]
      : []
  );
  meter.add({
    id: 'speed.generation',
    label: 'Generation speed of a request after its first item',
    unit: 'tokens/s',
    sources: sourcesOf(streamed),
    coverage: share(generation.length, calls.length),
    summary: summarize(generation),
    note: 'Codex only: from the first completed item, so high for short replies.',
  });
  const whole = calls.filter(
    (call) => call.observed && call.output && call.end - call.start! >= 500
  );
  meter.add({
    id: 'speed.request',
    label: 'Output over the whole time of a request',
    unit: 'tokens/s',
    sources: sourcesOf(whole),
    coverage: share(whole.length, calls.length),
    summary: summarize(
      whole.map((call) => (call.output! * 1000) / (call.end - call.start!))
    ),
    note: 'Observed starts only. Includes prompt processing, queueing and network: a lower bound of the generation speed.',
  });
  const first = calls.filter(
    (call) => call.source === 'grok' && call.first !== null
  );
  meter.add({
    id: 'latency.first_token',
    label: 'Time to the first token',
    unit: 's',
    basis: 'measured',
    sources: sourcesOf(first),
    coverage: share(first.length, calls.length),
    summary: summarize(first.map((call) => (call.first! - call.start!) / 1000)),
    note: 'Only Grok records it.',
  });
  const turns = scope.store.all<{ firstTokenMs: number }>(
    "SELECT firstTokenMs FROM turn WHERE source='codex' AND firstTokenMs IS NOT NULL AND ended>? AND ended<=? ORDER BY key",
    scope.window.from,
    scope.window.to
  );
  meter.add({
    id: 'latency.turn_first_token',
    label: 'Time to the first token of a turn',
    unit: 's',
    basis: 'measured',
    sources: turns.length ? ['codex'] : [],
    summary: summarize(turns.map(({ firstTokenMs }) => firstTokenMs / 1000)),
    note: 'Codex records it for each turn, not for each request.',
  });
  meter.add({
    id: 'speed.prompt',
    label: 'Prompt processing speed of a request',
    unit: 'tokens/s',
    sources: [],
    note: 'No source records both uncached tokens and the first token of one request.',
  });
}

/** Tokens a second, minute by minute, as inference spread them. */
export function demandRates(scope: Scope) {
  const timed = scope.requests.flatMap((request) => {
    const interval = inferring(request);
    return interval ? [{ request, interval }] : [];
  });
  const of = (amount: (request: Request) => number | null) =>
    rates(
      timed.map(({ request, interval }) => ({
        interval,
        amount: amount(request) ?? 0,
      })),
      scope.span,
      MINUTE
    );
  return {
    output: of(({ output }) => output),
    fresh: of(fresh),
    prompt: of(({ context }) => context),
  };
}

function aggregate(meter: Meter, scope: Scope): void {
  const demand = demandRates(scope);
  const sources = sourcesOf(scope.requests);
  const all = sum(scope.requests.map(({ output }) => output));
  const coverage = share(
    sum(
      scope.requests.map((request) => (inferring(request) ? request.output : 0))
    ),
    all
  );
  for (const [id, label, values] of [
    ['output', 'Aggregate output', demand.output],
    ['uncached', 'Aggregate uncached input', demand.fresh],
    ['prompt', 'Aggregate prompt, cached included', demand.prompt],
  ] as const) {
    const busy = values.filter((value) => value > 0);
    meter.add({
      id: `throughput.${id}`,
      label: `${label} in a minute with any`,
      unit: 'tokens/s',
      sources,
      coverage,
      summary: summarize([...busy]),
    });
    for (const minutes of [5, 60])
      meter.add({
        id: `throughput.${id}.sustained${minutes}m`,
        label: `${label}, highest ${minutes}-minute mean`,
        unit: 'tokens/s',
        sources,
        coverage,
        value: busy.length ? sustained(values, minutes) : null,
      });
  }
}

export const dayOf = (at: number): string =>
  new Date(at).toISOString().slice(0, 10);

/** Whole UTC days the window covers entirely, days without work included. */
function volumes(meter: Meter, scope: Scope): Table[] {
  const days = groupBy(scope.requests, ({ end }) => dayOf(end));
  const [from, to] = scope.span;
  const names: string[] = [];
  for (let at = Math.ceil(from / DAY) * DAY; at + DAY <= to; at += DAY)
    names.push(dayOf(at));
  const sources = sourcesOf(scope.requests);
  for (const [id, label, kind] of KINDS) {
    const daily = names.map((day) =>
      sum((days.get(day) ?? []).map((request) => amount(request, kind)))
    );
    const all = sum(scope.requests.map((request) => amount(request, kind)));
    meter.add({
      id: `volume.${id}`,
      label: `${label} in the window`,
      unit: 'tokens',
      basis: 'measured',
      sources,
      value: scope.requests.length ? all : null,
    });
    meter.add({
      id: `volume.${id}.day`,
      label: `${label} in a day`,
      unit: 'tokens/day',
      basis: 'measured',
      sources,
      summary: summarize(daily),
      note: 'Whole UTC days, the quiet ones included.',
    });
    meter.add({
      id: `volume.${id}.month`,
      label: `${label} at this rate in 30 days`,
      unit: 'tokens/30 days',
      sources,
      value: scope.requests.length ? (all * 30 * DAY) / (to - from) : null,
    });
  }
  const months = groupBy(scope.requests, ({ end }) => dayOf(end).slice(0, 7));
  const row = (name: string, group: Request[]): Cell[] => [
    name,
    sum(group.map(({ calls }) => calls)),
    ...KINDS.map(([, , kind]) =>
      sum(group.map((request) => amount(request, kind)))
    ),
  ];
  const columns = ['Requests', ...KINDS.map(([, label]) => `${label} tokens`)];
  const make = (id: string, title: string, groups: Map<string, Request[]>) =>
    table({
      id,
      title,
      window: scope.window.label,
      basis: 'measured',
      sources,
      columns: [
        id.split('_')[1]!.replace(/^./, (c) => c.toUpperCase()),
        ...columns,
      ],
      rows: [...groups]
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([name, group]) => row(name, group)),
      series: id === 'volume_day',
    });
  return [
    make('volume_month', 'Tokens by calendar month (UTC)', months),
    make('volume_day', 'Tokens by day (UTC)', days),
  ];
}

function compactions(meter: Meter, scope: Scope): void {
  const rows = scope.store.all<{
    session: string;
    source: string;
    before: number | null;
    after: number | null;
    duration: number | null;
  }>(
    'SELECT session, source, before, after, duration FROM compaction WHERE at>? AND at<=? ORDER BY key',
    scope.window.from,
    scope.window.to
  );
  const sources = sourcesOf(rows);
  const sessions = new Set(scope.requests.map(({ session }) => session)).size;
  const calls = sum(scope.requests.map(({ calls }) => calls));
  meter.add({
    id: 'compaction.count',
    label: 'Context compactions',
    unit: 'compactions',
    basis: 'measured',
    sources,
    value: rows.length,
    note: 'Antigravity does not record them.',
  });
  meter.add({
    id: 'compaction.per_1000_requests',
    label: 'Compactions for each 1,000 requests',
    unit: 'compactions',
    sources,
    value: calls ? (rows.length * 1000) / calls : null,
  });
  meter.add({
    id: 'compaction.sessions',
    label: 'Share of sessions that compacted',
    unit: 'ratio',
    sources,
    value: share(new Set(rows.map(({ session }) => session)).size, sessions),
  });
  for (const [id, label, unit, scale] of [
    ['before', 'Context before a compaction', 'tokens', 1],
    ['after', 'Context after a compaction', 'tokens', 1],
    ['duration', 'Time of a compaction', 's', 1000],
  ] as const) {
    const values = present(rows.map((row) => row[id]));
    meter.add({
      id: `compaction.${id}`,
      label,
      unit,
      basis: 'measured',
      sources: sourcesOf(rows.filter((row) => row[id] !== null)),
      coverage: share(values.length, rows.length),
      summary: summarize(values.map((value) => value / scale)),
    });
  }
}

/** The mix by model, provider and project. */
function breakdown(scope: Scope, by: 'model' | 'provider' | 'project'): Table {
  const groups = groupBy(scope.requests, (request) => {
    if (by === 'model') return request.model;
    if (by === 'provider') return request.source;
    return scope.lineage.of(request.session).project;
  });
  const rows = [...groups].map(([name, group]): Cell[] => {
    const contexts = summarize(present(group.map(({ context }) => context)));
    const prompt = sum(
      group.map((request) => (fresh(request) ?? 0) + (request.cached ?? 0))
    );
    return [
      name,
      new Set(group.map(({ session }) => session)).size,
      sum(group.map(({ calls }) => calls)),
      ...KINDS.map(([, , kind]) =>
        kind === 'reasoning' &&
        group.every(({ reasoning }) => reasoning === null)
          ? null
          : sum(group.map((request) => amount(request, kind)))
      ),
      share(sum(group.map(({ cached }) => cached)), prompt),
      contexts?.median ?? null,
      contexts?.p95 ?? null,
      contexts?.max ?? null,
    ];
  });
  return table({
    id: `usage_${by}`,
    title: `Tokens and contexts by ${by}`,
    window: scope.window.label,
    basis: 'measured',
    sources: sourcesOf(scope.requests),
    columns: [
      by.replace(/^./, (c) => c.toUpperCase()),
      'Sessions',
      'Requests',
      ...KINDS.map(([, label]) => `${label} tokens`),
      'Prefix reuse',
      'Context median',
      'Context p95',
      'Context max',
    ],
    note: 'Grok counts tokens for whole turns and contexts for single requests, under two names of the same model.',
    rows: rows.sort(
      (a, b) =>
        Number(b[2]) - Number(a[2]) || (String(a[0]) < String(b[0]) ? -1 : 1)
    ),
  });
}

const EDGES = [4, 8, 16, 32, 64, 128, 200, 256, 512, 1024].map((k) => k * 1024);

function contextTable(scope: Scope, calls: Request[]): Table {
  const contexts = present(calls.map(({ context }) => context));
  return table({
    id: 'context_distribution',
    title: 'Requests by context length',
    window: scope.window.label,
    basis: 'measured',
    sources: sourcesOf(calls),
    columns: ['Context up to (tokens)', 'Requests', 'Cumulative share'],
    rows: EDGES.map((edge, index) => [
      edge,
      contexts.filter(
        (value) => value <= edge && value > (EDGES[index - 1] ?? -1)
      ).length,
      share(contexts.filter((value) => value <= edge).length, contexts.length),
    ]),
  });
}

export function usage(
  scope: Scope,
  activity: Activity
): { metrics: Metric[]; tables: Table[] } {
  const meter = new Meter(scope.window.label);
  const calls = scope.requests.filter(({ turnTotal }) => !turnTotal);
  perRequest(meter, calls);
  perOwner(meter, scope, 'session');
  perOwner(meter, scope, 'task');
  simultaneous(meter, scope, activity);
  reuse(meter, calls);
  compactions(meter, scope);
  speeds(meter, scope);
  aggregate(meter, scope);
  const tables = volumes(meter, scope);
  return {
    metrics: meter.metrics,
    tables: [
      contextTable(scope, calls),
      breakdown(scope, 'model'),
      breakdown(scope, 'provider'),
      breakdown(scope, 'project'),
      ...tables,
    ],
  };
}
