import type { Cell, Metric, Table } from './metrics';
import type { HybridReport } from './hybrid-report';
import type { Scope } from './load';
import type { Report, Section } from './report';

/** A report as text: Markdown to read, CSV to compute with. */

const SCALES = [
  [1e12, 'T'],
  [1e9, 'B'],
  [1e6, 'M'],
  [1e4, 'k'],
] as const;

/** Three figures that matter; the JSON has them all. */
export function short(value: number): string {
  const size = Math.abs(value);
  for (const [scale, suffix] of SCALES)
    // 999,950 is 1M, not 1000k.
    if (Number(size.toPrecision(3)) >= scale)
      return `${Number((value / (suffix === 'k' ? 1e3 : scale)).toPrecision(3))}${suffix}`;
  if (Number.isInteger(value)) return String(value);
  return String(Number(value.toPrecision(size >= 100 ? 4 : 3)));
}

export const percent = (value: number): string =>
  `${Number((value * 100).toPrecision(3))}%`;

function shown(value: number | null, unit: string): string {
  if (value === null) return '–';
  return unit === 'ratio' ? percent(value) : short(value);
}

const PERCENT =
  /^(Share|Local |Prefix reuse|Coverage|Failure rate|Cumulative|Start |Context known|Reasoning known|Requests that fit)/;

function cellText(cell: Cell, label: string): string {
  if (cell === null) return '–';
  if (typeof cell === 'string') return cell.replaceAll('|', '\\|');
  return PERCENT.test(label) ? percent(cell) : short(cell);
}

export function grid(header: string[], rows: string[][], left = 1): string {
  const line = (cells: string[]) => `| ${cells.join(' | ')} |`;
  return [
    line(header),
    line(header.map((_, index) => (index < left ? '---' : '---:'))),
    ...rows.map(line),
  ].join('\n');
}

const samples = ({ summary }: Metric): string => {
  if (!summary) return '–';
  return summary.of === 'ms'
    ? `${short(summary.count / 3.6e6)} h`
    : short(summary.count);
};

function metricRows(metrics: Metric[]): string {
  return grid(
    [
      'Metric',
      'Unit',
      'Value or mean',
      'Median',
      'p90',
      'p95',
      'p99',
      'Max',
      'Samples',
      'Basis',
      'Coverage',
      'Sources',
    ],
    metrics.map((metric) => {
      const { summary, unit } = metric;
      const cell = (key: 'median' | 'p90' | 'p95' | 'p99' | 'max') =>
        shown(summary?.[key] ?? null, unit);
      return [
        metric.label,
        unit === 'ratio' ? 'share' : unit,
        shown(metric.value ?? summary?.mean ?? null, unit),
        cell('median'),
        cell('p90'),
        cell('p95'),
        cell('p99'),
        cell('max'),
        samples(metric),
        metric.basis,
        metric.coverage === null ? '–' : percent(metric.coverage),
        metric.sources.join(', ') || '–',
      ];
    })
  );
}

function notes(metrics: Metric[]): string {
  return metrics
    .flatMap(({ label, note }) => (note ? [`- ${label}: ${note}`] : []))
    .join('\n');
}

export function tableText(table: Table): string {
  const header = table.columns.map(({ label }) => label);
  const numbers = table.columns.findIndex((_, index) =>
    table.rows.some((row) => typeof row[index] === 'number')
  );
  const left = numbers < 0 ? header.length : Math.max(1, numbers);
  return [
    `### ${table.title}`,
    `Basis: ${table.basis}. Window: ${table.window}.${table.sources.length ? ` Sources: ${table.sources.join(', ')}.` : ''}`,
    table.rows.length
      ? grid(
          header,
          table.rows.map((row) =>
            row.map((cell, index) => cellText(cell, header[index]!))
          ),
          left
        )
      : 'Unavailable: nothing was recorded.',
    ...(table.note ? [table.note] : []),
  ].join('\n\n');
}

