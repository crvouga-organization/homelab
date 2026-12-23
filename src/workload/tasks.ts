import type { Activity } from './activity';
import { total, union } from './intervals';
import { tokensOf, type Scope } from './load';
import {
  groupBy,
  Meter,
  share,
  sourcesOf,
  sum,
  table,
  type Metric,
  type Table,
} from './metrics';
import { summarize } from './statistics';

/** How large the tasks are. A task is what one request of the user set off:
 * the thread or session it started in and everything delegated from there. No
 * model judges what a task was about: that would be a stage of its own. */
interface Task {
  requests: number;
  tokens: number;
  output: number;
  tools: number;
  sessions: Set<string>;
  subagents: Set<string>;
  read: Set<string>;
  changed: Set<string>;
  packages: Set<string>;
  added: number;
  removed: number;
  turns: number;
  faults: number;
  compactions: number;
  pulls: Set<string>;
  first: number;
  last: number;
  active: number;
}

const empty = (): Task => ({
  requests: 0,
  tokens: 0,
  output: 0,
  tools: 0,
  sessions: new Set(),
  subagents: new Set(),
  read: new Set(),
  changed: new Set(),
  packages: new Set(),
  added: 0,
  removed: 0,
  turns: 0,
  faults: 0,
  compactions: 0,
  pulls: new Set(),
  first: Infinity,
  last: 0,
  active: 0,
});

/** Tasks whose newest turn in the window was completed. */
export function completedTasks(scope: Scope): Set<string> {
  const last = new Map<string, string>();
  for (const { thread, status } of scope.store.each<{
    thread: string;
    status: string;
  }>(
    'SELECT thread, status FROM turn WHERE requested>? AND requested<=? ORDER BY requested, key',
    scope.window.from,
    scope.window.to
  ))
    if (scope.lineage.rootOf(thread) === thread) last.set(thread, status);
  return new Set(
    [...last].flatMap(([thread, status]) =>
      status === 'completed' ? [thread] : []
    )
  );
}

type Of = (owner: string) => Task;

function fromFacts(scope: Scope, of: Of): void {
  const { store, window } = scope;
  const range = [window.from, window.to] as const;
  for (const row of store.each<{
    session: string;
    file: string;
    package: string;
    changed: number;
  }>(
    'SELECT session, file, package, changed FROM touch WHERE at>? AND at<=? ORDER BY key',
    ...range
  )) {
    const task = of(row.session);
    if (row.changed) {
      task.changed.add(row.file);
      task.packages.add(row.package);
    } else task.read.add(row.file);
  }
  for (const [name, column, at] of [
    ['turns', 'thread', 'turn WHERE requested'],
    ['compactions', 'session', 'compaction WHERE at'],
    ['faults', 'session', 'fault WHERE session IS NOT NULL AND at'],
  ] as const)
    for (const { owner, n } of store.each<{ owner: string; n: number }>(
      `SELECT ${column} AS owner, count(*) AS n FROM ${at} BETWEEN ? AND ? GROUP BY 1 ORDER BY 1`,
      window.from + 1,
      window.to
    ))
      of(owner)[name] += n;
  for (const { owner, pull } of store.each<{ owner: string; pull: string }>(
    'SELECT owner, pull FROM pullLink ORDER BY key'
  ))
    of(owner).pulls.add(pull);
}

/** The tasks at work within the window. */
function begun(scope: Scope, activity: Activity): Map<string, Task> {
  const tasks = new Map<string, Task>();
  const { lineage } = scope;
  for (const [session, spans] of activity.spans) {
    const root = lineage.rootOf(session);
    const task = tasks.get(root) ?? empty();
    tasks.set(root, task);
    task.sessions.add(session);
    if (lineage.of(session).depth) task.subagents.add(lineage.agentOf(session));
    task.first = Math.min(task.first, spans[0]![0]);
    task.last = Math.max(task.last, spans.at(-1)![1]);
  }
  return tasks;
}

function fromCalls(scope: Scope, of: Of): void {
  for (const request of scope.requests) {
    const task = of(request.session);
    task.requests += request.calls;
    task.output += request.output ?? 0;
    task.tokens += tokensOf(request);
  }
  for (const tool of scope.tools) {
    const task = of(tool.session);
    task.tools++;
    task.added += tool.added ?? 0;
    task.removed += tool.removed ?? 0;
  }
}

