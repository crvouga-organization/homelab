import { accounting } from './accounting';
import { activity, type Activity } from './activity';
import type { Assumptions } from './assumptions';
import { capacity } from './capacity';
import { costs } from './costs';
import { coverage, failedRuns } from './coverage';
import { buckets, clip, overlap, type Interval } from './intervals';
import { asOf, Lineage, narrow, scopeOf, windowOf, type Scope } from './load';
import { machines } from './machines';
import { table, type Metric, type Table } from './metrics';
import { qualityTable } from './quality';
import { publishedTable, replayTables } from './replay';
import type { WorkloadStore } from './store';
import { tasks } from './tasks';
import { tooling } from './tooling';
import { demandRates, usage } from './usage';

/** One report: a pure function of the store, the instant it is as of and the
 * assumptions. Made again from the same three it is the same, byte for byte.
 */
export const REPORT_VERSION = 2;
export const WINDOWS = ['24h', '7d', '30d', '90d', 'lifetime'] as const;

export interface Section {
  id: string;
  title: string;
  metrics: Metric[];
  tables: Table[];
}

export interface WindowReport {
  window: string;
  from: string;
  to: string;
  /** Where the history begins within the window. */
  observedFrom: string;
  observedDays: number;
  /** The share of the window the history covers. */
  coverage: number;
}

export interface Report {
  schemaVersion: typeof REPORT_VERSION;
  asOf: string;
  window: WindowReport;
  sections: Section[];
  /** The same metrics over the other windows. */
  comparison: (WindowReport & { metrics: Metric[] })[];
  /** Machines whose last ingestion did not finish. */
  interrupted: string[];
  assumptions: Assumptions;
}

const HOUR = 3_600_000;

function described({ window }: Scope): WindowReport {
  const iso = (at: number) => new Date(at).toISOString();
  const observed = window.to - window.observedFrom;
  return {
    window: window.label,
    from: iso(window.from),
    to: iso(window.to),
    observedFrom: iso(window.observedFrom),
    observedDays: observed / (24 * HOUR),
    coverage:
      window.to > window.from ? observed / (window.to - window.from) : 0,
  };
}

function hourly(scope: Scope, work: Activity): Table {
  const { span } = scope;
  const mean = (intervals: Interval[]) =>
    buckets(overlap(clip(intervals, span)), span, HOUR);
  const agents = mean([...work.spans.values()].flat());
  const requests = mean(work.inference);
  const rates = demandRates(scope);
  const minutes = (values: Float64Array, hour: number) => {
    const part = values.subarray(hour * 60, hour * 60 + 60);
    return part.length ? part.reduce((a, b) => a + b, 0) / part.length : 0;
  };
  return table({
    id: 'series_hour',
    title: 'Work in each hour',
    window: scope.window.label,
    sources: [],
    columns: [
      'Hour from (UTC)',
      'Active agents',
      'Simultaneous requests',
      'Output (tokens/s)',
      'Uncached input (tokens/s)',
      'Prompt (tokens/s)',
    ],
    rows: [...agents].map((value, hour) => [
      new Date(span[0] + hour * HOUR).toISOString(),
      value,
      requests[hour] ?? 0,
      minutes(rates.output, hour),
      minutes(rates.fresh, hour),
      minutes(rates.prompt, hour),
    ]),
    series: true,
  });
}

/** Lets go of what a step left behind: a year of history makes gigabytes of
 * garbage, and the engine is in no hurry to collect it. */
function settled<T>(value: T): T {
  Bun.gc(true);
  return value;
}

/** Every section but capacity and coverage, which only the asked window has. */
function analyse(scope: Scope, work: Activity, assumptions: Assumptions) {
  return [
    {
      id: 'concurrency',
      title: 'Agents and concurrency',
      metrics: work.metrics,
      tables: [],
    },
    {
      id: 'usage',
      title: 'Tokens and contexts',
      ...settled(usage(scope, work)),
    },
    { id: 'tools', title: 'Tools', ...settled(tooling(scope, work)) },
    { id: 'tasks', title: 'Tasks', ...tasks(scope, work) },
    { id: 'machines', title: 'Homelab', ...settled(machines(scope, work)) },
    { id: 'costs', title: 'Costs and limits', ...costs(scope, assumptions) },
  ] satisfies Section[];
}

function compared(
  scopes: Scope[],
  assumptions: Assumptions
): Report['comparison'] {
  // While the history is short, two windows can cover the same of it.
  const seen = new Map<number, Metric[]>();
  return scopes.map((scope) => {
    const { observedFrom, label } = scope.window;
    const metrics =
      seen.get(observedFrom) ??
      analyse(scope, activity(scope), assumptions).flatMap(
        ({ metrics }) => metrics
      );
    seen.set(observedFrom, metrics);
    return {
      ...described(scope),
      metrics: metrics.map((metric) => ({ ...metric, window: label })),
    };
  });
}

