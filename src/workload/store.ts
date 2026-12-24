import { Database, type SQLQueryBindings } from 'bun:sqlite';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  SAMPLE_FIELDS,
  type Cursor,
  type Fact,
  type SourceStatus,
} from './schema';

/** Where the profiler keeps what it normalized. It is rebuilt from the
 * original histories by deleting it, except for what those have since pruned.
 */
export function workloadRoot(env = process.env, home = homedir()): string {
  return env['HOMELAB_WORKLOAD'] || join(home, '.local/share/homelab/workload');
}

type Merge =
  /** The value of the copy that owns the row. */
  | 'own'
  /** The smallest or largest over the owner's copies. */
  | 'min'
  | 'max'
  /** The largest over every copy. */
  | 'peak';

interface Table {
  /** `first`: the session that sorts first owns the row, so a fork that
   * repeats its parent's history changes nothing: Codex numbers sessions by
   * time, and the other clients keep a copy's instants. An owner never
   * changes back, so none of its copies is missed whatever came before.
   * `last`: the newest reading owns it. */
  owner: 'first' | 'last';
  /** The columns that order copies. For `first`, only ones that every copy of
   * one owner shares. */
  order: string[];
  columns: Record<string, [type: 'TEXT' | 'INTEGER' | 'REAL', merge: Merge]>;
}

const own = (type: 'TEXT' | 'INTEGER' | 'REAL'): [typeof type, Merge] => [
  type,
  'own',
];
const text = own('TEXT');
const integer = own('INTEGER');
const real = own('REAL');
const peak: ['INTEGER', Merge] = ['INTEGER', 'peak'];

export const TABLES: Record<Fact['kind'], Table> = {
  session: {
    owner: 'first',
    order: ['machine'],
    columns: {
      machine: text,
      source: text,
      started: ['INTEGER', 'min'],
      ended: ['INTEGER', 'max'],
      project: ['TEXT', 'peak'],
      parent: ['TEXT', 'peak'],
      parentTool: ['TEXT', 'peak'],
      subagent: peak,
      version: ['TEXT', 'peak'],
    },
  },
  request: {
    owner: 'first',
    order: ['session', 'machine'],
    columns: {
      machine: text,
      session: text,
      source: text,
      model: text,
      effort: ['TEXT', 'max'],
      sort: ['INTEGER', 'min'],
      start: ['INTEGER', 'min'],
      startBasis: ['TEXT', 'max'],
      first: ['INTEGER', 'min'],
      end: ['INTEGER', 'max'],
      calls: peak,
      uncached: peak,
      cached: peak,
      cacheWrite: peak,
      output: peak,
      reasoning: peak,
      context: peak,
      cost: ['REAL', 'peak'],
    },
  },
  tool: {
    owner: 'first',
    order: ['session', 'machine'],
    columns: {
      machine: text,
      session: text,
      source: text,
      name: text,
      category: text,
      start: ['INTEGER', 'min'],
      startBasis: ['TEXT', 'max'],
      end: ['INTEGER', 'max'],
      failed: peak,
      added: peak,
      removed: peak,
    },
  },
  touch: {
    owner: 'first',
    order: ['session'],
    columns: {
      session: text,
      at: ['INTEGER', 'min'],
      file: text,
      package: text,
      changed: peak,
    },
  },
  compaction: {
    owner: 'first',
    order: ['session', 'machine'],
    columns: {
      machine: text,
      session: text,
      source: text,
      at: ['INTEGER', 'min'],
      before: peak,
      after: peak,
      duration: peak,
    },
  },
  fault: {
    owner: 'first',
    order: ['session'],
    columns: {
      machine: text,
      session: text,
      source: text,
      at: ['INTEGER', 'min'],
      fault: text,
      retry: integer,
      until: peak,
      provider: ['TEXT', 'peak'],
    },
  },
  turn: {
    owner: 'last',
    order: ['sort', 'status'],
    columns: {
      machine: text,
      thread: text,
      source: text,
      requested: integer,
      started: integer,
      ended: integer,
      sort: integer,
      status: text,
      model: text,
      firstTokenMs: integer,
    },
  },
  thread: {
    owner: 'last',
    order: ['updated'],
    columns: {
      machine: text,
      updated: integer,
      created: integer,
      project: text,
      parent: text,
      relation: text,
      createdBy: text,
    },
  },
  link: {
    owner: 'first',
    order: ['thread'],
    columns: { session: text, thread: text },
  },
  change: {
    owner: 'last',
    order: ['at'],
    columns: {
      thread: text,
      at: integer,
      files: integer,
      packages: integer,
      added: integer,
      removed: integer,
    },
  },
  pull: {
    owner: 'last',
    order: ['synced', 'state'],
    columns: {
      synced: integer,
      state: text,
      created: peak,
      merged: peak,
      closed: peak,
      added: integer,
      removed: integer,
      files: integer,
      checks: text,
    },
  },
  pullLink: {
    owner: 'first',
    order: ['owner'],
    columns: { pull: text, owner: text },
  },
  sample: {
    owner: 'last',
    order: ['at'],
    columns: {
      machine: text,
      source: text,
      at: integer,
      span: integer,
      ...Object.fromEntries(SAMPLE_FIELDS.map((name) => [name, real])),
    },
  },
  daily: {
    owner: 'last',
    order: ['read'],
    columns: {
      machine: text,
      source: text,
      day: text,
      read: integer,
      input: integer,
      output: integer,
      cost: real,
    },
  },
  limit: {
    owner: 'last',
    order: ['at'],
    columns: {
      machine: text,
      source: text,
      account: text,
      at: integer,
      share: real,
      windowMinutes: integer,
      resets: integer,
    },
  },
  rate: {
    owner: 'last',
    order: ['fetched', 'input', 'output'],
    columns: {
      fetched: integer,
      input: real,
      output: real,
      cached: real,
      cacheWrite: real,
      tier: integer,
      tierInput: real,
      tierOutput: real,
      tierCached: real,
      tierCacheWrite: real,
    },
  },
};

