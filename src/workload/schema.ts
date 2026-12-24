import { z } from 'zod';

/** The normalized event schema of the workload profiler. One fact is one
 * lifecycle (a request, a tool call, a turn) with the instants that bound it,
 * or one sample. A fact never carries prompt text, code, paths, commands or
 * error messages: only identifiers, counts, instants and closed categories.
 *
 * Raise FACT_VERSION when a field changes meaning; a collector of another
 * version is refused rather than misread.
 */
export const FACT_VERSION = 1;

const id = z.string().min(1).max(200);
const label = z.string().max(120);
const ms = z.number().int().nonnegative().max(8.64e15);
const count = z.number().int().nonnegative();
/** `observed`: the source records the instant. `derived`: computed here. */
const basis = z.enum(['observed', 'derived']);

export const SOURCES = [
  'claude',
  'codex',
  'grok',
  'antigravity',
  't3',
  'sysstat',
  'beszel',
  'github',
] as const;
export type Source = (typeof SOURCES)[number];

export const CATEGORIES = [
  'read',
  'search',
  'edit',
  'shell',
  'build',
  'test',
  'git',
  'ci',
  'browser',
  'web',
  'delegate',
  'mcp',
  'wait',
  'other',
] as const;
export type Category = (typeof CATEGORIES)[number];

export const FAULTS = [
  'rate_limit',
  /** A usage window the client saw full: not a refusal of its own. */
  'limit_reached',
  'overloaded',
  'network',
  'authentication',
  'server',
  'aborted',
  'other',
] as const;
export type FaultKind = (typeof FAULTS)[number];

const session = z.strictObject({
  kind: z.literal('session'),
  key: id,
  source: z.enum(SOURCES),
  started: ms.nullable(),
  ended: ms.nullable(),
  project: label.nullable(),
  /** The session that started this one, when its own source says so. */
  parent: id.nullable(),
  /** The tool call that started this one: names the parent of a nested agent. */
  parentTool: id.nullable(),
  subagent: z.boolean(),
  version: label.nullable(),
});

const request = z.strictObject({
  kind: z.literal('request'),
  key: id,
  session: id,
  source: z.enum(SOURCES),
  model: label.nullable(),
  effort: label.nullable(),
  start: ms.nullable(),
  startBasis: basis.nullable(),
  /** The first streamed item, where the source records one. */
  first: ms.nullable(),
  end: ms,
  /** Model calls the token counts cover: 1, or a whole turn's for a source
   * that only reports turns. 0: the call is known, its tokens are not. */
  calls: count,
  uncached: count.nullable(),
  cached: count.nullable(),
  cacheWrite: count.nullable(),
  output: count.nullable(),
  reasoning: count.nullable(),
  /** Prompt tokens of this one request. Never a cumulative counter. */
  context: count.nullable(),
  /** US dollars the provider's own client recorded, when it did. */
  cost: z.number().nonnegative().nullable(),
});

const tool = z.strictObject({
  kind: z.literal('tool'),
  key: id,
  session: id,
  source: z.enum(SOURCES),
  name: label,
  category: z.enum(CATEGORIES),
  start: ms,
  startBasis: basis,
  end: ms.nullable(),
  failed: z.boolean().nullable(),
  added: count.nullable(),
  removed: count.nullable(),
});

/** A file a session read or changed: a digest of its path, never the path. */
const touch = z.strictObject({
  kind: z.literal('touch'),
  key: id,
  session: id,
  at: ms,
  file: z.string().regex(/^[0-9a-f]{16}$/),
  package: z.string().regex(/^[0-9a-f]{16}$/),
  changed: z.boolean(),
});

const compaction = z.strictObject({
  kind: z.literal('compaction'),
  key: id,
  session: id,
  source: z.enum(SOURCES),
  at: ms,
  before: count.nullable(),
  after: count.nullable(),
  duration: count.nullable(),
});

const fault = z.strictObject({
  kind: z.literal('fault'),
  key: id,
  session: id.nullable(),
  source: z.enum(SOURCES),
  at: ms,
  fault: z.enum(FAULTS),
  retry: z.boolean(),
  /** When the provider said it would answer again. */
  until: ms.nullable(),
  /** Whose limit or failure it was, when another program recorded it. */
  provider: z.enum(SOURCES).nullable().optional(),
});

/** One turn an agent was asked for. */
const turn = z.strictObject({
  kind: z.literal('turn'),
  key: id,
  thread: id,
  source: z.enum(SOURCES),
  requested: ms,
  started: ms.nullable(),
  ended: ms.nullable(),
  status: label,
  model: label.nullable(),
  /** Milliseconds until the turn's first token. */
  firstTokenMs: count.nullable().optional(),
});

const thread = z.strictObject({
  kind: z.literal('thread'),
  key: id,
  updated: ms,
  created: ms,
  project: label.nullable(),
  parent: id.nullable(),
  relation: label.nullable(),
  createdBy: label.nullable(),
});

