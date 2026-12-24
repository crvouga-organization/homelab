import { Database } from 'bun:sqlite';
import type { Fact, FactOf, FaultKind } from '../schema';
import type { Input } from './antigravity';
import { linked } from './claude';
import type { Emit } from './files';
import {
  count,
  digest,
  known,
  list,
  location,
  name,
  project,
  row,
  short,
  text,
  time,
} from './names';

/** T3 Code's own database: which thread ran in which provider session, who
 * started whom, how long a turn waited, what it changed and what became of
 * its pull requests. Its layout is not a published interface, so every table
 * is asked for its columns first and a reader whose columns are missing is
 * left out and named, never guessed.
 */
const NEEDS: Record<string, string[]> = {
  orchestration_v2_projection_threads: ['thread_id', 'payload_json'],
  orchestration_v2_projection_provider_threads: [
    'thread_id',
    'driver',
    'updated_at',
    'payload_json',
  ],
  orchestration_v2_projection_runs: ['run_id', 'thread_id', 'payload_json'],
  orchestration_v2_projection_checkpoints: [
    'run_id',
    'thread_id',
    'captured_at',
    'payload_json',
  ],
  orchestration_v2_projection_turn_items: [
    'turn_item_id',
    'thread_id',
    'type',
    'payload_json',
  ],
  projection_projects: ['project_id', 'workspace_root'],
};

const PREFIX: Record<string, string> = {
  claudeAgent: 'claude',
  codex: 'codex',
  grok: 'grok',
  antigravity: 'antigravity',
};

type Row = Record<string, unknown>;
const threadKey = (value: unknown): string | null => {
  const id = text(value);
  return id ? `t3:${short(id)}` : null;
};
const json = (value: unknown): Row => {
  try {
    return row(JSON.parse(String(value)));
  } catch {
    return {};
  }
};

function* rows(db: Database, sql: string): Generator<Row> {
  yield* db.query(sql).iterate() as IterableIterator<Row>;
}

const STATES = new Set(['open', 'merged', 'closed']);
const PASSING = /^(?:success|passing|passed)$/i;
const FAILING = /^(?:failure|failing|failed|error)$/i;
const PENDING = /^(?:pending|expected|running|queued)$/i;

export function checksOf(value: unknown): FactOf<'pull'>['checks'] {
  const state = text(value);
  if (state === null) return 'unknown';
  if (PASSING.test(state)) return 'passing';
  if (FAILING.test(state)) return 'failing';
  if (PENDING.test(state)) return 'pending';
  return /^none$/i.test(state) ? 'none' : 'unknown';
}

function pullFact(url: string, snapshot: Row): FactOf<'pull'> {
  const state = text(snapshot['state']) ?? '';
  return {
    kind: 'pull',
    key: url.slice(0, 200),
    synced: time(snapshot['syncedAt']) ?? 0,
    state: STATES.has(state) ? (state as 'open') : 'unknown',
    created: null,
    merged: time(snapshot['mergedAt']),
    closed: time(snapshot['closedAt']),
    added: known(snapshot['additions']),
    removed: known(snapshot['deletions']),
    files: known(snapshot['changedFiles']),
    checks: checksOf(snapshot['checksState']),
  };
}

function pulls(thread: Row, key: string, emit: Emit): void {
  const branch = text(row(thread['branchPullRequest'])['url']);
  if (branch) emit(linked(branch, key));
  for (const value of list(thread['pullRequests'])) {
    const pull = row(value);
    const url = text(pull['url']);
    if (!url) continue;
    emit(linked(url, key));
    if (pull['snapshot']) emit(pullFact(url, row(pull['snapshot'])));
  }
}

function threads(db: Database, emit: Emit): void {
  const projects = new Map<string, string | null>();
  for (const entry of rows(
    db,
    'SELECT project_id, workspace_root FROM projection_projects'
  ))
    projects.set(String(entry['project_id']), project(entry['workspace_root']));
  for (const entry of rows(
    db,
    'SELECT payload_json FROM orchestration_v2_projection_threads'
  )) {
    const thread = json(entry['payload_json']);
    const key = threadKey(thread['id']);
    const created = time(thread['createdAt']);
    if (!key || created === null) continue;
    const lineage = row(thread['lineage']);
    emit({
      kind: 'thread',
      key,
      updated: time(thread['updatedAt']) ?? created,
      created,
      project: projects.get(String(thread['projectId'])) ?? null,
      parent: threadKey(lineage['parentThreadId']),
      relation: name(lineage['relationshipToParent']),
      createdBy: name(thread['createdBy']),
    });
    pulls(thread, key, emit);
  }
}

