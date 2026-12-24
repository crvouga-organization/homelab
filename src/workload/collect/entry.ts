import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  FACT_VERSION,
  type CollectRequest,
  type Cursor,
  type Message,
  type Source,
  type SourceStatus,
} from '../schema';
import { antigravity, timed, type Conversations } from './antigravity';
import { claude } from './claude';
import { codex } from './codex';
import { histories, scan, type Emit, type Format, type Tally } from './files';
import { grok, grokChildren } from './grok';
import { readClaudeLimits } from './limits';
import { runTool, sysstat, type Run } from './host';
import { daily, rates } from './rates';
import { antigravityInputs, t3 } from './t3';

/** Reads every history of one machine and writes normalized facts. It opens
 * everything read-only, writes nothing on the machine and keeps nothing: what
 * was read so far comes with the request. */

export interface Collector {
  home: string;
  send: (message: Message) => void;
  run?: Run;
  sysstat?: string;
  platform?: NodeJS.Platform;
}

interface Session extends Collector {
  request: CollectRequest;
  emit: Emit;
}

const isDirectory = (path: string): boolean => {
  try {
    return lstatSync(path).isDirectory() || statSync(path).isDirectory();
  } catch {
    return false;
  }
};

/** Homes of a client: its own, and one for each account beside it. */
function homes(home: string, client: 'claude' | 'codex'): string[] {
  const accounts = join(home, `.${client}-accounts`);
  const found = [
    join(home, `.${client}`),
    ...(isDirectory(accounts)
      ? readdirSync(accounts)
          .sort()
          .map((account) => join(accounts, account))
      : []),
  ];
  return found.filter(isDirectory);
}

/** Directories without those that are another one by a link. */
function distinct(directories: string[]): string[] {
  const seen = new Set<string>();
  return directories.filter((directory) => {
    if (!isDirectory(directory)) return false;
    const real = realpathSync(directory);
    if (seen.has(real)) return false;
    seen.add(real);
    return true;
  });
}

const status = (
  source: Source,
  state: SourceStatus['status'],
  about: Partial<SourceStatus> = {}
): Message => ({
  source: {
    source,
    status: state,
    reason: null,
    format: null,
    files: 0,
    bytes: 0,
    malformed: 0,
    ...about,
  },
});

interface History<S> {
  format: Format<S>;
  roots: string[];
  matches: (file: string) => boolean;
  beside?: (file: string, emit: Emit) => void;
}

function readHistory<S>(session: Session, history: History<S>): void {
  const { source } = history.format;
  const roots = distinct(history.roots);
  if (!roots.length) {
    session.send(
      status(source, 'unavailable', { reason: 'WORKLOAD_SOURCE_MISSING' })
    );
    return;
  }
  const tally: Tally = { files: 0, bytes: 0, malformed: 0 };
  for (const root of roots)
    for (const file of histories(root, history.matches)) {
      if (session.request.discover) {
        tally.files++;
        tally.bytes += statSync(file).size;
        continue;
      }
      try {
        scan(file, history.format, {
          previous: session.request.cursors[file],
          emit: session.emit,
          commit: (cursor: Cursor) => session.send({ cursor }),
          tally,
        });
        history.beside?.(file, session.emit);
      } catch {
        // Removed or made unreadable while the run was on.
        tally.malformed++;
      }
    }
  session.send(status(source, 'available', { ...tally, format: 'jsonl' }));
}

interface Snapshot {
  source: Source;
  file: string;
  read: (file: string, emit: Emit) => Partial<SourceStatus>;
}

/** A file read whole each time: its facts replace those of the last run. */
function readSnapshot(session: Session, snapshot: Snapshot): void {
  const { source, file } = snapshot;
  if (!existsSync(file)) {
    session.send(
      status(source, 'unavailable', { reason: 'WORKLOAD_SOURCE_MISSING' })
    );
    return;
  }
  const about = { files: 1, bytes: statSync(file).size };
  if (session.request.discover) {
    session.send(status(source, 'available', about));
    return;
  }
  try {
    session.send(
      status(source, 'available', {
        ...about,
        ...snapshot.read(file, session.emit),
      })
    );
  } catch {
    session.send(
      status(source, 'unavailable', { ...about, reason: 'UNREADABLE' })
    );
  }
}

const readJson = (file: string): unknown =>
  JSON.parse(readFileSync(file, 'utf8'));

