import type { Summary } from './statistics';

/** What a report is made of. Every number says what it counts, over which
 * window, where it came from and how sure it is. */
export type Basis =
  /** Recorded by the source and only counted or ranked here. */
  | 'measured'
  /** Computed here from recorded instants and counts by a stated rule. */
  | 'derived'
  /** Measured by somebody else on other machines, with the source named. */
  | 'published'
  /** Depends on an assumption or a price that was not measured. */
  | 'estimated'
  /** No source has it. Never shown as zero. */
  | 'unavailable';

export interface Metric {
  id: string;
  label: string;
  unit: string;
  window: string;
  basis: Basis;
  sources: string[];
  /** The share of the records concerned that carry what this needs. */
  coverage: number | null;
  value: number | null;
  summary: Summary | null;
  note: string | null;
}

export interface Column {
  key: string;
  label: string;
}

export type Cell = string | number | null;

export interface Table {
  id: string;
  title: string;
  window: string;
  basis: Basis;
  sources: string[];
  columns: Column[];
  rows: Cell[][];
  note: string | null;
  /** Too long to print: exported as CSV and JSON only. */
  series: boolean;
}

type Entry = Pick<Metric, 'id' | 'label' | 'unit' | 'sources'> &
  Partial<Omit<Metric, 'window'>>;

/** Collects the metrics of one window. A metric without a number is
 * unavailable, whatever it was meant to be. */
export class Meter {
  readonly metrics: Metric[] = [];

  constructor(readonly window: string) {}

  add(entry: Entry): void {
    const value = entry.value ?? null;
    const summary = entry.summary ?? null;
    const known = value !== null || summary !== null;
    this.metrics.push({
      id: entry.id,
      label: entry.label,
      unit: entry.unit,
      window: this.window,
      basis: known ? (entry.basis ?? 'derived') : 'unavailable',
      sources: entry.sources,
      coverage: entry.coverage ?? null,
      value,
      summary,
      note: entry.note ?? null,
    });
  }
}

export const table = (
  entry: Pick<Table, 'id' | 'title' | 'window' | 'sources' | 'rows'> & {
    columns: string[];
    basis?: Basis;
    note?: string;
    series?: boolean;
  }
): Table => ({
  ...entry,
  basis: entry.basis ?? 'derived',
  note: entry.note ?? null,
  series: entry.series ?? false,
  columns: entry.columns.map((label) => ({
    key: label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_|_$/g, ''),
    label,
  })),
});

export const sourcesOf = (items: readonly { source: string }[]): string[] =>
  [...new Set(items.map(({ source }) => source))].sort();

export const share = (part: number, whole: number): number | null =>
  whole > 0 ? part / whole : null;

export function groupBy<T>(
  items: readonly T[],
  key: (item: T) => string
): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const name = key(item);
    const group = groups.get(name);
    if (group) group.push(item);
    else groups.set(name, [item]);
  }
  return groups;
}

export const sum = (values: Iterable<number | null>): number => {
  let total = 0;
  for (const value of values) total += value ?? 0;
  return total;
};