function links(db: Database, emit: Emit): void {
  for (const entry of rows(
    db,
    'SELECT thread_id, payload_json FROM orchestration_v2_projection_provider_threads'
  )) {
    const provider = json(entry['payload_json']);
    const prefix = PREFIX[text(provider['driver']) ?? ''];
    const native = name(row(provider['nativeThreadRef'])['nativeId']);
    const thread = threadKey(provider['appThreadId'] ?? entry['thread_id']);
    if (!prefix || !native || !thread) continue;
    const session = `${prefix}:${native}`;
    emit({
      kind: 'link',
      key: digest(`${session}|${thread}`),
      session,
      thread,
    });
  }
}

function turns(db: Database, emit: Emit): void {
  for (const entry of rows(
    db,
    'SELECT payload_json FROM orchestration_v2_projection_runs'
  )) {
    const run = json(entry['payload_json']);
    const thread = threadKey(run['threadId']);
    const requested = time(run['requestedAt']);
    const id = text(run['id']);
    if (!thread || !id || requested === null) continue;
    emit({
      kind: 'turn',
      key: `t3:${short(id)}`,
      thread,
      source: 't3',
      requested,
      started: time(run['startedAt']),
      ended: time(run['completedAt']),
      status: name(run['status']) ?? 'unknown',
      model: name(row(run['modelSelection'])['model']),
    });
  }
}

/** The files of each turn's last checkpoint. */
function changes(db: Database, emit: Emit): void {
  for (const entry of rows(
    db,
    'SELECT run_id, thread_id, captured_at, payload_json FROM orchestration_v2_projection_checkpoints WHERE run_id IS NOT NULL'
  )) {
    const files = list(json(entry['payload_json'])['files']).map(row);
    const thread = threadKey(entry['thread_id']);
    const at = time(entry['captured_at']);
    if (!files.length || !thread || at === null) continue;
    emit({
      kind: 'change',
      key: `t3:${short(String(entry['run_id']))}`,
      thread,
      at,
      files: files.length,
      packages: new Set(
        files.map((file) => location(String(file['path'])).package)
      ).size,
      added: files.reduce((sum, file) => sum + count(file['additions']), 0),
      removed: files.reduce((sum, file) => sum + count(file['deletions']), 0),
    });
  }
}

const FAILURES: [FaultKind, RegExp][] = [
  ['rate_limit', /\b429\b|rate.?limit|usage limit|hit your .*limit|quota/i],
  ['overloaded', /overloaded|\b529\b|\b503\b|at capacity/i],
  ['authentication', /auth|\b401\b|\b403\b|sign.?in|log.?in/i],
  ['network', /network|connect|socket|timed? ?out|stream|dns/i],
  ['aborted', /signal|killed|terminated|interrupted|abort/i],
  ['server', /\b50[0-4]\b|internal server/i],
];

/** The kind of a failure. Its message is read here and goes no further. */
export function failureKind(message: string): FaultKind {
  return FAILURES.find(([, found]) => found.test(message))?.[0] ?? 'other';
}

const DRIVERS: Record<string, 'claude' | 'codex' | 'grok' | 'antigravity'> = {
  claudeAgent: 'claude',
  codex: 'codex',
  grok: 'grok',
  antigravity: 'antigravity',
};

/** “Resets in 1h27m33s”, the one way of naming a reset that needs no
 * knowledge of where the machine is. */