function sectionText(section: Section): string {
  const about = notes(section.metrics);
  return [
    `## ${section.title}`,
    ...(section.metrics.length ? [metricRows(section.metrics)] : []),
    ...(about ? [about] : []),
    ...section.tables.filter(({ series }) => !series).map(tableText),
  ].join('\n\n');
}

/** The figures a purchase turns on: which part of each, and how to say it. */
const KEY: readonly (readonly [
  id: string,
  figure: 'value' | 'mean' | 'median' | 'p95' | 'p99' | 'max',
  label: string,
])[] = [
  ['requests.simultaneous', 'mean', 'Simultaneous requests, mean'],
  ['requests.simultaneous', 'p95', 'Simultaneous requests, p95 of the time'],
  ['requests.simultaneous', 'p99', 'Simultaneous requests, p99 of the time'],
  ['requests.simultaneous', 'max', 'Simultaneous requests, most'],
  [
    'requests.simultaneous.sustained60m',
    'value',
    'Simultaneous requests, busiest hour',
  ],
  ['agents.all', 'p95', 'Active agents, p95 of the time'],
  ['agents.all', 'max', 'Active agents, most'],
  ['context.request', 'median', 'Context of a request, median'],
  ['context.request', 'p95', 'Context of a request, p95'],
  ['context.request', 'max', 'Context of a request, largest'],
  ['context.in_flight', 'p95', 'Context of all simultaneous requests, p95'],
  ['context.resident', 'p95', 'Context of all active agents, p95'],
  ['throughput.output', 'p95', 'Aggregate output, p95 of busy minutes'],
  ['throughput.output.sustained60m', 'value', 'Aggregate output, busiest hour'],
  [
    'throughput.uncached',
    'p95',
    'Aggregate uncached input, p95 of busy minutes',
  ],
  [
    'throughput.uncached.sustained60m',
    'value',
    'Aggregate uncached input, busiest hour',
  ],
  ['prefix.reuse', 'value', 'Prompt tokens a prefix cache answered'],
  ['volume.output.day', 'mean', 'Output in a day, mean'],
  ['volume.uncached.day', 'mean', 'Uncached input in a day, mean'],
  ['duty.fleet.inference', 'value', 'Time with any request'],
  ['limits.blocked', 'value', 'Time an account was over its limit, at most'],
  ['pulls.merged', 'value', 'Pull requests merged'],
  ['cost.list.month', 'value', 'API list price of 30 days (not what was paid)'],
];

function pick(
  metrics: Metric[],
  id: string,
  figure: string
): [string, Metric?] {
  const metric = metrics.find((entry) => entry.id === id);
  if (!metric) return ['–'];
  const value =
    figure === 'value'
      ? metric.value
      : (metric.summary?.[figure as 'mean'] ?? null);
  return [shown(value, metric.unit), metric];
}

/** For one kind of hardware: what serves the most, and what needs least. */
function candidates(choice: Table, name: string): string {
  const at = (label: string) =>
    choice.columns.findIndex((column) => column.label.startsWith(label));
  const [fits, today] = [at('Requests that fit'), at('Replicas')];
  const rows = choice.rows.filter((row) => row[0] === name);
  const first = (by: number, then: number, sign: 1 | -1) =>
    [...rows].sort(
      (a, b) =>
        sign * (Number(a[by]) - Number(b[by])) ||
        sign * (Number(b[then]) - Number(a[then]))
    )[0]!;
  const about = (row: Cell[]) =>
    `${row[1]} at ${row[2]} (${percent(Number(row[fits]))} fit, ${row[today]} or more)`;
  const broadest = first(fits, today, -1);
  const least = first(today, fits, 1);
  return `**${name}**: units for today’s requests in flight, by memory alone. Most requests uncompacted: ${about(broadest)}.${broadest === least ? '' : ` Fewest units: ${about(least)}.`}`;
}

type Find = (id: string) => Table | undefined;

/** A row by the start of its columns' labels. */
const reader = (table: Table) => (row: Cell[], label: string) =>
  row[table.columns.findIndex((column) => column.label.startsWith(label))] ??
  null;

