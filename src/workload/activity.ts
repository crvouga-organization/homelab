import {
  buckets,
  clip,
  durations,
  highest,
  overlap,
  sustained,
  total,
  union,
  type Interval,
} from './intervals';
import {
  ACTIVE_GAP_MS,
  acting,
  inferring,
  type Request,
  type Scope,
  type Tool,
} from './load';
import { groupBy, Meter, share, sourcesOf, type Metric } from './metrics';
import { summarize, summarizeTime } from './statistics';

/** Who worked when, and how many at once. */
const MINUTE = 60_000;

/** The spells each session was at work: its requests and tool calls, joined
 * over the short gaps between them. */
export function activeSpans(
  requests: readonly Request[],
  tools: readonly Tool[]
): Map<string, Interval[]> {
  const points = new Map<string, Interval[]>();
  const add = (session: string, interval: Interval) => {
    const known = points.get(session);
    if (known) known.push(interval);
    else points.set(session, [interval]);
  };
  for (const request of requests)
    if (!request.turnTotal)
      add(request.session, inferring(request) ?? [request.end, request.end]);
  for (const tool of tools) add(tool.session, acting(tool));
  const spans = new Map<string, Interval[]>();
  for (const session of [...points.keys()].sort())
    spans.set(session, union(points.get(session)!, ACTIVE_GAP_MS));
  return spans;
}

interface Level {
  id: string;
  label: string;
  unit: string;
  intervals: Interval[];
  sources: string[];
  coverage: number | null;
  note?: string;
}

/** One kind of concurrency: over all time, over busy time, and its peaks. */
function concurrency(meter: Meter, span: Interval, level: Level): void {
  const { id, label, unit, sources, coverage, note } = level;
  const steps = overlap(clip(level.intervals, span));
  const held = durations(steps, span);
  const common = { unit, sources, coverage };
  meter.add({
    ...common,
    id,
    label,
    summary: level.intervals.length ? summarizeTime(held) : null,
    note: note ?? 'Time-weighted over the whole window, nights included.',
  });
  meter.add({
    ...common,
    id: `${id}.busy`,
    label: `${label}, while any`,
    summary: summarizeTime(held.filter(({ value }) => value > 0)),
    note: 'Time-weighted over the time with at least one.',
  });
  const perMinute = buckets(steps, span, MINUTE);
  for (const minutes of [5, 15, 60])
    meter.add({
      ...common,
      id: `${id}.sustained${minutes}m`,
      label: `${label}, highest ${minutes}-minute mean`,
      value: level.intervals.length ? sustained(perMinute, minutes) : null,
    });
}

const timedShare = (requests: readonly Request[]): number | null => {
  const calls = requests.filter(({ turnTotal }) => !turnTotal);
  return share(calls.filter((call) => inferring(call)).length, calls.length);
};

function dutyCycles(
  meter: Meter,
  scope: Scope,
  spans: Map<string, Interval[]>,
  sources: string[]
): void {
  const requests = groupBy(scope.requests, ({ session }) => session);
  const inference: number[] = [];
  const agent: number[] = [];
  for (const [session, active] of spans) {
    const length = total(active);
    if (!length) continue;
    const work = (requests.get(session) ?? []).flatMap((request) => {
      const interval = inferring(request);
      return interval ? [interval] : [];
    });
    if (work.length) inference.push(total(union(work)) / length);
    agent.push(length / (active.at(-1)![1] - active[0]![0]));
  }
  meter.add({
    id: 'duty.inference',
    label: 'Share of an agent’s active time spent in inference',
    unit: 'ratio',
    sources,
    summary: summarize(inference),
    coverage: share(inference.length, spans.size),
    note: 'One value for each session. The rest is tool time and gaps under 2 minutes.',
  });
  meter.add({
    id: 'duty.agent',
    label: 'Share of a session’s lifetime its agent was active',
    unit: 'ratio',
    sources,
    summary: summarize(agent),
    coverage: share(agent.length, spans.size),
  });
}

function fleetDuty(
  meter: Meter,
  span: Interval,
  agents: Interval[],
  inference: Interval[]
): void {
  const length = span[1] - span[0];
  for (const [id, label, intervals] of [
    ['duty.fleet.agents', 'Share of time with an active agent', agents],
    ['duty.fleet.inference', 'Share of time with a request', inference],
  ] as const)
    meter.add({
      id,
      label,
      unit: 'ratio',
      sources: [],
      value: intervals.length
        ? share(total(union(clip(intervals, span))), length)
        : null,
    });
}