/** The instant a row is kept by, for the retention policy. */
const AGE: Partial<Record<Fact['kind'], string>> = {
  request: 'end',
  tool: 'start',
  touch: 'at',
  compaction: 'at',
  fault: 'at',
  turn: 'requested',
  change: 'at',
  sample: 'at',
  limit: 'at',
};

const quoted = (name: string): string => `"${name}"`;
const tuple = (prefix: string, names: string[]): string =>
  names.map((name) => `ifnull(${prefix}${quoted(name)},'')`).join(',');

function merged(table: string, name: string, merge: Merge, wins: string) {
  const old = `${quoted(table)}.${quoted(name)}`;
  const next = `excluded.${quoted(name)}`;
  const both = (pick: 'min' | 'max') =>
    `${pick}(ifnull(${old},${next}),ifnull(${next},${old}))`;
  if (merge === 'peak') return both('max');
  if (merge === 'own') return `CASE WHEN ${wins} THEN ${next} ELSE ${old} END`;
  const { order } = TABLES[table as Fact['kind']];
  const same = `(${tuple(`${quoted(table)}.`, order)}) = (${tuple('excluded.', order)})`;
  return `CASE WHEN ${same} THEN ${both(merge)} WHEN ${wins} THEN ${next} ELSE ${old} END`;
}

/** An upsert whose result does not depend on the order or the number of
 * times facts arrive. */
function upsert(name: string, table: Table): string {
  const columns = Object.keys(table.columns);
  const compare = table.owner === 'first' ? '<' : '>=';
  const wins = `(${tuple('excluded.', table.order)}) ${compare} (${tuple(`${quoted(name)}.`, table.order)})`;
  const sets = columns.map(
    (column) =>
      `${quoted(column)}=${merged(name, column, table.columns[column]![1], wins)}`
  );
  return `INSERT INTO ${quoted(name)} (key,${columns.map(quoted).join(',')}) VALUES (?${',?'.repeat(columns.length)}) ON CONFLICT(key) DO UPDATE SET ${sets.join(',')}`;
}

