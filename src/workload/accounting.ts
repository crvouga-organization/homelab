import { Copies, type Scope } from './load';
import { groupBy, share, table, type Cell, type Table } from './metrics';

/** Whether the token counts add up, provider by provider. Each check names
 * one way a total could come out too high, how many records have it and what
 * is done about them. */
type Row = Record<string, string | number | null>;

const number = (row: Row, name: string): number => Number(row[name] ?? 0);

interface Check {
  name: string;
  /** Whether a record can be asked at all. */
  known: (row: Row) => boolean;
  fails: (row: Row) => boolean;
  handled: string;
}

const checks = (): Check[] => {
  const copies = new Copies();
  return [
    {
      name: 'Reasoning is within the output',
      known: (row) => row['reasoning'] !== null && row['output'] !== null,
      fails: (row) => number(row, 'reasoning') > number(row, 'output'),
      handled: 'Reasoning is shown as part of the output, never added to it',
    },
    {
      name: 'Uncached, cached and cache-written input add up to the context',
      known: (row) => row['context'] !== null && row['uncached'] !== null,
      fails: (row) =>
        number(row, 'uncached') +
          number(row, 'cached') +
          number(row, 'cacheWrite') !==
        number(row, 'context'),
      handled: 'Each provider’s own fields are brought to this form',
    },
    {
      name: 'No request is recorded under two sessions',
      known: (row) => number(row, 'output') > 0,
      fails: (row) => copies.has(row),
      handled: 'The copy is left out of every total',
    },
    {
      name: 'Tokens are of one request, not of a whole turn',
      known: () => true,
      fails: (row) => String(row['key']).startsWith('grok:turn:'),
      handled: 'Turn totals count in volumes, never as a context or a speed',
    },
  ];
};

/** Requests of turns that also have a total of their own: counting tokens of
 * both would double them. */
function doubled(rows: Row[]): number {
  const totals = new Set(
    rows
      .filter((row) => String(row['key']).startsWith('grok:turn:'))
      .map((row) => row['session'])
  );
  return rows.filter(
    (row) =>
      totals.has(row['session'] ?? null) &&
      !String(row['key']).startsWith('grok:turn:') &&
      number(row, 'uncached') +
        number(row, 'cached') +
        number(row, 'cacheWrite') +
        number(row, 'output') >
        0
  ).length;
}

export function accounting(scope: Scope): Table {
  const rows = scope.store.all<Row>(
    'SELECT * FROM request WHERE "end">? AND "end"<=? ORDER BY "end", key',
    scope.window.from,
    scope.window.to
  );
  const all = checks();
  const cells: Cell[][] = [];
  for (const [source, own] of [
    ...groupBy(rows, (row) => String(row['source'])),
  ].sort(([a], [b]) => (a < b ? -1 : 1))) {
    for (const check of all) {
      const known = own.filter(check.known);
      if (!known.length) continue;
      const failing = known.filter(check.fails).length;
      cells.push([
        source,
        check.name,
        known.length,
        failing,
        share(failing, known.length),
        check.handled,
      ]);
    }
    if (own.some((row) => String(row['key']).startsWith('grok:turn:')))
      cells.push([
        source,
        'No turn is counted by its total and by its requests',
        own.length,
        doubled(own),
        share(doubled(own), own.length),
        'Requests of such a source carry a context and no tokens',
      ]);
  }
  return table({
    id: 'token_accounting',
    title: 'Whether the token counts add up',
    window: scope.window.label,
    basis: 'measured',
    sources: [...new Set(rows.map((row) => String(row['source'])))].sort(),
    columns: [
      'Source',
      'Check',
      'Records',
      'Exceptions',
      'Share of records',
      'What is done',
    ],
    rows: cells,
    note: 'Against an outside count, see “Tokens still in the histories against T3 Code’s daily counts” in the coverage report.',
  });
}
