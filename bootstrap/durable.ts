/** Files a power cut leaves whole. New data reaches the drive up to a minute
 * after the program that wrote it is done; until then the file can be there
 * and empty. No workspace dependencies.
 */
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname } from 'node:path';

/** Replaces a file at once: it holds the old text or the new, never less. A
 * file that is there keeps its mode, and a link to it stays a link.
 */
export function replaceFile(path: string, text: string, mode = 0o644): void {
  const target = existsSync(path) ? realpathSync(path) : path;
  const written = `${target}.${process.pid}.new`;
  writeFileSync(written, text, { mode, flush: true });
  if (existsSync(target)) chmodSync(written, statSync(target).mode & 0o7777);
  renameSync(written, target);
}

/** Waits until the drive holds everything written so far below `directory`,
 * so that what is recorded as installed next is there after a power cut.
 */
export function settle(directory: string): void {
  const files =
    process.platform === 'linux' ? ['--file-system', directory] : [];
  if (spawnSync('sync', files, { timeout: 300_000 }).status !== 0)
    throw new Error('The drive did not take what was installed.');
}

/** An install that is under way: in which run of the machine, since when. */
interface Unfinished {
  boot: string;
  since: number;
}

/** Names this run of the machine: another name after each start. */
function thisBoot(): string {
  if (process.platform === 'linux')
    return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  return spawnSync('sysctl', ['-n', 'kern.bootsessionuuid'], {
    encoding: 'utf8',
  }).stdout.trim();
}

function unfinished(note: string): Unfinished | undefined {
  if (!existsSync(note)) return undefined;
  try {
    const { boot, since } = JSON.parse(
      readFileSync(note, 'utf8')
    ) as Partial<Unfinished>;
    if (typeof boot === 'string' && typeof since === 'number')
      return { boot, since };
  } catch {
    // Says nothing, so everything is in doubt.
  }
  return { boot: '', since: 0 };
}

/** Leaves a note that an install is under way, while the drive may not hold
 * all of it. Returns since when what was installed is in doubt: an install
 * began then, and the machine started again before the drive held it. An
 * install that only failed puts nothing in doubt.
 */
export function beginInstall(
  note: string,
  boot = thisBoot(),
  now = Date.now()
): number | undefined {
  const left = unfinished(note);
  if (left) return left.boot === boot ? undefined : left.since;
  mkdirSync(dirname(note), { recursive: true, mode: 0o700 });
  replaceFile(note, JSON.stringify({ boot, since: now }), 0o600);
  return undefined;
}

/** Takes the note away once the drive holds what was installed. */
export function finishInstall(note: string, held = settle): void {
  held(homedir());
  rmSync(note, { force: true });
}