/** Columns added after the first version, by the migration that added them. */
const LATER: Record<string, string[]> = {
  fault: ['provider'],
  turn: ['firstTokenMs'],
  sample: ['gpu', 'gpuMemory', 'gpuPower'],
};

/** Histories are read again from their beginning, so that what is newly taken
 * from them is there for the past as well. Facts already held do not change. */
function added(): string[] {
  return [
    'ALTER TABLE fault ADD COLUMN "provider" TEXT',
    'ALTER TABLE turn ADD COLUMN "firstTokenMs" INTEGER',
    'ALTER TABLE sample ADD COLUMN "gpu" REAL',
    'ALTER TABLE sample ADD COLUMN "gpuMemory" REAL',
    'ALTER TABLE sample ADD COLUMN "gpuPower" REAL',
    'DELETE FROM cursor',
  ];
}

function creation(): string[] {
  const tables = Object.entries(TABLES).map(
    ([name, table]) =>
      `CREATE TABLE ${quoted(name)} (key TEXT PRIMARY KEY, ${Object.entries(
        table.columns
      )
        .filter(([column]) => !LATER[name]?.includes(column))
        .map(([column, [type]]) => `${quoted(column)} ${type}`)
        .join(', ')}) WITHOUT ROWID`
  );
  return [
    ...tables,
    'CREATE INDEX request_end ON request("end")',
    'CREATE INDEX tool_start ON tool("start")',
    'CREATE INDEX sample_at ON sample(machine,at)',
    'CREATE TABLE cursor (machine TEXT, file TEXT, body TEXT NOT NULL, PRIMARY KEY (machine,file)) WITHOUT ROWID',
    'CREATE TABLE source (machine TEXT, source TEXT, at INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (machine,source)) WITHOUT ROWID',
    'CREATE TABLE run (id INTEGER PRIMARY KEY, machine TEXT NOT NULL, started INTEGER NOT NULL, ended INTEGER, status TEXT NOT NULL, facts INTEGER NOT NULL DEFAULT 0)',
  ];
}

/** Each entry takes the database one version further. Append only: rows can
 * outlive the histories they came from, so a change must carry them over.
 */
function limits(): string[] {
  return [
    `CREATE TABLE IF NOT EXISTS "limit" (key TEXT PRIMARY KEY, machine TEXT, source TEXT, account TEXT, at INTEGER, share REAL, windowMinutes INTEGER, resets INTEGER) WITHOUT ROWID`,
    'DELETE FROM cursor',
  ];
}

const MIGRATIONS: (() => string[])[] = [creation, added, limits];
export const STORE_VERSION = MIGRATIONS.length;

type Row = Record<string, SQLQueryBindings>;

export class WorkloadStore {
  readonly db: Database;
  private readonly statements = new Map<
    string,
    ReturnType<Database['prepare']>
  >();
  private open = false;

