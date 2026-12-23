import type { Activity } from './activity';
import {
  clip,
  durations,
  overlap,
  total,
  union,
  type Interval,
} from './intervals';
import { acting, inferring, type Scope, type Tool } from './load';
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
import { CATEGORIES } from './schema';
import { summarize, summarizeTime } from './statistics';

/** What agents do between requests. */
const HOUR = 3_600_000;
/** A failed call followed by the same tool within this long is a retry. */
const RETRY_MS = 300_000;

const seconds = (tool: Tool): number[] =>
  tool.end === null ? [] : [(tool.end - tool.start) / 1000];

function outcomes(tools: Tool[]): { rate: number | null; known: number } {
  const known = tools.filter(({ failed }) => failed !== null);
  return {
    rate: share(known.filter(({ failed }) => failed).length, known.length),
    known: known.length,
  };
}

function toolRow(name: string, tools: Tool[], all: number): Cell[] {
  const latency = summarize(tools.flatMap(seconds));
  return [
    name,
    tools.length,
    share(tools.length, all),
    outcomes(tools).rate,
    latency?.median ?? null,
    latency?.p95 ?? null,
    latency?.max ?? null,
    sum(tools.flatMap(seconds)) / 3600,
  ];
}

const COLUMNS = [
  'Calls',
  'Share of calls',
  'Failure rate',
  'Median (s)',
  'p95 (s)',
  'Max (s)',
  'Total (h)',
];

/** How the calls of a session overlap: in how many the next began before the
 * last one ended. */
function parallelism(meter: Meter, tools: Tool[], sources: string[]): void {
  let overlapping = 0;
  let counted = 0;
  let retried = 0;
  let failures = 0;
  const batches: number[] = [];
  for (const calls of groupBy(tools, ({ session }) => session).values()) {
    let end = -Infinity;
    let batch = 0;
    calls.forEach((tool, index) => {
      const until = acting(tool)[1];
      counted++;
      if (tool.start < end) {
        overlapping++;
        batch++;
      } else {
        if (batch) batches.push(batch);
        batch = 1;
      }
      end = Math.max(end, until);
      if (!tool.failed) return;
      failures++;
      const next = calls
        .slice(index + 1, index + 6)
        .find(
          ({ name, category }) =>
            name === tool.name && category === tool.category
        );
      if (next && next.start - tool.start <= RETRY_MS) retried++;
    });
    if (batch) batches.push(batch);
  }
  meter.add({
    id: 'tools.parallel_share',
    label: 'Calls that began while another of the session ran',
    unit: 'ratio',
    sources,
    value: share(overlapping, counted),
  });
  meter.add({
    id: 'tools.batch',
    label: 'Calls that ran together',
    unit: 'calls',
    sources,
    summary: summarize(batches),
    note: '1 is a sequential call. A long call counts together with every one that ran beside it.',
  });
  meter.add({
    id: 'tools.retry_rate',
    label: 'Failed calls repeated with the same tool within 5 minutes',
    unit: 'ratio',
    sources,
    value: share(retried, failures),
    note: 'Whether the arguments were the same is not kept.',
  });
}

function againstInference(
  meter: Meter,
  scope: Scope,
  activity: Activity,
  sources: string[]
): void {
  const tools = groupBy(scope.tools, ({ session }) => session);
  const requests = groupBy(scope.requests, ({ session }) => session);
  let [tool, inference, either] = [0, 0, 0];
  const shares: number[] = [];
  for (const session of activity.spans.keys()) {
    const working = union((tools.get(session) ?? []).map(acting));
    const thinking = union(
      (requests.get(session) ?? []).flatMap((request) => {
        const interval = inferring(request);
        return interval ? [interval] : [];
      })
    );
    if (!thinking.length) continue;
    const both = total(union([...working, ...thinking]));
    tool += total(working);
    inference += total(thinking);
    either += both;
    if (both) shares.push(total(working) / both);
  }
  for (const [id, label, value] of [
    ['tools.time', 'Agent time in tools', tool],
    ['inference.time', 'Agent time in inference', inference],
    ['busy.time', 'Agent time in either', either],
  ] as const)
    meter.add({
      id,
      label,
      unit: 'h',
      sources,
      value: shares.length ? value / HOUR : null,
    });
  meter.add({
    id: 'tools.time_share',
    label: 'Share of a session’s working time spent in tools',
    unit: 'ratio',
    sources,
    summary: summarize(shares),
    note: 'A tool that runs while the model writes counts for both, so this and inference can add up to more than 1.',
  });
}

