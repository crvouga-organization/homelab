import type { Activity } from './activity';
import { buckets, clip, durations, overlap, type Interval } from './intervals';
import { inferring, type Scope } from './load';
import {
  groupBy,
  Meter,
  share,
  table,
  type Cell,
  type Metric,
  type Table,
} from './metrics';
import { SAMPLE_FIELDS, type FactOf, type SampleField } from './schema';
import { correlation, summarizeTime } from './statistics';
import { pressureTable } from './pressure';
import { intervalsOf } from './tooling';

/** How the machines bore it. */
export type Sample = FactOf<'sample'>;
const MINUTE = 60_000;

const FIELDS: Record<SampleField, [label: string, unit: string]> = {
  cpu: ['CPU', '%'],
  memory: ['Memory', '%'],
  swap: ['Swap used', 'GiB'],
  disk: ['Disk used', '%'],
  read: ['Disk read', 'B/s'],
  write: ['Disk write', 'B/s'],
  sent: ['Network sent', 'B/s'],
  received: ['Network received', 'B/s'],
  temperature: ['Hottest sensor', '°C'],
  load: ['Load average', 'processes'],
  cpuPressure: ['CPU pressure', '% of time some task waited'],
  memoryPressure: ['Memory pressure', '% of time some task waited'],
  ioPressure: ['I/O pressure', '% of time some task waited'],
  gpu: ['GPU', '%'],
  gpuMemory: ['GPU memory', '%'],
  gpuPower: ['GPU power', 'W'],
};

/** The finest samples of each stretch of time: a coarser one is used only
 * for the time before the finer ones begin, never beside them. */
export function finest(samples: readonly Sample[]): Sample[] {
  const kept: Sample[] = [];
  let begins = Infinity;
  const bySpan = groupBy(samples, ({ source, span }) =>
    source === 'sysstat' ? 'sysstat' : String(span)
  );
  const order = [...bySpan].sort(([a], [b]) => Number(a) - Number(b));
  for (const [, group] of order) {
    const usable = group.filter(({ at }) => at <= begins);
    kept.push(...usable);
    for (const { at, span } of usable)
      begins = Math.min(begins, at - span * 1000);
  }
  return kept.sort((a, b) => a.at - b.at || (a.key < b.key ? -1 : 1));
}

/** Means over any stretch of time, from sums of whole minutes. */
export class Load {
  private readonly sums: Float64Array;
  constructor(
    intervals: Interval[],
    private readonly span: Interval
  ) {
    const means = buckets(overlap(clip(intervals, span)), span, MINUTE);
    this.sums = new Float64Array(means.length + 1);
    means.forEach((mean, index) => {
      this.sums[index + 1] = this.sums[index]! + mean;
    });
  }
  mean(sample: Sample): number {
    const index = (at: number) =>
      Math.min(
        this.sums.length - 1,
        Math.max(0, Math.round((at - this.span[0]) / MINUTE))
      );
    const to = index(sample.at);
    const from = Math.min(to - 1, index(sample.at - sample.span * 1000));
    return from < 0 ? 0 : (this.sums[to]! - this.sums[from]!) / (to - from);
  }
}

const held = (samples: Sample[], field: SampleField) =>
  samples.flatMap((sample) =>
    sample[field] === null
      ? []
      : [{ value: sample[field], ms: sample.span * 1000 }]
  );

export const LEVELS = [0, 1, 3, 6, 10, 15, 25] as const;

function byLevel(machine: string, samples: Sample[], agents: Load): Cell[][] {
  const groups = groupBy(samples, (sample) => {
    const mean = agents.mean(sample);
    return String(LEVELS.filter((level) => mean >= level).length - 1);
  });
  return LEVELS.flatMap((level, index) => {
    const group = groups.get(String(index));
    if (!group) return [];
    const mean = (field: SampleField) =>
      summarizeTime(held(group, field))?.mean ?? null;
    return [
      [
        machine,
        level,
        group.reduce((sum, { span }) => sum + span, 0) / 3600,
        mean('cpu'),
        mean('memory'),
        mean('load'),
        mean('cpuPressure'),
        mean('memoryPressure'),
        mean('ioPressure'),
      ],
    ];
  });
}

export interface Machine {
  name: string;
  samples: Sample[];
  loads: Record<'agents' | 'requests' | 'builds', Load>;
}

function machinesOf(scope: Scope, activity: Activity): Machine[] {
  const samples = groupBy(
    scope.store.all<Sample>(
      'SELECT * FROM sample WHERE at>? AND at<=? ORDER BY at, key',
      scope.window.from,
      scope.window.to
    ),
    ({ machine }) => machine
  );
  const agents = new Map<string, Interval[]>();
  for (const [session, spans] of activity.spans) {
    const { machine } = scope.lineage.of(session);
    agents.set(machine, (agents.get(machine) ?? []).concat(spans));
  }
  const requests = groupBy(scope.requests, ({ machine }) => machine);
  const tools = groupBy(scope.tools, ({ machine }) => machine);
  const names = new Set([...samples.keys(), ...requests.keys()]);
  return [...names].sort().map((name) => {
    const load = (intervals: Interval[]) => new Load(intervals, scope.span);
    const own = samples.get(name) ?? [];
    return {
      name,
      samples: [...groupBy(own, ({ source }) => source).values()].flatMap(
        finest
      ),
      loads: {
        agents: load(agents.get(name) ?? []),
        requests: load(
          (requests.get(name) ?? []).flatMap((request) => {
            const interval = inferring(request);
            return interval ? [interval] : [];
          })
        ),
        builds: load(intervalsOf(tools.get(name) ?? [], ['build', 'test'])),
      },
    };
  });
}

