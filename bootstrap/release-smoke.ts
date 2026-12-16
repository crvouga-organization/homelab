/**
 * Installs a packed release the way a worker does and runs it, before the
 * Release workflow publishes that same tarball. The tarball must match the
 * digest in SHA256SUMS beside it, unpack to `homelab-<version>/`, install its
 * locked dependencies and start: a file left out, a digest that does not
 * match or a launcher that fails on this Node fails here, never on a worker.
 *
 *   bun bootstrap/release-smoke.ts <tarball> <version> <commit>
 *
 * It runs in an empty directory, outside any project, so it reads no
 * fleet.json and contacts no machine.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

export interface Ran {
  status: number | null;
  stdout: string;
  stderr: string;
}

export interface Expected {
  version: string;
  /** The commit the release workflow stamped as `gitHead`. */
  commit: string;
}

function run(command: string[], cwd: string): Ran {
  const result = spawnSync(command[0]!, command.slice(1), {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, HOMELAB_CONFIG: '' },
  });
  return {
    status: result.error ? null : result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function must(ran: Ran, what: string): string {
  if (ran.status !== 0)
    throw new Error(
      `${what} failed (exit ${ran.status ?? 'not started'}): ${ran.stderr.trim().split('\n').slice(-3).join(' ')}`
    );
  return ran.stdout;
}

/** The digest SHA256SUMS beside the tarball gives it, or an error. */
function listedDigest(tarball: string): string {
  const sums = join(dirname(tarball), 'SHA256SUMS');
  if (!existsSync(sums)) throw new Error('No SHA256SUMS beside the tarball.');
  const line = readFileSync(sums, 'utf8')
    .split('\n')
    .map((l) => l.trim().split(/\s+\*?/))
    .find(([, name]) => name === basename(tarball));
  if (!line?.[0])
    throw new Error(`SHA256SUMS does not list ${basename(tarball)}.`);
  return line[0];
}

/** Check, unpack, install and run the release tarball. */
export function smoke(tarball: string, expected: Expected): void {
  const digest = createHash('sha256')
    .update(readFileSync(tarball))
    .digest('hex');
  if (digest !== listedDigest(tarball))
    throw new Error(`The tarball does not match its digest in SHA256SUMS.`);
  const directory = mkdtempSync(join(tmpdir(), 'homelab-smoke-'));
  try {
    must(
      run(['tar', '-xzf', resolve(tarball), '-C', directory], directory),
      'tar'
    );
    const root = join(directory, `homelab-${expected.version}`);
    if (!existsSync(join(root, 'package.json')))
      throw new Error(
        `The tarball does not unpack to homelab-${expected.version}/.`
      );
    if (existsSync(join(root, 'bun.lock')))
      must(
        run(['bun', 'install', '--frozen-lockfile', '--production'], root),
        'bun install'
      );
    const homelab = join(root, 'bin', 'homelab.mjs');
    if (!existsSync(homelab))
      throw new Error('The release has no bin/homelab.mjs.');
    const version = must(
      run(['node', homelab, '--version'], directory),
      'homelab --version'
    );
    if (!version.includes(expected.version))
      throw new Error(
        `homelab --version printed "${version.trim()}", not ${expected.version}.`
      );
    if (!version.includes(expected.commit.slice(0, 7)))
      throw new Error(
        `homelab --version names no commit ${expected.commit.slice(0, 7)}.`
      );
    const example = must(
      run(['node', homelab, 'state', '--example'], directory),
      'homelab state --example'
    );
    const parsed = JSON.parse(example) as { $schema?: unknown };
    if (typeof parsed.$schema !== 'string')
      throw new Error('The example fleet.json names no schema.');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [tarball, version, commit] = process.argv.slice(2);
  if (!tarball || !version || !commit) {
    console.error(
      'Usage: bun bootstrap/release-smoke.ts <tarball> <version> <commit>'
    );
    process.exit(2);
  }
  smoke(tarball, { version, commit });
  console.log(`${tarball} unpacks, installs and runs: homelab ${version}`);
}
