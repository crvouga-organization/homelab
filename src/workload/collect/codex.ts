import { basename } from 'node:path';
import type { FactOf, FaultKind } from '../schema';
import type { Emit, Format } from './files';
import {
  count,
  digest,
  known,
  list,
  location,
  name,
  project,
  row,
  text,
  time,
  toolCategory,
} from './names';

/** Codex rollouts: `sessions/YYYY/MM/DD/rollout-*.jsonl`, moved to
 * `archived_sessions` unchanged.
 *
 * A `token_usage_record` is one request, named by the provider's response
 * ID. A fork copies its parent's records with new timestamps but the same
 * IDs, so the store counts each once and leaves it to the earliest copy. A
 * rollout from before those records has only `token_count` snapshots: each
 * step of the cumulative counter is one request, and a fork's copies, which
 * arrive in one burst, are left out. The cumulative counter itself is never
 * read as a size: `last_token_usage` is the request.
 */
interface State {
  session: string;
  meta: boolean;
  parent: string | null;
  started: number | null;
  ended: number | null;
  project: string | null;
  version: string | null;
  model: string | null;
  effort: string | null;
  /** The last input a model could answer. */
  input: number | null;
  /** The first item the model streamed since that input. */
  first: number | null;
  /** The rollout has `token_usage_record`s. */
  ledger: boolean;
  /** The last cumulative total, for a rollout without them. */
  total: number;
  /** While a fork's copied history is still arriving: its last instant. */
  copying: number | null;
  account: string;
}

const COPY_GAP_MS = 1000;
const WANTED = new Set([
  'session_meta/',
  'turn_context/',
  'token_usage_record/',
  'event_msg/token_count',
  'event_msg/task_started',
  'event_msg/task_complete',
  'event_msg/turn_aborted',
  'event_msg/item_completed',
  'event_msg/error',
  'event_msg/stream_error',
  'event_msg/user_message',
  'response_item/function_call_output',
  'response_item/custom_tool_call_output',
]);

type Line = Record<string, unknown>;
type Reader = (payload: Line, at: number, state: State, emit: Emit) => void;

function usageOf(value: unknown) {
  const usage = row(value);
  const input = count(usage['input_tokens']);
  const cached = Math.min(input, count(usage['cached_input_tokens']));
  const cacheWrite = Math.min(
    input - cached,
    count(usage['cache_write_input_tokens'])
  );
  return {
    uncached: input - cached - cacheWrite,
    cached,
    cacheWrite,
    output: count(usage['output_tokens']),
    reasoning: known(usage['reasoning_output_tokens']),
    context: input,
  };
}

/** The request that ended now, answering the last input. */
function request(
  key: string,
  usage: unknown,
  at: number,
  state: State
): FactOf<'request'> {
  const start = state.input === null ? null : Math.min(state.input, at);
  const first =
    state.first !== null && start !== null && state.first >= start
      ? Math.min(state.first, at)
      : null;
  state.input = at;
  state.first = null;
  return {
    kind: 'request',
    key,
    session: state.session,
    source: 'codex',
    model: state.model,
    effort: state.effort,
    start,
    startBasis: start === null ? null : 'derived',
    first,
    end: at,
    calls: 1,
    ...usageOf(usage),
    cost: null,
  };
}

/** Whether a record is one a fork copied from its parent. */
function copied(at: number, state: State): boolean {
  if (state.copying === null) return false;
  if (at - state.copying < COPY_GAP_MS) {
    state.copying = at;
    return true;
  }
  state.copying = null;
  return false;
}

/** Windows Codex reports as used up, one fact for each window of an account:
 * accounts differ in when theirs end. */
function full(limits: unknown, at: number, state: State, emit: Emit): void {
  for (const name of ['primary', 'secondary']) {
    const window = row(row(limits)[name]);
    const used = known(window['used_percent']);
    const resets = known(window['resets_at']);
    if (used === null || used < 100 || resets === null) continue;
    const until = resets * 1000;
    if (until <= at) continue;
    const length = known(window['window_minutes']);
    emit({
      ...faultFact('limit_reached', at, state, until),
      key: `codex:limit:${digest(`${length}|${Math.round(resets / 600)}`)}`,
    });
  }
}

function snapshot(payload: Line, at: number, state: State, emit: Emit): void {
  const info = row(payload['info']);
  const limited = row(payload['rate_limits'])['rate_limit_reached_type'];
  if (text(limited))
    emit(faultFact('rate_limit', at, state, resetOf(payload['rate_limits'])));
  full(payload['rate_limits'], at, state, emit);
  readings(payload['rate_limits'], at, state, emit);
  const total = count(row(info['total_token_usage'])['total_tokens']);
  const last = usageOf(info['last_token_usage']);
  const copy = copied(at, state);
  const repeated = total === state.total;
  state.total = total;
  if (state.ledger || copy || repeated || last.context + last.output === 0)
    return;
  const key = `codex:${digest(`${state.session}|${total}|${last.context}|${last.output}`)}`;
  emit(request(key, info['last_token_usage'], at, state));
}

