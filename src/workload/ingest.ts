import type { SourceStatus, CollectRequest, Message } from './schema';
import { message } from './schema';
import { ageOf, type WorkloadStore } from './store';
import type { Transport } from './transport';

/** Takes what a collector sends into the store. Facts and the cursor that
 * follows them are committed together: a run that is cut off at any point
 * loses at most what the next one reads again, and reading again changes
 * nothing. */

const DAY = 86_400_000;
/** Facts between commits, at a cursor. */
const BATCH = 5000;

export interface MachineIngest {
  machine: string;
  ok: boolean;
  code: string | null;
  facts: number;
  /** Lines the schema refused: a collector of another version, or damage. */
  refused: number;
  sources: SourceStatus[];
}

interface Progress {
  store: WorkloadStore;
  machine: string;
  oldest: number;
  now: number;
  pending: number;
  greeted: boolean;
  done: boolean;
  result: MachineIngest;
}

function decode(line: string): Message | null {
  try {
    const parsed = message.safeParse(JSON.parse(line));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function accept(received: Message, progress: Progress): void {
  const { store, machine, result } = progress;
  if ('fact' in received) {
    const age = ageOf(received.fact);
    if (age !== null && age < progress.oldest) return;
    store.put(received.fact, machine);
    progress.pending++;
    result.facts++;
  } else if ('cursor' in received) {
    store.advance(machine, received.cursor);
    if (progress.pending < BATCH) return;
    store.commit();
    store.begin();
    progress.pending = 0;
  } else if ('source' in received) {
    result.sources.push(received.source);
    store.status(machine, received.source, progress.now);
  } else if ('done' in received) progress.done = true;
}

async function receive(
  lines: AsyncIterable<string>,
  progress: Progress
): Promise<void> {
  for await (const line of lines) {
    const received = decode(line);
    if (!progress.greeted) {
      if (!received || !('hello' in received))
        throw new Error('WORKLOAD_PROTOCOL');
      progress.greeted = true;
      continue;
    }
    if (received) accept(received, progress);
    else progress.result.refused++;
  }
  if (!progress.done) throw new Error('WORKLOAD_INTERRUPTED');
}

const codeOf = (error: unknown): string =>
  error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message)
    ? error.message
    : 'WORKLOAD_COLLECTOR_FAILED';

export interface IngestOptions {
  store: WorkloadStore;
  transport: Transport;
  now: Date;
  retainDays: number;
}

/** Ingests one machine. A failure is part of the result, not an exception:
 * the others go on, and the report names what is missing. */
export async function ingestMachine(
  machine: string,
  options: IngestOptions
): Promise<MachineIngest> {
  const { store, now } = options;
  const result: MachineIngest = {
    machine,
    ok: true,
    code: null,
    facts: 0,
    refused: 0,
    sources: [],
  };
  const request: CollectRequest = {
    machine,
    discover: false,
    cursors: store.cursors(machine),
  };
  store.begin();
  const run = store.startRun(machine, now.getTime());
  try {
    await receive(options.transport(request), {
      store,
      machine,
      oldest: now.getTime() - options.retainDays * DAY,
      now: now.getTime(),
      pending: 0,
      greeted: false,
      done: false,
      result,
    });
  } catch (error) {
    // Every message taken so far is whole, and its cursor comes after it.
    result.ok = false;
    result.code = codeOf(error);
  }
  store.begin();
  store.endRun(run, result.code ?? 'ok', result.facts);
  store.commit();
  return result;
}

/** What each source of a machine holds, without reading any of it. */
export async function discoverMachine(
  machine: string,
  transport: Transport
): Promise<MachineIngest> {
  const result: MachineIngest = {
    machine,
    ok: true,
    code: null,
    facts: 0,
    refused: 0,
    sources: [],
  };
  try {
    let done = false;
    const request = { machine, discover: true, cursors: {} };
    for await (const line of transport(request)) {
      const received = decode(line);
      if (received && 'source' in received)
        result.sources.push(received.source);
      if (received && 'done' in received) done = true;
    }
    if (!done) throw new Error('WORKLOAD_INTERRUPTED');
  } catch (error) {
    result.ok = false;
    result.code = codeOf(error);
  }
  return result;
}