function fanOut(
  meter: Meter,
  scope: Scope,
  spans: Map<string, Interval[]>
): void {
  const children = new Map<string, Map<string, Interval[]>>();
  const depths: number[] = [];
  for (const [session, active] of spans) {
    const about = scope.lineage.of(session);
    depths.push(about.depth);
    if (!about.parent) continue;
    // Parents are told apart by thread, so a resumed one is not two.
    const parent = scope.lineage.agentOf(about.parent);
    const child = scope.lineage.agentOf(session);
    if (parent === child) continue;
    const known = children.get(parent) ?? new Map<string, Interval[]>();
    known.set(child, [...(known.get(child) ?? []), ...active]);
    children.set(parent, known);
  }
  const sources = ['claude', 'codex', 'grok', 't3'];
  const peak = (parent: Map<string, Interval[]>) =>
    highest(overlap([...parent.values()].flatMap((active) => union(active))))
      .value;
  const parents = [...children.values()];
  meter.add({
    id: 'fanout.children',
    label: 'Sub-agents of a parent that has any',
    unit: 'agents',
    sources,
    summary: summarize(parents.map((parent) => parent.size)),
  });
  meter.add({
    id: 'fanout.simultaneous',
    label: 'Sub-agents of one parent active at once',
    unit: 'agents',
    sources,
    summary: summarize(parents.map(peak).filter((most) => most > 0)),
  });
  meter.add({
    id: 'delegation.depth',
    label: 'Delegation depth of a session (0: asked for directly)',
    unit: 'levels',
    sources,
    summary: summarize(depths),
  });
  meter.add({
    id: 'delegation.share',
    label: 'Share of sessions that are sub-agents',
    unit: 'ratio',
    sources,
    value: share(depths.filter((depth) => depth > 0).length, depths.length),
  });
}

/** How many requests began in each minute of the time any did. */
function arrivals(meter: Meter, scope: Scope, sources: string[]): void {
  const counts = new Map<number, number>();
  for (const { start } of scope.requests)
    if (start !== null) {
      const minute = Math.floor(start / MINUTE);
      counts.set(minute, (counts.get(minute) ?? 0) + 1);
    }
  meter.add({
    id: 'arrivals.minute',
    label: 'Requests started in a minute that had any',
    unit: 'requests/min',
    sources,
    summary: summarize([...counts.values()]),
    coverage: timedShare(scope.requests),
  });
}

function pauses(meter: Meter, scope: Scope, sources: string[]): void {
  const gaps: number[] = [];
  for (const requests of groupBy(
    scope.requests.filter((request) => inferring(request)),
    ({ session }) => session
  ).values()) {
    const joined = union(requests.map((request) => inferring(request)!));
    joined.slice(1).forEach(([start], index) => {
      gaps.push((start - joined[index]![1]) / 1000);
    });
  }
  meter.add({
    id: 'idle.between_requests',
    label: 'Pause between the requests of a session',
    unit: 's',
    sources,
    summary: summarize(gaps),
    note: 'Tool time, waiting and the user’s own time alike. Its KV cache is idle meanwhile.',
  });
  const waits = scope.store
    .all<{ wait: number }>(
      'SELECT (started-requested)/1000.0 AS wait FROM turn WHERE started IS NOT NULL AND requested>? AND requested<=? AND started>=requested',
      scope.window.from,
      scope.window.to
    )
    .map(({ wait }) => wait);
  meter.add({
    id: 'queue.turn',
    label: 'Wait of a requested turn before it started',
    unit: 's',
    basis: 'measured',
    sources: ['t3'],
    summary: summarize(waits),
    note: 'In T3 Code: mostly behind an earlier turn of the same thread.',
  });
  meter.add({
    id: 'queue.provider',
    label: 'Queueing at the provider',
    unit: 's',
    sources: [],
    note: 'No client records it. It is part of the time to the first token.',
  });
}

export interface Activity {
  metrics: Metric[];
  spans: Map<string, Interval[]>;
  /** Every request whose time is known. */
  inference: Interval[];
}

export function activity(scope: Scope): Activity {
  const meter = new Meter(scope.window.label);
  const { span, requests, tools, lineage } = scope;
  const spans = activeSpans(requests, tools);
  const inference = requests.flatMap((request) => {
    const interval = inferring(request);
    return interval ? [interval] : [];
  });
  const sources = sourcesOf(requests);
  const roots: Interval[] = [];
  const subagents: Interval[] = [];
  for (const [session, active] of spans)
    (lineage.of(session).depth ? subagents : roots).push(...active);
  const agents = { unit: 'agents', sources, coverage: 1 };
  concurrency(meter, span, {
    ...agents,
    id: 'agents.root',
    label: 'Active agents the user asked for',
    intervals: roots,
  });
  concurrency(meter, span, {
    ...agents,
    id: 'agents.sub',
    label: 'Active sub-agents',
    intervals: subagents,
  });
  concurrency(meter, span, {
    ...agents,
    id: 'agents.all',
    label: 'Active agents and sub-agents',
    intervals: [...roots, ...subagents],
  });
  concurrency(meter, span, {
    id: 'requests.simultaneous',
    label: 'Simultaneous inference requests',
    unit: 'requests',
    sources,
    intervals: inference,
    coverage: timedShare(requests),
    note: 'Requests whose start is unknown are not in it: divide by the coverage for an upper estimate.',
  });
  arrivals(meter, scope, sources);
  dutyCycles(meter, scope, spans, sources);
  fleetDuty(meter, span, [...roots, ...subagents], inference);
  fanOut(meter, scope, spans);
  pauses(meter, scope, sources);
  return { metrics: meter.metrics, spans, inference };
}