function readings(
  limits: unknown,
  at: number,
  state: State,
  emit: Emit
): void {
  for (const name of ['primary', 'secondary']) {
    const window = row(row(limits)[name]);
    const used = known(window['used_percent']);
    const length = known(window['window_minutes']);
    if (used === null || length === null || length <= 0) continue;
    const resets = known(window['resets_at']);
    emit({
      kind: 'limit',
      key: `codex:${state.account}:${length}:${Math.floor(at / 60_000)}`,
      source: 'codex',
      account: state.account,
      at,
      share: used,
      windowMinutes: length,
      resets: resets === null ? null : resets * 1000,
    });
  }
}

function resetOf(limits: unknown): number | null {
  const resets = ['primary', 'secondary']
    .map((window) => known(row(row(limits)[window])['resets_at']))
    .filter((value) => value !== null);
  return resets.length ? Math.max(...resets) * 1000 : null;
}

function faultFact(
  kind: FaultKind,
  at: number,
  state: State,
  until: number | null = null
): FactOf<'fault'> {
  return {
    kind: 'fault',
    key: `codex:${digest(`${state.session}|${kind}|${Math.floor(at / 60_000)}`)}`,
    session: state.session,
    source: 'codex',
    at,
    fault: kind,
    retry: false,
    until,
  };
}

const ITEMS: Record<string, (item: Line) => string> = {
  CommandExecution: () => 'exec_command',
  FileChange: () => 'apply_patch',
  ImageView: () => 'view_image',
  McpToolCall: (item) =>
    `mcp__${name(item['server']) ?? 'server'}__${name(item['tool']) ?? 'tool'}`,
  CollabAgentToolCall: (item) => `collab_${name(item['tool']) ?? 'agent'}`,
  Extension: (item) => name(item['kind']) ?? 'extension',
  WebSearch: () => 'web_search',
};

function category(tool: string, item: Line) {
  if (item['type'] === 'CollabAgentToolCall' && item['tool'] === 'wait')
    return 'wait' as const;
  if (tool !== 'exec_command') return toolCategory(tool);
  // `[shell, flag, script]`: the script is the command.
  const words = list(item['command']).filter(
    (word) => typeof word === 'string'
  );
  return toolCategory('exec_command', words.at(-1));
}

function lines(item: Line) {
  if (item['type'] !== 'FileChange') return { added: null, removed: null };
  let added = 0;
  let removed = 0;
  for (const value of Object.values(row(item['changes']))) {
    const change = row(value);
    const diff = (text(change['unified_diff']) ?? '').split('\n');
    added += diff.filter((line) => /^\+(?!\+\+ )/.test(line)).length;
    removed += diff.filter((line) => /^-(?!-- )/.test(line)).length;
    const content = text(change['content']);
    if (change['type'] === 'add' && content)
      added += content.split('\n').length;
  }
  return { added, removed };
}

function touches(item: Line, at: number, state: State, emit: Emit): void {
  const changed = item['type'] === 'FileChange';
  const paths = changed
    ? Object.keys(row(item['changes']))
    : item['type'] === 'CommandExecution'
      ? list(item['parsed_cmd']).flatMap((command) => {
          const path = text(row(command)['path']);
          return row(command)['type'] === 'read' && path ? [path] : [];
        })
      : [];
  for (const path of paths) {
    const place = location(path);
    emit({
      kind: 'touch',
      key: digest(`${state.session}|${place.file}|${changed}`),
      session: state.session,
      at,
      ...place,
      changed,
    });
  }
}

function compaction(
  payload: Line,
  at: number,
  state: State
): FactOf<'compaction'> {
  const start = known(payload['started_at_ms']);
  return {
    kind: 'compaction',
    key: `codex:${digest(text(row(payload['item'])['id']) ?? `${state.session}|${at}`)}`,
    session: state.session,
    source: 'codex',
    at,
    before: null,
    after: null,
    duration: start === null ? null : Math.max(0, at - start),
  };
}

/** An item the model produced, a tool that ran or an input that arrived. */
const item: Reader = (payload, stamp, state, emit) => {
  const body = row(payload['item']);
  const type = text(body['type']) ?? '';
  const end = known(payload['completed_at_ms']) ?? stamp;
  const start = Math.min(known(payload['started_at_ms']) ?? end, end);
  if (type === 'UserMessage') state.input = Math.max(state.input ?? 0, end);
  else if (type === 'ContextCompaction') emit(compaction(payload, end, state));
  else {
    state.first ??= start;
    ran(payload, [start, end], state, emit);
  }
};