const RUNNING: readonly (readonly [string, string, string[]])[] = [
  ['tools.running', 'Tool calls running at once', [...CATEGORIES]],
  ['builds.running', 'Builds and tests running at once', ['build', 'test']],
];

export const intervalsOf = (tools: readonly Tool[], categories: string[]) =>
  tools
    .filter(({ category }) => categories.includes(category))
    .map(acting)
    .filter(([start, end]) => end > start);

function running(meter: Meter, scope: Scope, sources: string[]): void {
  for (const [id, label, categories] of RUNNING) {
    const intervals: Interval[] = clip(
      intervalsOf(scope.tools, categories),
      scope.span
    );
    const held = durations(overlap(intervals), scope.span);
    meter.add({
      id,
      label,
      unit: 'calls',
      sources,
      summary: intervals.length ? summarizeTime(held) : null,
    });
    meter.add({
      id: `${id}.busy`,
      label: `${label}, while any`,
      unit: 'calls',
      sources,
      summary: summarizeTime(held.filter(({ value }) => value > 0)),
    });
  }
}

export function tooling(
  scope: Scope,
  activity: Activity
): { metrics: Metric[]; tables: Table[] } {
  const meter = new Meter(scope.window.label);
  const { tools, requests, lineage } = scope;
  const sources = sourcesOf(tools);
  const calls = sum(requests.map(({ calls }) => calls));
  meter.add({
    id: 'tools.count',
    label: 'Tool calls',
    unit: 'calls',
    basis: 'measured',
    sources,
    value: tools.length,
  });
  meter.add({
    id: 'tools.per_request',
    label: 'Tool calls for each request',
    unit: 'calls',
    sources,
    value: calls ? tools.length / calls : null,
  });
  meter.add({
    id: 'tools.per_task',
    label: 'Tool calls of a task',
    unit: 'calls',
    sources,
    summary: summarize(
      [
        ...groupBy(tools, ({ session }) => lineage.rootOf(session)).values(),
      ].map((group) => group.length)
    ),
  });
  const ended = tools.flatMap(seconds);
  meter.add({
    id: 'tools.latency',
    label: 'Time of a tool call',
    unit: 's',
    sources,
    coverage: share(ended.length, tools.length),
    summary: summarize(ended),
  });
  const { rate, known } = outcomes(tools);
  meter.add({
    id: 'tools.failure_rate',
    label: 'Tool calls that failed',
    unit: 'ratio',
    basis: 'measured',
    sources,
    coverage: share(known, tools.length),
    value: rate,
    note: 'A command that exits nonzero is a failure, also when that was its answer.',
  });
  parallelism(meter, tools, sources);
  againstInference(meter, scope, activity, sources);
  running(meter, scope, sources);
  const byCategory = groupBy(tools, ({ category }) => category);
  const byName = [...groupBy(tools, ({ source, name }) => `${source} ${name}`)]
    .sort(([a, x], [b, y]) => y.length - x.length || (a < b ? -1 : 1))
    .slice(0, 60);
  const common = { window: scope.window.label, sources };
  return {
    metrics: meter.metrics,
    tables: [
      table({
        ...common,
        id: 'tools_category',
        title: 'Tool calls by kind of work',
        columns: ['Kind', ...COLUMNS],
        rows: CATEGORIES.filter((name) => byCategory.has(name)).map((name) =>
          toolRow(name, byCategory.get(name)!, tools.length)
        ),
        note: 'A shell command counts under the first program that says what it is for.',
      }),
      table({
        ...common,
        id: 'tools_name',
        title: 'Tool calls by tool',
        columns: ['Tool', ...COLUMNS],
        rows: byName.map(([name, group]) => toolRow(name, group, tools.length)),
        series: true,
      }),
    ],
  };
}
