import {
  closeSync,
  fstatSync,
  openSync,
  readSync,
  readdirSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import type { Cursor, Fact, Source } from '../schema';
import { digest } from './names';

/** Reads append-only JSON Lines histories from where the last run stopped.
 * Files are opened read-only and streamed, so a history of any size takes a
 * bounded amount of memory. */

export type Emit = (fact: Fact) => void;

/** What parses one kind of history. The state must survive JSON: it is kept
 * in the cursor, so an interrupted or growing file continues where it was. */
export interface Format<S> {
  source: Source;
  initial(file: string): S;
  /** Whether a line can matter, from its first bytes, before it is parsed. */
  wants(head: string): boolean;
  /** Takes one parsed line. */
  read(line: unknown, state: S, emit: Emit): void;
  /** Emits what is pending. Called at the end of what is there so far, and
   * again when there is more: every fact it emits is merged by its key. */
  flush(state: S, emit: Emit): void;
}

export interface Tally {
  files: number;
  bytes: number;
  malformed: number;
}

const CHUNK = 4 * 1024 * 1024;
const HEAD = 256;
/** A cursor is committed at least this often within one file. */
const CHECKPOINT = 64 * 1024 * 1024;
/** One line longer than this is skipped as malformed. */
const LONGEST = 512 * 1024 * 1024;

export function histories(root: string, name: (file: string) => boolean) {
  const found: string[] = [];
  const pending = [root];
  while (pending.length) {
    const directory = pending.pop()!;
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile() && name(entry.name)) found.push(path);
    }
  }
  return found.sort();
}

function headDigest(descriptor: number, size: number): string {
  const head = Buffer.alloc(Math.min(HEAD, size));
  readSync(descriptor, head, 0, head.length, 0);
  // A file shorter than the window grows into another digest, so its length
  // is part of what is remembered.
  return `${head.length}:${digest(head.toString('latin1'))}`;
}

function sameStart(
  descriptor: number,
  size: number,
  previous: Cursor
): boolean {
  if (size < previous.offset) return false;
  const length = Number(previous.head.split(':')[0]);
  return (
    size >= length && headDigest(descriptor, length || 0) === previous.head
  );
}

interface Reading<S> {
  format: Format<S>;
  state: S;
  emit: Emit;
  tally: Tally;
}

function take<S>(line: Buffer, reading: Reading<S>): void {
  if (line.length < 2) return;
  if (!reading.format.wants(line.toString('latin1', 0, 400))) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line.toString('utf8'));
  } catch {
    reading.tally.malformed++;
    return;
  }
  try {
    reading.format.read(parsed, reading.state, reading.emit);
  } catch {
    reading.tally.malformed++;
  }
}

/** Splits a stream of chunks into lines. Holds only an unfinished line. */
class Lines {
  private parts: Buffer[] = [];
  private held = 0;
  /** Bytes up to and including the last line break. */
  complete = 0;

  push(chunk: Buffer, line: (line: Buffer) => void): void {
    let start = 0;
    for (;;) {
      const end = chunk.indexOf(10, start);
      if (end < 0) break;
      const piece = chunk.subarray(start, end);
      const whole = this.parts.length
        ? Buffer.concat([...this.parts, piece])
        : piece;
      this.complete += this.held + piece.length + 1;
      this.parts = [];
      this.held = 0;
      if (whole.length <= LONGEST) line(whole);
      start = end + 1;
    }
    if (start < chunk.length) {
      // The chunk buffer is used again: keep a copy.
      this.parts.push(Buffer.from(chunk.subarray(start)));
      this.held += chunk.length - start;
    }
  }
}

export interface Scan {
  previous: Cursor | undefined;
  emit: Emit;
  commit: (cursor: Cursor) => void;
  tally: Tally;
}

/** Reads what a file gained since its cursor. */
export function scan<S>(file: string, format: Format<S>, options: Scan): void {
  const { previous, tally } = options;
  const seen = statSync(file);
  tally.files++;
  tally.bytes += seen.size;
  if (
    previous &&
    previous.size === seen.size &&
    previous.modified === seen.mtimeMs
  )
    return;
  const descriptor = openSync(file, 'r');
  try {
    const { size, mtimeMs } = fstatSync(descriptor);
    const resumed = previous && sameStart(descriptor, size, previous);
    const offset = resumed ? previous.offset : 0;
    const state = resumed ? (previous.state as S) : format.initial(file);
    const reading = { format, state, emit: options.emit, tally };
    const lines = new Lines();
    const head = headDigest(descriptor, size);
    const checkpoint = (): void => {
      format.flush(state, options.emit);
      options.commit({
        file,
        size,
        modified: mtimeMs,
        offset: offset + lines.complete,
        head,
        state,
      });
    };
    const chunk = Buffer.allocUnsafe(CHUNK);
    let position = offset;
    let marked = 0;
    // Only what was there when the file was opened: a session that is being
    // written to is finished by the next run.
    while (position < size) {
      const length = readSync(
        descriptor,
        chunk,
        0,
        Math.min(CHUNK, size - position),
        position
      );
      if (length === 0) break;
      position += length;
      lines.push(chunk.subarray(0, length), (line) => take(line, reading));
      if (lines.complete - marked >= CHECKPOINT) {
        marked = lines.complete;
        checkpoint();
      }
    }
    checkpoint();
  } finally {
    closeSync(descriptor);
  }
}