/** Which provider session a T3 thread ran in. */
const link = z.strictObject({
  kind: z.literal('link'),
  key: id,
  session: id,
  thread: id,
});

/** What the files of a turn's checkpoint add up to. */
const change = z.strictObject({
  kind: z.literal('change'),
  key: id,
  thread: id,
  at: ms,
  files: count,
  packages: count,
  added: count,
  removed: count,
});

const pull = z.strictObject({
  kind: z.literal('pull'),
  key: id,
  /** When the state was read from GitHub. */
  synced: ms,
  state: z.enum(['open', 'merged', 'closed', 'unknown']),
  created: ms.nullable(),
  merged: ms.nullable(),
  closed: ms.nullable(),
  added: count.nullable(),
  removed: count.nullable(),
  files: count.nullable(),
  checks: z.enum(['passing', 'failing', 'pending', 'none', 'unknown']),
});

const pullLink = z.strictObject({
  kind: z.literal('pullLink'),
  key: id,
  pull: id,
  /** A thread or a session. */
  owner: id,
});

export const SAMPLE_FIELDS = [
  'cpu',
  'memory',
  'swap',
  'disk',
  'read',
  'write',
  'sent',
  'received',
  'temperature',
  'load',
  'cpuPressure',
  'memoryPressure',
  'ioPressure',
  'gpu',
  'gpuMemory',
  'gpuPower',
] as const;
export type SampleField = (typeof SAMPLE_FIELDS)[number];
const reading = z.number().nullable();

const sample = z.strictObject({
  kind: z.literal('sample'),
  key: id,
  machine: id,
  source: z.enum(SOURCES),
  at: ms,
  /** The seconds before `at` the averages cover. */
  span: z.number().int().positive(),
  ...(Object.fromEntries(
    SAMPLE_FIELDS.map((name) => [name, reading])
  ) as Record<SampleField, typeof reading>),
});

/** How much of one provider window an account has used. The account is a
 * digest: never a login, email or token. */
const limit = z.strictObject({
  kind: z.literal('limit'),
  key: id,
  source: z.enum(SOURCES),
  account: id,
  at: ms,
  share: z.number().nonnegative().max(100),
  windowMinutes: z.number().int().positive(),
  resets: ms.nullable(),
});

/** A published list price, US dollars for each million tokens. */
const rate = z.strictObject({
  kind: z.literal('rate'),
  key: id,
  fetched: ms,
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cached: z.number().nonnegative(),
  cacheWrite: z.number().nonnegative(),
  /** Above this many prompt tokens the prices below hold instead. */
  tier: count.nullable(),
  tierInput: z.number().nonnegative().nullable(),
  tierOutput: z.number().nonnegative().nullable(),
  tierCached: z.number().nonnegative().nullable(),
  tierCacheWrite: z.number().nonnegative().nullable(),
});

/** One day of one provider as T3 counted it: a check on what is retained,
 * never added to what is measured. */
const daily = z.strictObject({
  kind: z.literal('daily'),
  key: id,
  source: z.enum(SOURCES),
  day: z.string().regex(/^\d{4}-\d\d-\d\d$/),
  read: ms,
  input: count,
  output: count,
  cost: z.number().nonnegative(),
});

export const fact = z.discriminatedUnion('kind', [
  session,
  request,
  tool,
  touch,
  compaction,
  fault,
  turn,
  thread,
  link,
  change,
  pull,
  pullLink,
  sample,
  limit,
  rate,
  daily,
]);
export type Fact = z.infer<typeof fact>;
export type FactOf<K extends Fact['kind']> = Extract<Fact, { kind: K }>;

/** How far one file was read, and what the parser still remembers of it. */
export const cursor = z.strictObject({
  file: z.string().min(1),
  size: count,
  modified: z.number().nonnegative(),
  offset: count,
  /** Digest of the first bytes: a rewritten file is read again from 0. */
  head: z.string(),
  state: z.unknown(),
});
export type Cursor = z.infer<typeof cursor>;

export const sourceStatus = z.strictObject({
  source: z.enum(SOURCES),
  status: z.enum(['available', 'unavailable', 'unsupported']),
  /** A closed code, never an error message. */
  reason: label.nullable(),
  /** The format version the adapter recognised. */
  format: label.nullable(),
  files: count,
  bytes: count,
  malformed: count,
});
export type SourceStatus = z.infer<typeof sourceStatus>;

/** One line of a collector's output. */
export const message = z.union([
  z.strictObject({ hello: z.literal(FACT_VERSION), platform: label }),
  z.strictObject({ fact }),
  z.strictObject({ cursor }),
  z.strictObject({ source: sourceStatus }),
  z.strictObject({ done: z.literal(true) }),
]);
export type Message = z.infer<typeof message>;

/** What a collector is asked for. */
export interface CollectRequest {
  machine: string;
  discover: boolean;
  cursors: Record<string, Cursor>;
}