function ran(
  payload: Line,
  [start, end]: [number, number],
  state: State,
  emit: Emit
): void {
  const body = row(payload['item']);
  const id = name(body['id']);
  const tool = ITEMS[text(body['type']) ?? '']?.(body).slice(0, 100);
  if (!tool || !id) return;
  emit({
    kind: 'tool',
    key: `codex:${id}`,
    session: state.session,
    source: 'codex',
    name: tool,
    category: category(tool, body),
    start,
    startBasis: payload['started_at_ms'] === undefined ? 'derived' : 'observed',
    end,
    failed:
      body['status'] === 'failed' || row(body['result'])['isError'] === true,
    ...lines(body),
  });
  touches(body, start, state, emit);
}

const answered: Reader = (_payload, at, state) => {
  state.input = Math.max(state.input ?? 0, at);
  state.first = null;
};

const ended =
  (status: string): Reader =>
  (payload, at, state, emit) => {
    const id = name(payload['turn_id']);
    const start = known(payload['started_at']);
    if (!id) return;
    const started = start === null ? null : start * 1000;
    emit({
      kind: 'turn',
      key: `codex:${id}`,
      thread: state.session,
      source: 'codex',
      requested: started ?? at,
      started,
      ended: at,
      status,
      model: state.model,
      firstTokenMs: known(payload['time_to_first_token_ms']),
    });
    if (status === 'interrupted') emit(faultFact('aborted', at, state));
  };

const failed: Reader = (payload, at, state, emit) => {
  const told = JSON.stringify(payload['codex_error_info'] ?? '');
  const kind: FaultKind = /usage_limit|rate_limit/i.test(told)
    ? 'rate_limit'
    : /overload/i.test(told)
      ? 'overloaded'
      : /connection|stream/i.test(told)
        ? 'network'
        : 'other';
  emit(faultFact(kind, at, state));
};

const meta: Reader = (payload, at, state) => {
  // Only the first describes this rollout: a fork repeats its ancestors'.
  if (state.meta) return;
  state.meta = true;
  const id = name(payload['id']) ?? name(payload['session_id']);
  if (id) state.session = `codex:${id}`;
  state.project = project(payload['cwd']);
  state.version = name(payload['cli_version']);
  const spawn = row(row(row(payload['source'])['subagent'])['thread_spawn']);
  const parent =
    name(spawn['parent_thread_id']) ?? name(payload['parent_thread_id']);
  if (parent) state.parent = `codex:${parent}`;
  if (parent || payload['forked_from_id']) state.copying = at;
};

const READERS: Record<string, Reader> = {
  'session_meta/': meta,
  'turn_context/': (payload, _at, state) => {
    state.model = name(payload['model']) ?? state.model;
    state.effort = name(payload['effort']) ?? state.effort;
  },
  'token_usage_record/': (payload, at, state, emit) => {
    const id = text(payload['response_id']);
    if (!id) return;
    state.ledger = true;
    const key = `codex:${digest(id)}`;
    emit({
      ...request(key, payload['usage'], at, state),
      model: name(payload['model']) ?? state.model,
    });
  },
  'event_msg/token_count': snapshot,
  'event_msg/task_started': answered,
  'event_msg/user_message': answered,
  'event_msg/task_complete': ended('completed'),
  'event_msg/turn_aborted': ended('interrupted'),
  'event_msg/item_completed': item,
  'event_msg/error': failed,
  'event_msg/stream_error': failed,
  'response_item/function_call_output': answered,
  'response_item/custom_tool_call_output': answered,
};

export const codex: Format<State> = {
  source: 'codex',
  initial: (file) => ({
    session: `codex:${basename(file, '.jsonl').slice(-36)}`,
    meta: false,
    parent: null,
    started: null,
    ended: null,
    project: null,
    version: null,
    model: null,
    effort: null,
    input: null,
    first: null,
    ledger: false,
    total: 0,
    copying: null,
    account: digest(
      /\/\.codex-accounts\/([^/]+)\//.exec(file)?.[1] ?? 'default'
    ),
  }),
  wants: (head) => {
    const outer = /"type":"(\w+)","payload":\{(?:"type":"(\w+)")?/.exec(head);
    return !outer || WANTED.has(`${outer[1]}/${outer[2] ?? ''}`);
  },
  read: (value, state, emit) => {
    const line = row(value);
    const at = time(line['timestamp']);
    const payload = row(line['payload']);
    const outer = text(line['type']) ?? '';
    const inner = /^(?:event_msg|response_item)$/.test(outer)
      ? (text(payload['type']) ?? '')
      : '';
    const reader = READERS[`${outer}/${inner}`];
    if (at === null || !reader) return;
    state.started = Math.min(state.started ?? at, at);
    state.ended = Math.max(state.ended ?? at, at);
    reader(payload, at, state, emit);
  },
  flush: (state, emit) => {
    if (state.started === null) return;
    emit({
      kind: 'session',
      key: state.session,
      source: 'codex',
      started: state.started,
      ended: state.ended,
      project: state.project,
      parent: state.parent,
      parentTool: null,
      subagent: state.parent !== null,
      version: state.version,
    });
  },
};