function gather(scope: Scope, activity: Activity): Map<string, Task> {
  const tasks = begun(scope, activity);
  const spare = empty();
  const of: Of = (owner) => tasks.get(scope.lineage.rootOf(owner)) ?? spare;
  fromCalls(scope, of);
  fromFacts(scope, of);
  for (const task of tasks.values())
    task.active = total(
      union([...task.sessions].flatMap((key) => activity.spans.get(key) ?? []))
    );
  return tasks;
}

interface Measure {
  id: string;
  label: string;
  unit: string;
  of: (task: Task) => number;
  /** Counts only tasks that have any, of the sources that record it. */
  some?: string[];
  note?: string;
}

const FILES = ['claude', 'codex'];
const MEASURES: Measure[] = [
  {
    id: 'requests',
    label: 'Requests of a task',
    unit: 'requests',
    of: (task) => task.requests,
  },
  {
    id: 'tokens',
    label: 'Tokens of a task, cached included',
    unit: 'tokens',
    of: (task) => task.tokens,
  },
  {
    id: 'tools',
    label: 'Tool calls of a task',
    unit: 'calls',
    of: (task) => task.tools,
  },
  {
    id: 'turns',
    label: 'Turns of a task',
    unit: 'turns',
    of: (task) => task.turns,
  },
  {
    id: 'subagents',
    label: 'Sub-agents of a task',
    unit: 'agents',
    of: (task) => task.subagents.size,
  },
  {
    id: 'files_read',
    label: 'Files inspected by a task that inspected any',
    unit: 'files',
    of: (task) => task.read.size,
    some: FILES,
    note: 'Files opened with a tool that names them; a shell pipeline shows only some.',
  },
  {
    id: 'files_changed',
    label: 'Files changed by a task that changed any',
    unit: 'files',
    of: (task) => task.changed.size,
    some: FILES,
    note: 'With an editing tool. Grok and Antigravity do not say which file.',
  },
  {
    id: 'packages',
    label: 'Packages changed by a task that changed any',
    unit: 'packages',
    of: (task) => task.packages.size,
    some: FILES,
    note: 'A directory under packages, apps, services and the like, or the top-level one.',
  },
  {
    id: 'lines',
    label: 'Lines added and removed by a task that edited any',
    unit: 'lines',
    of: (task) => task.added + task.removed,
    some: FILES,
  },
  {
    id: 'faults',
    label: 'Provider errors in a task',
    unit: 'errors',
    of: (task) => task.faults,
  },
  {
    id: 'compactions',
    label: 'Compactions in a task',
    unit: 'compactions',
    of: (task) => task.compactions,
  },
  {
    id: 'pulls',
    label: 'Pull requests of a task',
    unit: 'pull requests',
    of: (task) => task.pulls.size,
  },
  {
    id: 'active',
    label: 'Time a task was worked on',
    unit: 'h',
    of: (task) => task.active / 3.6e6,
  },
  {
    id: 'elapsed',
    label: 'Time from a task’s first to its last activity',
    unit: 'h',
    of: (task) => (task.last - task.first) / 3.6e6,
  },
];

/** What GitHub says of the pull requests merged in the window. */
function pullSizes(meter: Meter, scope: Scope): void {
  const rows = scope.store.all<{
    files: number | null;
    added: number | null;
    removed: number | null;
    hours: number | null;
  }>(
    "SELECT files, added, removed, (merged-created)/3.6e6 AS hours FROM pull WHERE state='merged' AND merged>? AND merged<=? ORDER BY key",
    scope.window.from,
    scope.window.to
  );
  const add = (id: string, label: string, unit: string, values: number[]) => {
    meter.add({
      id: `pull.${id}`,
      label,
      unit,
      basis: 'measured',
      sources: ['github', 't3'],
      coverage: share(values.length, rows.length),
      summary: summarize(values),
    });
  };
  const known = <T>(values: (T | null)[]) =>
    values.filter((value): value is T => value !== null);
  add(
    'files',
    'Files of a merged pull request',
    'files',
    known(rows.map(({ files }) => files))
  );
  add(
    'lines',
    'Lines added and removed by a merged pull request',
    'lines',
    known(
      rows.map(({ added, removed }) =>
        added === null ? null : added + (removed ?? 0)
      )
    )
  );
  add(
    'hours',
    'Time from opening to merging a pull request',
    'h',
    known(rows.map(({ hours }) => hours))
  );
}