  constructor(path: string) {
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const fresh = !existsSync(path);
      this.db = new Database(path, { create: true });
      if (fresh) chmodSync(path, 0o600);
    } else this.db = new Database(path);
    this.db.exec(
      'PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=30000; PRAGMA cache_size=-65536; PRAGMA temp_store=MEMORY'
    );
    this.migrate();
  }

  private migrate(): void {
    const { user_version: version } = this.db
      .query<{ user_version: number }, []>('PRAGMA user_version')
      .get()!;
    if (version > STORE_VERSION) throw new Error('WORKLOAD_STORE_NEWER');
    for (let next = version; next < STORE_VERSION; next++)
      this.db.transaction(() => {
        for (const statement of MIGRATIONS[next]!()) this.db.exec(statement);
        this.db.exec(`PRAGMA user_version=${next + 1}`);
      })();
  }

  /** Starts the transaction facts and their cursor are committed in. */
  begin(): void {
    if (!this.open) this.db.exec('BEGIN IMMEDIATE');
    this.open = true;
  }
  commit(): void {
    if (this.open) this.db.exec('COMMIT');
    this.open = false;
  }
  rollback(): void {
    if (this.open) this.db.exec('ROLLBACK');
    this.open = false;
  }

  put(fact: Fact, machine: string): void {
    const table = TABLES[fact.kind];
    let statement = this.statements.get(fact.kind);
    if (!statement) {
      statement = this.db.prepare(upsert(fact.kind, table));
      this.statements.set(fact.kind, statement);
    }
    const row: Record<string, unknown> = { machine, ...fact };
    if (fact.kind === 'request') row['sort'] = fact.start ?? fact.end;
    if (fact.kind === 'turn')
      row['sort'] = fact.ended ?? fact.started ?? fact.requested;
    const values = Object.keys(table.columns).map((name) => {
      const value = row[name];
      return typeof value === 'boolean' ? Number(value) : (value ?? null);
    });
    statement.run(...([fact.key, ...values] as SQLQueryBindings[]));
  }

  cursors(machine: string): Record<string, Cursor> {
    const rows = this.db
      .query<{ file: string; body: string }, [string]>(
        'SELECT file, body FROM cursor WHERE machine=? ORDER BY file'
      )
      .all(machine);
    return Object.fromEntries(
      rows.map((row) => [row.file, JSON.parse(row.body) as Cursor])
    );
  }

  advance(machine: string, cursor: Cursor): void {
    this.db
      .query('INSERT OR REPLACE INTO cursor VALUES (?,?,?)')
      .run(machine, cursor.file, JSON.stringify(cursor));
  }

  status(machine: string, status: SourceStatus, at: number): void {
    this.db
      .query('INSERT OR REPLACE INTO source VALUES (?,?,?,?)')
      .run(machine, status.source, at, JSON.stringify(status));
  }

  /** Begins a run. One of the same machine that never ended was cut off: its
   * facts are whole, and this run goes on after them. */
  startRun(machine: string, at: number): number {
    this.db
      .query(
        "UPDATE run SET status='WORKLOAD_INTERRUPTED' WHERE machine=? AND status='running'"
      )
      .run(machine);
    return Number(
      this.db
        .query(
          "INSERT INTO run (machine,started,status) VALUES (?,?,'running')"
        )
        .run(machine, at).lastInsertRowid
    );
  }

  endRun(id: number, status: string, facts: number): void {
    this.db
      .query('UPDATE run SET ended=?, status=?, facts=? WHERE id=?')
      .run(Date.now(), status, facts, id);
  }

  all<T>(sql: string, ...values: SQLQueryBindings[]): T[] {
    return this.db.query(sql).all(...values) as T[];
  }

  each<T>(sql: string, ...values: SQLQueryBindings[]): Iterable<T> {
    return this.db.query(sql).iterate(...values) as Iterable<T>;
  }

  /** Drops what is older than the retention horizon. */
  prune(before: number): number {
    let removed = 0;
    for (const [table, column] of Object.entries(AGE))
      removed += this.db
        .query(`DELETE FROM ${quoted(table)} WHERE ${quoted(column)} < ?`)
        .run(before).changes;
    return removed;
  }

  /** Every fact, in a fixed order: two stores that hold the same are equal. */
  dump(): Record<string, Row[]> {
    return Object.fromEntries(
      Object.keys(TABLES).map((name) => [
        name,
        this.all<Row>(`SELECT * FROM ${quoted(name)} ORDER BY key`),
      ])
    );
  }

  close(): void {
    this.rollback();
    this.db.close();
  }
}

/** The instant a fact is kept by, or null when it is kept regardless. */
export function ageOf(fact: Fact): number | null {
  const column = AGE[fact.kind];
  if (!column) return null;
  return (fact as unknown as Record<string, number | null>)[column] ?? null;
}
