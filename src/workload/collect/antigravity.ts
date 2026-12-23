import { z } from 'zod';
import type { Category, FactOf } from '../schema';
import type { Emit } from './files';
import { digest, name } from './names';

/** Antigravity keeps its conversations in a binary format it does not
 * document. T3 Code decodes them into a cache of its own, which is read here
 * instead: the versions whose rows are known to have this shape (they differ
 * in how T3 names models), and only while every row has it.
 */
const count = z.number().int().nonnegative();
const candidate = z.tuple([
  z.number(), // when
  count, // model, an index into `strings`
  count, // conversation, likewise
  count, // uncached input
  count, // cached input
  count, // cache writes
  count, // output
  count, // reasoning, within output
  z.string().nullable(), // the provider's response, for deduplication
  count,
  count,
  count,
  z.array(z.string()),
]);
const document = z.object({
  version: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  strings: z.array(z.string()),
  databases: z.record(
    z.string(),
    z.object({ c: z.array(candidate).optional() })
  ),
});

type Request = FactOf<'request'>;
/** The requests of each conversation, in the order they ended. */
export type Conversations = Map<string, Request[]>;

/** Emits the cached requests; null when the cache is of another version. */
export function antigravity(value: unknown, emit: Emit): Conversations | null {
  const parsed = document.safeParse(value);
  if (!parsed.success) return null;
  const { strings, databases } = parsed.data;
  const conversations: Conversations = new Map();
  for (const { c: rows } of Object.values(databases))
    for (const row of rows ?? []) {
      const at = Math.round(row[0]);
      const conversation = name(strings[row[2]]);
      if (!conversation || at <= 0) continue;
      const session = `antigravity:${conversation}`;
      const requests = conversations.get(session) ?? [];
      conversations.set(session, requests);
      requests.push({
        kind: 'request',
        key: `antigravity:${digest(row[8] ?? `${session}|${at}|${row[3]}|${row[6]}`)}`,
        session,
        source: 'antigravity',
        model: name(strings[row[1]]),
        effort: null,
        start: null,
        startBasis: null,
        first: null,
        end: at,
        calls: 1,
        uncached: row[3],
        cached: row[4],
        cacheWrite: row[5],
        output: row[6],
        reasoning: row[7],
        context: row[3] + row[4] + row[5],
        cost: null,
      });
    }
  for (const [key, requests] of conversations) {
    requests.sort((a, b) => a.end - b.end || (a.key < b.key ? -1 : 1));
    for (const request of requests) emit(request);
    emit({
      kind: 'session',
      key,
      source: 'antigravity',
      started: requests[0]!.end,
      ended: requests.at(-1)!.end,
      project: null,
      parent: null,
      parentTool: null,
      subagent: false,
      version: null,
    });
  }
  return conversations;
}

/** An input T3 saw reach a conversation: a prompt, or a tool's result. */
export interface Input {
  id: string;
  type: string;
  status: string;
  at: number;
}

const TOOLS: Record<string, Category> = {
  command_execution: 'shell',
  dynamic_tool: 'other',
  file_change: 'edit',
  file_search: 'search',
  web_search: 'web',
};

/** The cache holds when a response ended. It began once the last input before
 * it had arrived, and a tool starts when the response that asks for it ends:
 * both follow from the inputs T3 recorded. A request with no input between
 * it and the one before keeps an unknown start. */
export function timed(
  session: string,
  requests: readonly Request[],
  inputs: readonly Input[],
  emit: Emit
): void {
  const arrived = [...inputs].sort((a, b) => a.at - b.at);
  let next = 0;
  let previous: number | null = null;
  for (const request of requests) {
    let start: number | null = null;
    for (; next < arrived.length && arrived[next]!.at <= request.end; next++) {
      const input = arrived[next]!;
      if (previous === null || input.at >= previous) start = input.at;
      if (previous !== null) ran(session, input, previous, emit);
    }
    if (start !== null) emit({ ...request, start, startBasis: 'derived' });
    previous = request.end;
  }
}

function ran(session: string, input: Input, start: number, emit: Emit): void {
  const category = TOOLS[input.type];
  if (!category) return;
  emit({
    kind: 'tool',
    key: `antigravity:${digest(input.id)}`,
    session,
    source: 'antigravity',
    name: input.type,
    category,
    start: Math.min(start, input.at),
    startBasis: 'derived',
    end: input.at,
    failed: input.status === 'failed',
    added: null,
    removed: null,
  });
}