export function resetsIn(message: string): number | null {
  const found = /resets? in (?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/i.exec(message);
  const [hours = 0, minutes = 0, seconds = 0] = (found?.slice(1) ?? []).map(
    (part) => Number(part ?? 0)
  );
  const length = (hours * 3600 + minutes * 60 + seconds) * 1000;
  return length || null;
}

function faults(db: Database, emit: Emit): void {
  for (const entry of rows(
    db,
    // By thread: T3 has an index for that and none for the type alone.
    "SELECT item.turn_item_id, item.payload_json, provider.driver FROM orchestration_v2_projection_threads thread CROSS JOIN orchestration_v2_projection_turn_items item ON item.thread_id=thread.thread_id AND item.type='error' LEFT JOIN orchestration_v2_projection_provider_threads provider ON provider.provider_thread_id=item.provider_thread_id"
  )) {
    const item = json(entry['payload_json']);
    const failure = row(item['failure']);
    const at = time(item['startedAt']) ?? time(item['updatedAt']);
    if (at === null) continue;
    const message = `${text(failure['code']) ?? ''} ${text(failure['message']) ?? ''}`;
    const resets = resetsIn(message);
    emit({
      kind: 'fault',
      key: `t3:${digest(String(entry['turn_item_id']))}`,
      session: threadKey(item['threadId']),
      source: 't3',
      at,
      fault: failureKind(message),
      retry: known(row(item['retry'])['attempt']) !== null,
      until: resets === null ? null : at + resets,
      provider: DRIVERS[String(entry['driver'])] ?? null,
    });
  }
}

/** The inputs of each Antigravity conversation that changed since `since`,
 * oldest change first. Only columns stored before the large payloads are
 * read: T3 has no index that holds them, and there can be millions. */
export function* antigravityInputs(
  file: string,
  since: string
): Generator<{ session: string; updated: string; inputs: Input[] }> {
  const db = new Database(file, { readonly: true });
  try {
    db.exec('PRAGMA busy_timeout=10000; PRAGMA query_only=1');
    const needs = ['thread_id', 'type', 'status', 'updated_at'];
    const present = columns(db, 'orchestration_v2_projection_turn_items');
    if (!needs.every((column) => present.has(column))) return;
    const items = db.query(
      "SELECT turn_item_id AS id, type, status, updated_at AS at FROM orchestration_v2_projection_turn_items WHERE thread_id=? AND type IN ('command_execution','dynamic_tool','file_change','file_search','web_search','user_message')"
    );
    const changed = db
      .query(
        "SELECT thread_id, updated_at, payload_json FROM orchestration_v2_projection_provider_threads WHERE driver='antigravity' AND updated_at>? ORDER BY updated_at, thread_id"
      )
      .all(since) as Row[];
    for (const entry of changed) {
      const native = name(
        row(json(entry['payload_json'])['nativeThreadRef'])['nativeId']
      );
      if (!native || typeof entry['thread_id'] !== 'string') continue;
      yield {
        session: `antigravity:${native}`,
        updated: String(entry['updated_at']),
        inputs: (items.all(entry['thread_id']) as Row[]).flatMap((item) => {
          const at = time(item['at']);
          return at === null
            ? []
            : [
                {
                  id: String(item['id']),
                  type: String(item['type']),
                  status: String(item['status']),
                  at,
                },
              ];
        }),
      };
    }
  } finally {
    db.close();
  }
}

function columns(db: Database, table: string): Set<string> {
  return new Set(
    (db.query(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map(
      (column) => column.name
    )
  );
}

const READERS: [tables: string[], read: (db: Database, emit: Emit) => void][] =
  [
    [['orchestration_v2_projection_threads', 'projection_projects'], threads],
    [['orchestration_v2_projection_provider_threads'], links],
    [['orchestration_v2_projection_runs'], turns],
    [['orchestration_v2_projection_checkpoints'], changes],
    [
      [
        'orchestration_v2_projection_threads',
        'orchestration_v2_projection_turn_items',
      ],
      faults,
    ],
  ];

export interface T3Reading {
  format: string | null;
  /** Tables a reader needed and did not find as it knows them. */
  missing: string[];
}

export function t3(file: string, emit: (fact: Fact) => void): T3Reading {
  const db = new Database(file, { readonly: true });
  try {
    db.exec('PRAGMA busy_timeout=10000; PRAGMA query_only=1');
    const missing = Object.entries(NEEDS)
      .filter(([table, needs]) => {
        const present = columns(db, table);
        return !needs.every((column) => present.has(column));
      })
      .map(([table]) => table);
    for (const [tables, read] of READERS)
      if (!tables.some((table) => missing.includes(table))) read(db, emit);
    return { format: formatOf(db), missing };
  } finally {
    db.close();
  }
}

function formatOf(db: Database): string | null {
  if (!columns(db, 'effect_sql_migrations').has('migration_id')) return null;
  const last = db
    .query('SELECT max(migration_id) AS id FROM effect_sql_migrations')
    .get() as { id: number | null };
  return last.id === null ? null : `migration-${last.id}`;
}
