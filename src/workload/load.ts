import type { Interval } from './intervals';
import type { Category, Source } from './schema';
import type { WorkloadStore } from './store';

/** What the analysis reads: the window's requests and tool calls, and who
 * started whom. Everything is ordered by its key or instant, so the same
 * store gives the same arrays.
 */

/** Work further apart than this is two spells of an agent, not one. */
export const ACTIVE_GAP_MS = 120_000;
/** A start that was derived and lies further back than this is not used: the
 * input before it was answered by something the history does not hold. The
 * share left out is reported. */
export const LONGEST_DERIVED_MS = 600_000;
/** A tool call longer than this ran in the background, or its end was written
 * long after it: it does not show that its agent was at work. */
export const LONGEST_TOOL_MS = 1_800_000;
/** Antigravity's tool ends are when T3 last wrote the item. It writes them
 * again when a paused conversation goes on, so a later end is unknown. */
const LONGEST_WRITTEN_MS = 120_000;

export interface Window {
  label: string;
  from: number;
  to: number;
  /** Where the retained history begins, within the window. */
  observedFrom: number;
}

export interface Request {
  session: string;
  machine: string;
  source: Source;
  model: string;
  effort: string | null;
  start: number | null;
  first: number | null;
  end: number;
  observed: boolean;
  calls: number;
  /** Tokens of a whole turn, for a source that reports no requests. */
  turnTotal: boolean;
  uncached: number | null;
  cached: number | null;
  cacheWrite: number | null;
  output: number | null;
  reasoning: number | null;
  context: number | null;
  cost: number | null;
}

export interface Tool {
  session: string;
  machine: string;
  source: Source;
  name: string;
  category: Category;
  start: number;
  end: number | null;
  failed: boolean | null;
  added: number | null;
  removed: number | null;
}

export interface Session {
  key: string;
  source: Source;
  machine: string;
  project: string;
  parent: string | null;
  depth: number;
  /** The task: the first thread or session of the chain that led here. */
  root: string;
}

const DAY = 86_400_000;

export function parseWindow(label: string): number | null {
  if (label === 'lifetime') return null;
  const found = /^(\d{1,4})([hd])$/.exec(label);
  if (!found || Number(found[1]) === 0) throw new Error('WORKLOAD_WINDOW');
  return Number(found[1]) * (found[2] === 'h' ? 3_600_000 : DAY);
}

/** The instant reports are as of: when the newest completed ingestion
 * started. The clock never enters a report, so one made again is the same. */
export function asOf(store: WorkloadStore): number {
  const [row] = store.all<{ at: number | null }>(
    'SELECT max(started) AS at FROM run WHERE ended IS NOT NULL'
  );
  if (!row?.at) throw new Error('WORKLOAD_EMPTY');
  return row.at;
}

export function windowOf(
  store: WorkloadStore,
  label: string,
  to: number
): Window {
  const length = parseWindow(label);
  // An implausible start does not stretch the history.
  const [row] = store.all<{ at: number | null }>(
    `SELECT min(CASE WHEN startBasis='derived' AND "end"-start>? THEN "end" ELSE sort END) AS at FROM request`,
    LONGEST_DERIVED_MS
  );
  const earliest = row?.at ?? to;
  // Before the first request, so that it is within the window.
  const from = length === null ? earliest - 1 : to - length;
  return {
    label,
    from,
    to,
    observedFrom: Math.min(to, Math.max(from, earliest)),
  };
}

type Row = Record<string, string | number | null>;

/** A client that copies a conversation copies its usage records with it. The
 * same provider, instant and token counts under two sessions are one
 * request. */
export class Copies {
  private readonly seen = new Map<string, string>();
  /** Whether this is a second record of a request of another session. */
  has(row: Row): boolean {
    // Without its tokens nothing tells a copy from another request.
    if (!row['output'] || !row['context'] || row['uncached'] === null)
      return false;
    const key = ['source', 'end', 'uncached', 'cached', 'context', 'output']
      .map((name) => row[name])
      .join();
    const session = String(row['session']);
    const first = this.seen.get(key);
    if (first === undefined) this.seen.set(key, session);
    return first !== undefined && first !== session;
  }
}

export function loadRequests(store: WorkloadStore, window: Window): Request[] {
  const found: Request[] = [];
  const copies = new Copies();
  for (const row of store.each<Row>(
    'SELECT * FROM request WHERE "end">? AND "end"<=? ORDER BY "end", key',
    window.from,
    window.to
  )) {
    if (copies.has(row)) continue;
    found.push({
      session: row['session'] as string,
      machine: row['machine'] as string,
      source: row['source'] as Source,
      model: (row['model'] as string | null) ?? 'unknown',
      effort: row['effort'] as string | null,
      start: row['start'] as number | null,
      first: row['first'] as number | null,
      end: row['end'] as number,
      observed: row['startBasis'] === 'observed',
      calls: row['calls'] as number,
      turnTotal: String(row['key']).startsWith('grok:turn:'),
      uncached: row['uncached'] as number | null,
      cached: row['cached'] as number | null,
      cacheWrite: row['cacheWrite'] as number | null,
      output: row['output'] as number | null,
      reasoning: row['reasoning'] as number | null,
      context: row['context'] as number | null,
      cost: row['cost'] as number | null,
    });
  }
  return found;
}