/** What the simulation of the busiest day came to, and what it rests on. */
function replayed(table: Find): string[] {
  const replay = table('capacity_replay');
  const growth = table('capacity_growth');
  if (!replay?.rows.length || !growth) return [];
  const [of, grown] = [reader(replay), reader(growth)];
  const key = (row: Cell[]) => row.slice(0, 5).join('|');
  const slower = new Map(
    growth.rows.map((row) => [
      key(row),
      grown(row, 'Replicas at half the speed'),
    ])
  );
  const day = replay.rows.filter((row) =>
    String(of(row, 'Load')).startsWith('busiest day')
  );
  const missing = replay.rows
    .filter((row) => String(of(row, 'Speeds')).startsWith('none'))
    .map((row) => `${row[1]} on ${row[0]}`);
  return [
    ...day.map((row) => {
      const count = of(row, 'Replicas');
      const half = slower.get(key(row));
      const enough =
        typeof count === 'number'
          ? `${count} independent ${count === 1 ? 'replica carries' : 'replicas carry'} the busiest day${half == null ? '' : `, ${half} if it is half as fast`}`
          : `no number of replicas looked at (${count}) meets the targets on the busiest day; the first token takes ${short(Number(of(row, 'p95 first token')))} s at p95`;
      return `**${row[0]}, ${row[1]} ${row[2]}** (estimated: simulated from ${row[4] === 'published' ? 'published speeds' : 'speeds measured here'}): ${enough}.`;
    }),
    ...(missing.length
      ? [
          `No usable speed is known for ${missing.join('; ')}. Nothing is concluded about them beyond memory.`,
        ]
      : []),
  ];
}

/** Machines whose tasks waited for the disk for hours. */
function waited(table: Find): string[] {
  const HOURS = 2;
  const pressure = table('machine_io');
  if (!pressure) return [];
  const of = reader(pressure);
  return pressure.rows
    .filter((row) => Number(of(row, 'Hours at')) >= HOURS)
    .map(
      (row) =>
        `**${row[0]}** waited for its disk for ${short(Number(of(row, 'Hours at')))} h (derived). It points to ${of(row, 'Points to')}. ${of(row, 'What helps')}`
    );
}

function unmeasured({ assumptions }: Report): string[] {
  return [
    ...(assumptions.benchmarks.length
      ? []
      : [
          'No speed was measured here. Replicas rest on memory and on speeds others published. Run the exported benchmarks on a rented or borrowed unit before buying.',
        ]),
    ...(assumptions.evaluations.length
      ? []
      : [
          'No model was evaluated on your tasks, so nothing here says that one can do the work.',
        ]),
  ];
}

/** Statements that follow from the numbers by a fixed rule. */
export function findings(report: Report): string[] {
  const table: Find = (id) =>
    report.sections.flatMap(({ tables }) => tables).find((t) => t.id === id);
  const choice = table('capacity_choice');
  const names = new Set(choice?.rows.map((row) => String(row[0])));
  const found = [
    ...replayed(table),
    ...[...names].map((name) => candidates(choice!, name)),
  ];
  const slots = table('queue_slots');
  const now = slots?.rows[0];
  if (now)
    found.push(
      `On the busiest day (${slots.window}) ${now[2]} request slots would have kept waiting within the target.`
    );
  found.push(...unmeasured(report), ...waited(table));
  if (report.interrupted.length)
    found.push(
      `The last ingestion did not finish on: ${report.interrupted.join('; ')}.`
    );
  return found;
}

function summaryText(report: Report): string {
  const metrics = report.sections.flatMap(({ metrics }) => metrics);
  const others = report.comparison;
  return [
    '## Summary',
    findings(report)
      .map((line) => `- ${line}`)
      .join('\n'),
    grid(
      [
        'Key figure',
        'Unit',
        `**${report.window.window}**`,
        ...others.map(({ window }) => window),
        'Basis',
        'Coverage',
      ],
      KEY.map(([id, figure, label]) => {
        const [value, metric] = pick(metrics, id, figure);
        return [
          label,
          !metric || metric.unit === 'ratio' ? 'share' : metric.unit,
          `**${value}**`,
          ...others.map((other) => pick(other.metrics, id, figure)[0]),
          metric?.basis ?? 'unavailable',
          metric?.coverage == null ? '–' : percent(metric.coverage),
        ];
      }),
      2
    ),
    'Concurrency is weighted by time. Percentiles are nearest-rank. Basis and coverage are those of the first window; the 24-hour, 7-day and longer windows all end at the same instant.',
  ].join('\n\n');
}

