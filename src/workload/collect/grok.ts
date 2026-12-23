import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { FactOf } from '../schema';
import type { Emit, Format } from './files';
import {
  bound,
  count,
  digest,
  known,
  name,
  project,
  row,
  text,
  time,
  toolCategory,
} from './names';

/** Grok sessions: `sessions/<directory>/<session>/updates.jsonl`, the
 * protocol messages of one session.
 *
 * Token counts are reported for a whole turn, so they become one row that
 * covers `modelCalls` calls and no distribution of requests reads it. When
 * each call streamed, and how large its prompt was, is known call by call.
 */
interface State {
  session: string;
  project: string | null;
  effort: string | null;
  model: string | null;
  started: number | null;
  ended: number | null;
  open: FactOf<'request'> | null;
  tools: Record<string, FactOf<'tool'>>;
}

function readJson(file: string): Record<string, unknown> {
  try {
    return row(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return {};
  }
}

const STREAMED = new Set([
  'agent_thought_chunk',
  'agent_message_chunk',
  'tool_call',
]);

type Line = Record<string, unknown>;
interface Context {
  update: Line;
  about: Line;
  at: number;
}
type Reader = (context: Context, state: State, emit: Emit) => void;

/** One model call: what streamed since the same `streamStartMs`. */
function stream({ about, at }: Context, state: State, emit: Emit): void {
  const start = known(about['streamStartMs']);
  if (start === null || start > at) return;
  const key = `grok:${digest(`${state.session}|${start}`)}`;
  if (state.open?.key !== key) {
    if (state.open) emit(state.open);
    state.open = {
      kind: 'request',
      key,
      session: state.session,
      source: 'grok',
      model: state.model,
      effort: state.effort,
      start,
      startBasis: 'observed',
      first: at,
      end: at,
      calls: 0,
      uncached: null,
      cached: null,
      cacheWrite: null,
      output: null,
      reasoning: null,
      // The count at the first streamed item is the prompt's.
      context: known(about['totalTokens']),
      cost: null,
    };
  }
  state.open.end = Math.max(state.open.end, at);
}

const toolCall: Reader = (context, state) => {
  const id = name(context.update['toolCallId']);
  if (!id) return;
  const labels = Object.values(row(context.update['_meta'])).map(row);
  const tool =
    labels.map((entry) => name(entry['name'])).find((found) => found) ??
    'unknown';
  state.tools[id] = {
    kind: 'tool',
    key: `grok:${digest(`${state.session}|${id}`)}`,
    session: state.session,
    source: 'grok',
    name: tool,
    category: toolCategory(tool, row(context.update['rawInput'])['command']),
    start: context.at,
    startBasis: 'derived',
    end: null,
    failed: null,
    added: null,
    removed: null,
  };
  bound(state.tools);
};

const toolUpdate: Reader = ({ update, at }, state, emit) => {
  const id = text(update['toolCallId']) ?? '';
  const open = state.tools[id];
  const status = update['status'];
  if (!open || (status !== 'completed' && status !== 'failed')) return;
  emit({ ...open, end: at, failed: status === 'failed' });
  delete state.tools[id];
};

const turn: Reader = ({ update, at }, state, emit) => {
  const usage = row(update['usage']);
  const id = text(update['prompt_id']) ?? String(at);
  const models = Object.keys(row(usage['modelUsage']));
  state.model = name(models[0]) ?? state.model;
  const input = count(usage['inputTokens']);
  const cached = Math.min(input, count(usage['cachedReadTokens']));
  const cacheWrite = count(usage['cacheCreationTokens']);
  const ticks = known(usage['costUsdTicks']);
  if (input > 0)
    emit({
      kind: 'request',
      key: `grok:turn:${digest(`${state.session}|${id}`)}`,
      session: state.session,
      source: 'grok',
      model: state.model,
      effort: state.effort,
      start: null,
      startBasis: null,
      first: null,
      end: at,
      calls: Math.max(1, count(usage['modelCalls'])),
      uncached: Math.max(0, input - cached - cacheWrite),
      cached,
      cacheWrite,
      output: count(usage['outputTokens']),
      reasoning: known(usage['reasoningTokens']),
      context: null,
      // A tick is a ten-billionth of a dollar.
      cost: ticks === null ? null : ticks / 1e10,
    });
};

const compacted: Reader = ({ update, at }, state, emit) =>
  emit({
    kind: 'compaction',
    key: `grok:${digest(`${state.session}|${at}`)}`,
    session: state.session,
    source: 'grok',
    at,
    before: known(update['tokens_before']),
    after: known(update['tokens_after']),
    duration: known(update['elapsed_ms']),
  });

const READERS: Record<string, Reader> = {
  tool_call: toolCall,
  tool_call_update: toolUpdate,
  turn_completed: turn,
  auto_compact_completed: compacted,
};

export const grok: Format<State> = {
  source: 'grok',
  initial: (file) => {
    const directory = dirname(file);
    let cwd = '';
    try {
      cwd = decodeURIComponent(basename(dirname(directory)));
    } catch {}
    const summary = readJson(join(directory, 'summary.json'));
    return {
      session: `grok:${basename(directory)}`,
      project: project(cwd),
      effort: name(summary['reasoning_effort']),
      model: name(summary['current_model_id']),
      started: null,
      ended: null,
      open: null,
      tools: {},
    };
  },
  wants: (head) => !head.includes('"sessionUpdate":"hook_execution"'),
  read: (value, state, emit) => {
    const params = row(row(value)['params']);
    const update = row(params['update']);
    const about = row(params['_meta']);
    const at = time(about['agentTimestampMs']);
    const type = text(update['sessionUpdate']) ?? '';
    if (at === null) return;
    state.started = Math.min(state.started ?? at, at);
    state.ended = Math.max(state.ended ?? at, at);
    const context = { update, about, at };
    if (STREAMED.has(type)) stream(context, state, emit);
    READERS[type]?.(context, state, emit);
  },
  flush: (state, emit) => {
    if (state.open) emit(state.open);
    for (const tool of Object.values(state.tools)) emit(tool);
    if (state.started === null) return;
    emit({
      kind: 'session',
      key: state.session,
      source: 'grok',
      started: state.started,
      ended: state.ended,
      project: state.project,
      parent: null,
      parentTool: null,
      subagent: false,
      version: null,
    });
  },
};

/** The sessions a session started, from the records it keeps of them. */
export function grokChildren(file: string, emit: Emit): void {
  const directory = join(dirname(file), 'subagents');
  if (!existsSync(directory)) return;
  for (const entry of readdirSync(directory).sort()) {
    const about = readJson(join(directory, entry, 'meta.json'));
    const child = name(about['child_session_id']);
    const parent = name(about['parent_session_id']);
    if (!child || !parent) continue;
    emit({
      kind: 'session',
      key: `grok:${child}`,
      source: 'grok',
      started: time(about['started_at']),
      ended: time(about['completed_at']),
      project: null,
      parent: `grok:${parent}`,
      parentTool: null,
      subagent: true,
      version: null,
    });
  }
}