export function loadTools(store: WorkloadStore, window: Window): Tool[] {
  const found: Tool[] = [];
  for (const row of store.each<Row>(
    'SELECT * FROM tool WHERE start>? AND start<=? ORDER BY start, key',
    window.from,
    window.to
  ))
    found.push({
      session: row['session'] as string,
      machine: row['machine'] as string,
      source: row['source'] as Source,
      name: row['name'] as string,
      category: row['category'] as Category,
      start: row['start'] as number,
      end: endOf(row),
      failed: row['failed'] === null ? null : row['failed'] === 1,
      added: row['added'] as number | null,
      removed: row['removed'] as number | null,
    });
  return found;
}

/** When a model was working on a request, if that is known well enough. */
export function inferring(request: Request): Interval | null {
  if (request.turnTotal || request.start === null) return null;
  const length = request.end - request.start;
  if (length <= 0) return null;
  if (!request.observed && length > LONGEST_DERIVED_MS) return null;
  return [request.start, request.end];
}

/** All of a request's tokens: a volume, not a context. */
export const tokensOf = (request: Request): number =>
  (request.uncached ?? 0) +
  (request.cached ?? 0) +
  (request.cacheWrite ?? 0) +
  (request.output ?? 0);

function endOf(row: Row): number | null {
  const end = row['end'] as number | null;
  const rewritten =
    row['source'] === 'antigravity' &&
    (end ?? 0) - (row['start'] as number) > LONGEST_WRITTEN_MS;
  return rewritten ? null : end;
}

/** When a tool call kept its agent at work. Waiting for a clock, a check or
 * another agent does not. */
export function acting(tool: Tool): Interval {
  const end = tool.end ?? tool.start;
  const waits = tool.category === 'wait' || tool.category === 'delegate';
  const known = !waits && end - tool.start <= LONGEST_TOOL_MS;
  return [tool.start, known ? end : tool.start];
}

/** Everything one window's analysis reads. */
export interface Scope {
  store: WorkloadStore;
  lineage: Lineage;
  window: Window;
  /** The part of the window the history covers. */
  span: Interval;
  requests: Request[];
  tools: Tool[];
}

export function scopeOf(
  store: WorkloadStore,
  lineage: Lineage,
  window: Window
): Scope {
  return {
    store,
    lineage,
    window,
    span: [window.observedFrom, window.to],
    requests: loadRequests(store, window),
    tools: loadTools(store, window),
  };
}

/** The same scope over a shorter window that ends with it. */
export function narrow(scope: Scope, window: Window): Scope {
  return {
    ...scope,
    window,
    span: [window.observedFrom, window.to],
    requests: scope.requests.filter(({ end }) => end > window.from),
    tools: scope.tools.filter(({ start }) => start > window.from),
  };
}

interface Thread {
  parent: string | null;
  project: string | null;
}

/** Joins what providers say about their sub-agents with what T3 says about
 * the threads it started, into one tree. */
export class Lineage {
  readonly sessions = new Map<string, Session>();
  private readonly threads = new Map<string, Thread>();
  private readonly threadOf = new Map<string, string>();
  private readonly parents = new Map<string, string>();

  constructor(store: WorkloadStore) {
    for (const row of store.each<Row>('SELECT * FROM thread ORDER BY key'))
      this.threads.set(row['key'] as string, {
        parent:
          row['relation'] === 'subagent' ? (row['parent'] as string) : null,
        project: row['project'] as string | null,
      });
    for (const row of store.each<Row>(
      'SELECT session, thread FROM link ORDER BY thread DESC, session'
    ))
      this.threadOf.set(row['session'] as string, row['thread'] as string);
    for (const row of store.each<Row>(
      'SELECT s.key AS key, coalesce(t.session, s.parent) AS parent FROM session s LEFT JOIN tool t ON t.key=s.parentTool WHERE s.parent IS NOT NULL'
    ))
      if (row['parent'] !== row['key'])
        this.parents.set(row['key'] as string, row['parent'] as string);
    for (const row of store.each<Row>('SELECT * FROM session ORDER BY key')) {
      const key = row['key'] as string;
      const { depth, root, project } = this.climb(key);
      this.sessions.set(key, {
        key,
        source: row['source'] as Source,
        machine: row['machine'] as string,
        project: project ?? (row['project'] as string | null) ?? 'unknown',
        parent: this.parents.get(key) ?? this.threadParent(key),
        depth,
        root,
      });
    }
  }

  private threadParent(session: string): string | null {
    const thread = this.threadOf.get(session);
    return thread ? (this.threads.get(thread)?.parent ?? null) : null;
  }

  /** The task a thread or session belongs to. */
  rootOf(key: string): string {
    return this.sessions.get(key)?.root ?? this.climb(key).root;
  }

  /** The agent a session is one spell of: its T3 thread, or itself. */
  agentOf(session: string): string {
    return this.threadOf.get(session) ?? session;
  }

  /** Follows a session to its task. A chain that loops ends where it does. */
  private climb(session: string) {
    const seen = new Set<string>();
    let node = session;
    let depth = 0;
    let project: string | null = null;
    while (!seen.has(node)) {
      seen.add(node);
      const parent = this.parents.get(node);
      const thread = this.threadOf.get(node);
      if (parent) {
        node = parent;
        depth++;
      } else if (thread) node = thread;
      else {
        const about = this.threads.get(node);
        project ??= about?.project ?? null;
        if (!about?.parent) break;
        node = about.parent;
        depth++;
      }
    }
    return { depth, root: node, project };
  }

  of(session: string): Session {
    const found = this.sessions.get(session);
    if (found) return found;
    const source = session.split(':')[0] as Source;
    const { depth, root, project } = this.climb(session);
    const added: Session = {
      key: session,
      source,
      machine: 'unknown',
      project: project ?? 'unknown',
      parent: null,
      depth,
      root,
    };
    this.sessions.set(session, added);
    return added;
  }
}