export interface ReportOptions {
  window: string;
  /** Defaults to the newest completed ingestion. */
  until?: number;
  assumptions: Assumptions;
  /** Also measure the usual windows, to compare. */
  compare: boolean;
}

/** The asked window's scope and the work in it, for what needs no report. */
export function openScope(
  store: WorkloadStore,
  options: Pick<ReportOptions, 'window' | 'until'>
): { scope: Scope; work: Activity } {
  const to = options.until ?? asOf(store);
  const lineage = new Lineage(store);
  const scope = scopeOf(store, lineage, windowOf(store, options.window, to));
  return { scope, work: activity(scope) };
}

export const buildReport = (
  store: WorkloadStore,
  options: ReportOptions
): Report => analyseWindow(store, options).report;

/** The report, with the scope and work it was made from. */
export function analyseWindow(
  store: WorkloadStore,
  options: ReportOptions
): { report: Report; scope: Scope; work: Activity } {
  const to = options.until ?? asOf(store);
  const lineage = new Lineage(store);
  const { assumptions } = options;
  const labels = options.compare
    ? [...WINDOWS.filter((label) => label !== options.window)]
    : [];
  const widest = scopeOf(
    store,
    lineage,
    windowOf(store, options.compare ? 'lifetime' : options.window, to)
  );
  const scoped = (label: string): Scope =>
    narrow(widest, windowOf(store, label, to));
  const scope = scoped(options.window);
  const work = settled(activity(scope));
  const sections: Section[] = [
    ...analyse(scope, work, assumptions),
    {
      id: 'capacity',
      title: 'Capacity for local inference',
      metrics: [],
      tables: [
        ...capacity(scope, work, assumptions),
        ...settled(replayTables(scope, assumptions)),
        publishedTable(assumptions, scope.window.label),
        qualityTable(assumptions, scope.window.label),
      ],
    },
    {
      id: 'coverage',
      title: 'Coverage and missing telemetry',
      metrics: [],
      tables: [accounting(scope), ...coverage(scope)],
    },
  ];
  sections[0]!.tables.push(hourly(scope, work));
  const report: Report = {
    schemaVersion: REPORT_VERSION,
    asOf: new Date(to).toISOString(),
    window: described(scope),
    sections,
    comparison: compared(labels.map(scoped), assumptions),
    interrupted: failedRuns(scope),
    assumptions,
  };
  return { report, scope, work };
}

/** Replaces the names of machines and projects with numbers, so that a
 * report can leave the fleet it is about. */
export function anonymous(report: Report): Report {
  const names = new Map<string, string>();
  const collect = (label: string, found = new Set<string>()) => {
    for (const { tables } of report.sections)
      for (const { columns, rows } of tables)
        columns.forEach((column, index) => {
          if (column.label === label)
            for (const row of rows) found.add(String(row[index]));
        });
    [...found].sort().forEach((name, index) => {
      names.set(`${label}\n${name}`, `${label.toLowerCase()}-${index + 1}`);
    });
  };
  // A machine without any sample has metrics, but no row in a table.
  const measured = [
    ...report.sections.flatMap(({ metrics }) => metrics),
    ...report.comparison.flatMap(({ metrics }) => metrics),
  ].flatMap(({ id }) => /^machine\.(.+)\.[^.]+$/.exec(id)?.[1] ?? []);
  const interrupted = report.interrupted.map((entry) => entry.split(': ')[0]!);
  collect('Machine', new Set([...measured, ...interrupted]));
  collect('Project');
  const machinesByLength = [...names]
    .filter(([key]) => key.startsWith('Machine\n'))
    .map(([key, value]) => [key.slice(8), value] as const)
    .sort(([a], [b]) => b.length - a.length);
  const machine = (text: string) => {
    const found = machinesByLength.find(([name]) => text.includes(name));
    return found ? text.replace(found[0], found[1]) : text;
  };
  const metric = (entry: Metric): Metric =>
    entry.id.startsWith('machine.')
      ? { ...entry, id: machine(entry.id), label: machine(entry.label) }
      : entry;
  return {
    ...report,
    sections: report.sections.map((section) => ({
      ...section,
      metrics: section.metrics.map(metric),
      tables: section.tables.map((entry) => ({
        ...entry,
        rows: entry.rows.map((row) =>
          row.map(
            (cell, index) =>
              names.get(`${entry.columns[index]!.label}\n${cell}`) ?? cell
          )
        ),
      })),
    })),
    comparison: report.comparison.map((entry) => ({
      ...entry,
      metrics: entry.metrics.map(metric),
    })),
    interrupted: report.interrupted.map(machine),
  };
}