function readHost(session: Session): void {
  const { machine } = session.request;
  const files = sysstat(
    machine,
    session.request.discover ? () => {} : session.emit,
    {
      ...(session.run ? { run: session.run } : { run: runTool }),
      ...(session.sysstat ? { directory: session.sysstat } : {}),
    }
  );
  session.send(
    files === null || files === 0
      ? status('sysstat', 'unavailable', {
          reason:
            (session.platform ?? process.platform) === 'darwin'
              ? 'WORKLOAD_SOURCE_NOT_ON_MACOS'
              : 'WORKLOAD_SOURCE_MISSING',
        })
      : status('sysstat', 'available', { files, format: 'sadf-json' })
  );
}

function readT3(session: Session): void {
  const data = join(session.home, '.t3/userdata');
  readSnapshot(session, {
    source: 't3',
    file: join(data, 'statev2.sqlite'),
    read: (file, emit) => {
      const { format, missing } = t3(file, emit);
      const prices = join(data, 'usage-model-rates.json');
      if (existsSync(prices)) rates(readJson(prices), emit);
      const usage = join(data, 'usage-summary-cache-v1.json');
      if (existsSync(usage))
        daily(readJson(usage), session.request.machine, emit);
      return missing.length
        ? { status: 'unsupported', format, reason: 'WORKLOAD_SOURCE_FORMAT' }
        : { format };
    },
  });
  readSnapshot(session, {
    source: 'antigravity',
    file: join(data, 'usage-antigravity-cache-v1.json'),
    read: (file, emit) => {
      const conversations = antigravity(readJson(file), emit);
      if (!conversations)
        return { status: 'unsupported', reason: 'WORKLOAD_SOURCE_FORMAT' };
      const database = join(data, 'statev2.sqlite');
      if (existsSync(database)) timing(session, database, conversations);
      return { format: 't3-cache' };
    },
  });
}

/** Gives Antigravity's requests their start, one conversation at a time:
 * the first run reads them all, a later one those that went on. */
function timing(
  session: Session,
  database: string,
  conversations: Conversations
): void {
  const file = `${database}#antigravity`;
  const since = session.request.cursors[file]?.state;
  const changed = antigravityInputs(
    database,
    typeof since === 'string' ? since : ''
  );
  for (const { session: key, updated, inputs } of changed) {
    timed(key, conversations.get(key) ?? [], inputs, session.emit);
    session.send({
      cursor: {
        file,
        size: 0,
        modified: 0,
        offset: 0,
        head: '',
        state: updated,
      },
    });
  }
}

export function collect(request: CollectRequest, collector: Collector): void {
  const { home, send } = collector;
  const session: Session = {
    ...collector,
    request,
    emit: (fact) => send({ fact }),
  };
  send({ hello: FACT_VERSION, platform: process.platform });
  readT3(session);
  readHost(session);
  readHistory(session, {
    format: grok,
    roots: [join(home, '.grok/sessions')],
    matches: (file) => file === 'updates.jsonl',
    beside: grokChildren,
  });
  readHistory(session, {
    format: codex,
    roots: homes(home, 'codex').flatMap((root) => [
      join(root, 'sessions'),
      join(root, 'archived_sessions'),
    ]),
    matches: (file) => file.endsWith('.jsonl'),
  });
  readHistory(session, {
    format: claude,
    roots: homes(home, 'claude').map((root) => join(root, 'projects')),
    matches: (file) => file.endsWith('.jsonl'),
  });
  readClaudeLimits(homes(home, 'claude'), session.emit);
  send({ done: true });
}

/** Where a bundled collector finds its request (src/workload/transport.ts). */
export const REQUEST_GLOBAL = '__homelabWorkloadRequest';

const given = (globalThis as Record<string, unknown>)[REQUEST_GLOBAL];
if (given) {
  const { writeSync } = await import('node:fs');
  const { gzipSync } = await import('node:zlib');
  let held: string[] = [];
  let size = 0;
  // Each batch is a complete gzip member, so an interrupted run still
  // delivers whole messages up to its last one.
  const deliver = (): void => {
    if (!held.length) return;
    const packed = gzipSync(held.join(''), { level: 1 });
    for (let at = 0; at < packed.length;)
      try {
        at += writeSync(1, packed, at);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EAGAIN') throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
    held = [];
    size = 0;
  };
  collect(given as CollectRequest, {
    home: homedir(),
    send: (message) => {
      const line = `${JSON.stringify(message)}\n`;
      held.push(line);
      size += line.length;
      if (size > 1024 * 1024) deliver();
    },
  });
  deliver();
}