const BASES =
  '**Measured** was recorded by a source and only counted here. **Derived** was computed from records by a stated rule. **Published** was measured by someone else on their machine. **Estimated** rests on a price, an assumption, a published speed or a simulation. **Unavailable** is in no source and is never shown as zero.';

function preamble(report: Report): string {
  const { window } = report;
  const observed =
    window.coverage < 1
      ? `The history begins ${window.observedFrom}: ${short(window.observedDays)} days, ${percent(window.coverage)} of the window.`
      : 'The history covers all of it.';
  return [
    '# Agent workload',
    `As of ${report.asOf}. Window: ${window.window}, from ${window.from}. ${observed}`,
    BASES,
  ].join('\n\n');
}

export const markdown = (report: Report): string =>
  `${[preamble(report), summaryText(report), ...report.sections.map(sectionText)].join('\n\n')}\n`;

export function coverageMarkdown(report: Report): string {
  const section = report.sections.find(({ id }) => id === 'coverage')!;
  const missing = report.sections
    .flatMap(({ metrics }) => metrics)
    .filter(({ basis }) => basis === 'unavailable');
  return `${[
    preamble(report).replace('# Agent workload', '# Workload coverage'),
    '## Metrics without data',
    missing.length
      ? missing
          .map(({ label, note }) => `- ${label}${note ? `: ${note}` : ''}`)
          .join('\n')
      : 'None.',
    sectionText(section),
  ].join('\n\n')}\n`;
}

/** The hybrid report: names no machine and no project. */
export const hybridMarkdown = (
  { tables, findings: found }: HybridReport,
  { window }: Scope
): string =>
  `${[
    '# One local GPU with the cloud behind it',
    `Window: ${window.label}, until ${new Date(window.to).toISOString()}.`,
    BASES,
    '## Summary',
    found.map((line) => `- ${line}`).join('\n'),
    '## Tables',
    ...tables.filter(({ series }) => !series).map(tableText),
  ].join('\n\n')}\n`;

const csvCell = (cell: Cell | boolean): string => {
  const text = cell === null ? '' : String(cell);
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};
const csvText = (rows: Cell[][]): string =>
  rows.map((row) => `${row.map(csvCell).join(',')}\n`).join('');

/** One file for each table, and one with every metric of every window. */
export function csv(report: Report): Record<string, string> {
  const files: Record<string, string> = {};
  const metrics = [
    ...report.sections.flatMap(({ metrics }) => metrics),
    ...report.comparison.flatMap(({ metrics }) => metrics),
  ];
  files['metrics.csv'] = csvText([
    [
      'id',
      'window',
      'unit',
      'basis',
      'coverage',
      'value',
      'mean',
      'median',
      'p90',
      'p95',
      'p99',
      'max',
      'count',
      'counted',
      'sources',
    ],
    ...metrics.map((metric): Cell[] => {
      const { summary } = metric;
      const figures = [
        'mean',
        'median',
        'p90',
        'p95',
        'p99',
        'max',
        'count',
        'of',
      ] as const;
      return [
        metric.id,
        metric.window,
        metric.unit,
        metric.basis,
        metric.coverage,
        metric.value,
        ...figures.map((figure) => summary?.[figure] ?? null),
        metric.sources.join(' '),
      ];
    }),
  ]);
  return {
    ...files,
    ...tablesCsv(report.sections.flatMap(({ tables }) => tables)),
  };
}

export const tablesCsv = (tables: Table[]): Record<string, string> =>
  Object.fromEntries(
    tables.map(({ id, columns, rows }) => [
      `${id}.csv`,
      csvText([columns.map(({ key }) => key), ...rows]),
    ])
  );