function resources(machines: Machine[], scope: Scope): Cell[][] {
  const length = scope.window.to - scope.window.from;
  return machines.flatMap(({ name, samples }) =>
    SAMPLE_FIELDS.flatMap((field): Cell[][] => {
      const values = held(samples, field);
      const summary = summarizeTime(values);
      if (!summary) return [];
      const [label, unit] = FIELDS[field];
      const figures = ['mean', 'median', 'p95', 'p99', 'max'] as const;
      return [
        [
          name,
          label,
          unit,
          ...figures.map((figure) => summary[figure]),
          values.length,
          Math.min(1, summary.count / length),
        ],
      ];
    })
  );
}

const RELATED: SampleField[] = [
  'cpu',
  'memory',
  'load',
  'temperature',
  'cpuPressure',
  'memoryPressure',
  'ioPressure',
];

function related(machines: Machine[]): Cell[][] {
  return machines.flatMap(({ name, samples, loads }) =>
    RELATED.flatMap((field): Cell[][] => {
      const known = samples.filter((sample) => sample[field] !== null);
      if (known.length < 30) return [];
      const against = (load: Load) =>
        correlation(
          known.map((sample) => [load.mean(sample), sample[field]!] as const)
        );
      return [
        [
          name,
          FIELDS[field][0],
          against(loads.agents),
          against(loads.requests),
          against(loads.builds),
          known.length,
        ],
      ];
    })
  );
}

/** How often more builds than one share a machine. */
function builds(meter: Meter, scope: Scope): Table {
  const rows = [...groupBy(scope.tools, ({ machine }) => machine)]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([machine, tools]): Cell[] => {
      const intervals = clip(intervalsOf(tools, ['build', 'test']), scope.span);
      const steps = durations(overlap(intervals), scope.span);
      const any = steps.filter(({ value }) => value > 0);
      const ms = (entries: typeof steps) =>
        entries.reduce((sum, entry) => sum + entry.ms, 0);
      const summary = summarizeTime(any);
      return [
        machine,
        ms(any) / 3.6e6,
        share(ms(any.filter(({ value }) => value > 1)), ms(any)),
        summary?.mean ?? null,
        summary?.p95 ?? null,
        summary?.max ?? null,
      ];
    });
  return table({
    id: 'machine_builds',
    title: 'Builds and tests on each machine',
    window: meter.window,
    sources: ['claude', 'codex', 'grok', 'antigravity', 't3'],
    columns: [
      'Machine',
      'Hours with any',
      'Share of it with several',
      'Mean while any',
      'p95 while any',
      'Max',
    ],
    rows,
  });
}

export function machines(
  scope: Scope,
  activity: Activity
): { metrics: Metric[]; tables: Table[] } {
  const meter = new Meter(scope.window.label);
  const found = machinesOf(scope, activity);
  const sources = ['beszel', 'sysstat'];
  for (const { name, samples } of found)
    for (const field of ['cpu', 'memory', 'ioPressure'] as const) {
      const values = held(samples, field);
      meter.add({
        id: `machine.${name}.${field}`,
        label: `${FIELDS[field][0]} of ${name}`,
        unit: FIELDS[field][1],
        basis: 'measured',
        sources: [field === 'ioPressure' ? 'sysstat' : 'beszel'],
        summary: summarizeTime(values),
      });
    }
  const common = { window: scope.window.label, sources };
  return {
    metrics: meter.metrics,
    tables: [
      table({
        ...common,
        id: 'machine_resources',
        title: 'Resources of each machine',
        basis: 'measured',
        columns: [
          'Machine',
          'Resource',
          'Unit',
          'Mean',
          'Median',
          'p95',
          'p99',
          'Max',
          'Samples',
          'Coverage',
        ],
        rows: resources(found, scope),
        note: 'Time-weighted over averages of 1 minute to 8 hours: the older the sample, the longer it is and the more it hides of a peak. A resource without a row has no samples.',
      }),
      table({
        ...common,
        id: 'machine_correlation',
        title: 'Resources against the work on the same machine',
        columns: [
          'Machine',
          'Resource',
          'With active agents',
          'With requests',
          'With builds and tests',
          'Samples',
        ],
        rows: related(found),
        note: 'Pearson’s r from -1 to 1. It shows what moves together, not what causes it.',
      }),
      table({
        ...common,
        id: 'machine_levels',
        title: 'Resources by the number of active agents',
        columns: [
          'Machine',
          'Agents, at least',
          'Hours',
          'CPU (%)',
          'Memory (%)',
          'Load',
          'CPU pressure (%)',
          'Memory pressure (%)',
          'I/O pressure (%)',
        ],
        rows: found.flatMap(({ name, samples, loads }) =>
          byLevel(name, samples, loads.agents)
        ),
        note: 'Hours add up those of both sources, which overlap.',
      }),
      builds(meter, scope),
      pressureTable(found, scope.window.label),
    ],
  };
}
