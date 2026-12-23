import { existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import type { FactOf, FaultKind } from '../schema';
import type { Emit, Format } from './files';
import {
  bound,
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

/** Claude Code transcripts: `projects/<directory>/<session>.jsonl`, and one
 * file for each subagent under `<session>/subagents/`.
 *
 * A message is written once for each of its content blocks, every time with
 * the usage of the whole message, so a request is one message ID and never
 * one line. An `api-request` line records when a request was sent; versions
 * and transcripts without one get the instant of the input before it.
 */
interface Open {
  id: string;
  first: number;
  fact: FactOf<'request'>;
}
interface State {
  session: string;
  parent: string | null;
  parentTool: string | null;
  subagent: boolean;
  started: number | null;
  ended: number | null;
  project: string | null;
  version: string | null;
  /** The last input a model could answer: a prompt or a tool's result. */
  input: number | null;
  /** `api-request` instants by ID. */
  sent: Record<string, number>;
  /** Observed starts of tool calls. */
  called: Record<string, number>;
  /** Tool calls without a result yet. */
  tools: Record<string, FactOf<'tool'>>;
  open: Open | null;
}

const WANTED = new Set([
  'assistant',
  'user',
  'system',
  'api-request',
  'call-started',
  'pr-link',
]);

function identity(
  file: string
): Pick<State, 'session' | 'parent' | 'parentTool' | 'subagent'> {
  const own = basename(file, '.jsonl');
  const nested = /\/([^/]+)\/subagents\/(?:.*\/)?agent-[^/]+\.jsonl$/.exec(
    file
  );
  if (!nested)
    return {
      session: `claude:${own}`,
      parent: null,
      parentTool: null,
      subagent: false,
    };
  let parentTool: string | null = null;
  const about = file.replace(/\.jsonl$/, '.meta.json');
  if (existsSync(about))
    try {
      const meta = row(JSON.parse(readFileSync(about, 'utf8')));
      const id = name(meta['toolUseId']);
      if (id) parentTool = `claude:${id}`;
    } catch {}
  return {
    session: `claude:${nested[1]}:${own}`,
    parent: `claude:${nested[1]}`,
    parentTool,
    subagent: true,
  };
}

function usageOf(usage: Record<string, unknown>) {
  const uncached = count(usage['input_tokens']);
  const cached = count(usage['cache_read_input_tokens']);
  const cacheWrite = count(usage['cache_creation_input_tokens']);
  const output = count(usage['output_tokens']);
  const thinking = known(
    row(usage['output_tokens_details'])['thinking_tokens']
  );
  return {
    uncached,
    cached,
    cacheWrite,
    output,
    // An older client does not say: unknown, not zero.
    reasoning: thinking === null ? null : Math.min(output, thinking),
    context: uncached + cached + cacheWrite,
  };
}

function finish(state: State, emit: Emit): void {
  if (state.open) emit(state.open.fact);
}

/** Calls an advisor model made within a request: billed to another model. */
function advisors(
  usage: Record<string, unknown>,
  base: FactOf<'request'>,
  emit: Emit
): void {
  for (const [index, value] of list(usage['iterations']).entries()) {
    const iteration = row(value);
    const model = name(iteration['model']);
    if (iteration['type'] !== 'advisor_message' || !model) continue;
    emit({
      ...base,
      ...usageOf(iteration),
      key: `${base.key}:advisor:${index}`,
      model,
      start: null,
      startBasis: null,
    });
  }
}

function begin(
  line: Record<string, unknown>,
  at: number,
  state: State
): FactOf<'request'> {
  const id = text(row(line['message'])['id'])!;
  const sent = state.sent[text(line['requestRef']) ?? ''];
  const start = sent ?? state.input;
  return {
    kind: 'request',
    key: `claude:${id}`,
    session: state.session,
    source: 'claude',
    model: name(row(line['message'])['model']),
    effort: name(line['effort']),
    start: start === null || start === undefined ? null : Math.min(start, at),
    startBasis: sent !== undefined ? 'observed' : start ? 'derived' : null,
    first: null,
    end: at,
    calls: 1,
    uncached: 0,
    cached: 0,
    cacheWrite: 0,
    output: 0,
    reasoning: null,
    context: 0,
    cost: null,
  };
}

function request(
  line: Record<string, unknown>,
  at: number,
  state: State,
  emit: Emit
): void {
  const message = row(line['message']);
  const id = text(message['id']);
  const usage = row(message['usage']);
  if (!id || message['model'] === '<synthetic>') return;
  if (state.open?.id !== id) {
    finish(state, emit);
    state.open = { id, first: at, fact: begin(line, at, state) };
  }
  const { fact } = state.open;
  const next = usageOf(usage);
  fact.end = Math.max(fact.end, at);
  for (const field of ['uncached', 'cached', 'cacheWrite', 'output'] as const)
    fact[field] = Math.max(fact[field] ?? 0, next[field]);
  if (next.reasoning !== null)
    fact.reasoning = Math.max(fact.reasoning ?? 0, next.reasoning);
  fact.context = Math.max(fact.context ?? 0, next.context);
  advisors(usage, fact, emit);
}

function calls(
  line: Record<string, unknown>,
  at: number,
  state: State,
  emit: Emit
): void {
  for (const value of list(row(line['message'])['content'])) {
    const block = row(value);
    const id = name(block['id']);
    if (block['type'] !== 'tool_use' || !id) continue;
    const tool = name(block['name']) ?? 'unknown';
    const input = row(block['input']);
    const observed = state.called[id];
    const fact: FactOf<'tool'> = {
      kind: 'tool',
      key: `claude:${id}`,
      session: state.session,
      source: 'claude',
      name: tool,
      category: toolCategory(tool, input['command']),
      start: observed ?? at,
      startBasis: observed === undefined ? 'derived' : 'observed',
      end: null,
      failed: null,
      added: null,
      removed: null,
    };
    state.tools[id] = fact;
    const path = text(input['file_path']) ?? text(input['notebook_path']);
    if (path) touched(path, fact, state, emit);
  }
}

function touched(
  path: string,
  tool: FactOf<'tool'>,
  state: State,
  emit: Emit
): void {
  const place = location(path);
  const changed = tool.category === 'edit';
  emit({
    kind: 'touch',
    key: digest(`${state.session}|${place.file}|${changed}`),
    session: state.session,
    at: tool.start,
    ...place,
    changed,
  });
}

function patch(result: Record<string, unknown>) {
  if (!Array.isArray(result['structuredPatch']))
    return { added: null, removed: null };
  const lines = list(result['structuredPatch']).flatMap((hunk) =>
    list(row(hunk)['lines'])
  );
  const starts = (sign: string) =>
    lines.filter((line) => typeof line === 'string' && line.startsWith(sign))
      .length;
  const created = result['type'] === 'create' && lines.length === 0;
  return {
    added: created
      ? (text(result['content'])?.split('\n').length ?? 0)
      : starts('+'),
    removed: starts('-'),
  };
}

function results(
  line: Record<string, unknown>,
  at: number,
  state: State,
  emit: Emit
): void {
  for (const value of list(row(line['message'])['content'])) {
    const block = row(value);
    const id = text(block['tool_use_id']);
    const open = id ? state.tools[id] : undefined;
    if (block['type'] !== 'tool_result' || !id || !open) continue;
    const observed = state.called[id];
    const start = observed ?? open.start;
    emit({
      ...open,
      ...patch(row(line['toolUseResult'])),
      start: Math.min(start, at),
      startBasis: observed === undefined ? open.startBasis : 'observed',
      end: at,
      failed: block['is_error'] === true,
    });
    delete state.tools[id];
    delete state.called[id];
  }
}

const NAMED: Record<string, FaultKind> = {
  rate_limit: 'rate_limit',
  authentication_failed: 'authentication',
  server_error: 'server',
  overloaded: 'overloaded',
};

function apiError(line: Record<string, unknown>): FaultKind {
  const error = line['error'];
  if (typeof error === 'string') return NAMED[error] ?? 'other';
  const status = row(error)['status'];
  if (status === 429) return 'rate_limit';
  if (status === 529 || status === 503) return 'overloaded';
  if (status === 401 || status === 403) return 'authentication';
  if (typeof status === 'number' && status >= 500) return 'server';
  return row(error)['connection'] ? 'network' : 'other';
}

function fault(
  line: Record<string, unknown>,
  at: number,
  state: State,
  emit: Emit
): void {
  const resets = known(row(line['quotaLimits'])['resetsAt']);
  emit({
    kind: 'fault',
    key: `claude:${digest(text(line['uuid']) ?? `${state.session}|${at}`)}`,
    session: state.session,
    source: 'claude',
    at,
    fault: apiError(line),
    retry: known(line['retryAttempt']) !== null,
    until: resets === null ? null : resets * 1000,
  });
}

function system(
  line: Record<string, unknown>,
  at: number,
  state: State,
  emit: Emit
): void {
  if (line['subtype'] === 'api_error') fault(line, at, state, emit);
  if (line['subtype'] !== 'compact_boundary') return;
  const about = row(line['compactMetadata']);
  emit({
    kind: 'compaction',
    key: `claude:${digest(text(line['uuid']) ?? `${state.session}|${at}`)}`,
    session: state.session,
    source: 'claude',
    at,
    before: known(about['preTokens']),
    after: known(about['postTokens']),
    duration: known(about['durationMs']),
  });
}

function pullLink(
  line: Record<string, unknown>,
  state: State,
  emit: Emit
): void {
  const url = text(line['prUrl']);
  if (url) emit(linked(url, state.session));
}

/** Links a pull request, named by its URL, to a session or a thread. */
export function linked(url: string, owner: string): FactOf<'pullLink'> {
  return {
    kind: 'pullLink',
    key: digest(`${url}|${owner}`),
    pull: url.slice(0, 200),
    owner,
  };
}

function note(line: Record<string, unknown>, at: number, state: State): void {
  state.started = Math.min(state.started ?? at, at);
  state.ended = Math.max(state.ended ?? at, at);
  state.project ??= project(line['cwd']);
  state.version = name(line['version']) ?? state.version;
}

const READERS: Record<
  string,
  (line: Record<string, unknown>, at: number, state: State, emit: Emit) => void
> = {
  'api-request': (line, at, state) => {
    const id = text(line['id']);
    if (id) state.sent[id] = at;
    bound(state.sent, 50);
  },
  'call-started': (line, at, state) => {
    const id = text(line['toolUseId']);
    if (id) state.called[id] = at;
    bound(state.called);
  },
  'pr-link': (line, _at, state, emit) => pullLink(line, state, emit),
  system,
  user: (line, at, state, emit) => {
    note(line, at, state);
    results(line, at, state, emit);
    state.input = at;
  },
  assistant: (line, at, state, emit) => {
    note(line, at, state);
    if (line['isApiErrorMessage'] === true) fault(line, at, state, emit);
    request(line, at, state, emit);
    calls(line, at, state, emit);
    bound(state.tools);
  },
};

export const claude: Format<State> = {
  source: 'claude',
  initial: (file) => ({
    ...identity(file),
    started: null,
    ended: null,
    project: null,
    version: null,
    input: null,
    sent: {},
    called: {},
    tools: {},
    open: null,
  }),
  wants: (head) => {
    const type = /^\{"type":"([^"]+)"/.exec(head)?.[1];
    return type === undefined || WANTED.has(type);
  },
  read: (value, state, emit) => {
    const line = row(value);
    const at = time(line['timestamp']);
    const reader = READERS[text(line['type']) ?? ''];
    if (at !== null && reader) reader(line, at, state, emit);
  },
  flush: (state, emit) => {
    finish(state, emit);
    for (const tool of Object.values(state.tools)) emit(tool);
    if (state.started === null) return;
    emit({
      kind: 'session',
      key: state.session,
      source: 'claude',
      started: state.started,
      ended: state.ended,
      project: state.project,
      parent: state.parent,
      parentTool: state.parentTool,
      subagent: state.subagent,
      version: state.version,
    });
  },
};