function checks(meter: Meter, scope: Scope): Table {
  const rows = scope.store.all<{ state: string; checks: string; n: number }>(
    'SELECT state, checks, count(*) AS n FROM pull WHERE ifnull(merged,ifnull(closed,ifnull(created,synced))) BETWEEN ? AND ? GROUP BY 1,2 ORDER BY 1,2',
    scope.window.from + 1,
    scope.window.to
  );
  const of = (check: string) =>
    sum(rows.filter(({ checks }) => checks === check).map(({ n }) => n));
  const [passing, failing] = [of('passing'), of('failing')];
  const sources = ['t3', 'github'];
  meter.add({
    id: 'ci.pass_rate',
    label: 'Pull requests whose last commit passed its checks',
    unit: 'ratio',
    basis: 'measured',
    sources,
    value: share(passing, passing + failing),
    coverage: share(passing + failing, sum(rows.map(({ n }) => n))),
    note: 'Of those with a final outcome. Earlier failures of the same pull request are not kept.',
  });
  return table({
    id: 'pulls',
    title: 'Pull requests by state and checks',
    window: scope.window.label,
    basis: 'measured',
    sources,
    columns: ['State', 'Checks', 'Pull requests'],
    rows: rows.map(({ state, checks, n }) => [state, checks, n]),
  });
}

/** Closed bands over counts, so two reports can be compared. */
const BANDS = [
  ['small', 'up to 25 requests', 25],
  ['medium', 'up to 150 requests', 150],
  ['large', 'up to 600 requests', 600],
  ['very large', 'more', Infinity],
] as const;

export function tasks(
  scope: Scope,
  activity: Activity
): { metrics: Metric[]; tables: Table[] } {
  const meter = new Meter(scope.window.label);
  const all = [...gather(scope, activity).values()];
  const sources = [...new Set([...sourcesOf(scope.requests), 't3'])].sort();
  meter.add({
    id: 'tasks.count',
    label: 'Tasks worked on',
    unit: 'tasks',
    sources,
    value: all.length,
  });
  meter.add({
    id: 'tasks.completed',
    label: 'Tasks whose last turn completed',
    unit: 'tasks',
    sources: ['t3'],
    value: completedTasks(scope).size,
    note: 'Only tasks of T3 Code say so.',
  });
  for (const { id, label, unit, of, some, note } of MEASURES) {
    const values = all.map(of).filter((value) => !some || value > 0);
    meter.add({
      id: `task.${id}`,
      label,
      unit,
      sources: some ?? sources,
      summary: summarize(values),
      ...(some ? { coverage: share(values.length, all.length) } : {}),
      ...(note ? { note } : {}),
    });
  }
  pullSizes(meter, scope);
  const bands = groupBy(
    all,
    ({ requests }) => BANDS.find(([, , most]) => requests <= most)![0]
  );
  const median = (tasks: Task[], of: (task: Task) => number) =>
    summarize(tasks.map(of))?.median ?? null;
  return {
    metrics: meter.metrics,
    tables: [
      table({
        id: 'task_size',
        title: 'Tasks by size',
        window: scope.window.label,
        sources,
        columns: [
          'Size',
          'Requests',
          'Tasks',
          'Share of all tokens',
          'Median tool calls',
          'Median files changed, where any',
          'Median sub-agents',
          'Median active hours',
        ],
        rows: BANDS.flatMap(([name, range]) => {
          const group = bands.get(name) ?? [];
          return [
            [
              name,
              range,
              group.length,
              share(
                sum(group.map(({ tokens }) => tokens)),
                sum(all.map(({ tokens }) => tokens))
              ),
              median(group, (task) => task.tools),
              median(
                group.filter(({ changed }) => changed.size),
                (task) => task.changed.size
              ),
              median(group, (task) => task.subagents.size),
              median(group, (task) => task.active / 3.6e6),
            ],
          ];
        }),
      }),
      checks(meter, scope),
    ],
  };
}
