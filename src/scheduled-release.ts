// The opt-in schedule runs this file from the exact release that installed it.
// Each tick converges with the newest release the manager has seen. That
// release is kept beside the scheduler's own, so a tick downloads one only
// when a newer one is published, and a failed install or converge leaves the
// installed scheduler available for retry or recovery.
import { spawnSync } from 'node:child_process';
import { readdirSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import {
  installReleaseCommand,
  publishedRelease,
  release,
  scheduledCommand,
  type Release,
} from './cli/fleet-sync-schedule';
import { machineRoot } from './cli/fleet-sync';
import { latestVersion } from './homelabd/releases';
import { PACKAGE_ROOT, packageInfo } from './package-info';
import { INSTALL_TIMEOUT_MS, sourceRepository } from './release-install';
import { runCommand } from './runner';

interface Following {
  /** Where the newest release seen is kept. Losing it costs a download. */
  kept: string;
  /** Where the release that runs this schedule is installed. */
  own: string;
  /** The version GitHub calls the latest, or null when it did not say. */
  latest: () => Promise<string | null>;
  execute: (args: string[], stage: 'install' | 'converge') => Promise<boolean>;
}

interface Installed {
  prefix: string;
  release: Release;
}

/** The release installed under a prefix, or null when it cannot be run: it
 * names no commit, or its entry point leaves the package.
 */
function installedRelease(prefix: string, name: string): Installed | null {
  try {
    const root = join(prefix, 'node_modules', name);
    const found = release(root);
    if (found.name !== name || !publishedRelease(found) || !found.bin)
      return null;
    const bin = realpathSync(resolve(root, found.bin));
    return bin.startsWith(realpathSync(root) + sep)
      ? { prefix, release: found }
      : null;
  } catch {
    return null;
  }
}

/** What an install that was killed left behind. */
function removeInterrupted(prefix: string): void {
  let names: string[];
  try {
    names = readdirSync(prefix);
  } catch {
    return;
  }
  for (const name of names)
    if (name.startsWith('.release-'))
      rmSync(join(prefix, name), { recursive: true, force: true });
}

/** The release to converge with. What GitHub calls the latest can move back
 * (a release deleted, or an earlier one published again); the fleet goes back
 * only when a person takes it back.
 */
async function newestRelease(
  name: string,
  { kept, own, latest, execute }: Following
): Promise<Installed | string> {
  const [newest] = [installedRelease(kept, name), installedRelease(own, name)]
    .filter((found) => found !== null)
    .sort((a, b) => Bun.semver.order(b.release.version, a.release.version));
  const version = await latest();
  if (!version) return 'SCHEDULE_RELEASE_INSTALL_FAILED';
  if (newest && Bun.semver.order(version, newest.release.version) <= 0)
    return newest;
  removeInterrupted(kept);
  if (!(await execute(installReleaseCommand(kept, name, version), 'install')))
    return 'SCHEDULE_RELEASE_INSTALL_FAILED';
  const installed = installedRelease(kept, name);
  return installed?.release.version === version
    ? installed
    : 'SCHEDULE_RELEASE_INVALID';
}

export async function followRelease(
  name: string,
  following: Following
): Promise<string | null> {
  const found = await newestRelease(name, following);
  if (typeof found === 'string') return found;
  const ok = await following.execute(
    [
      ...scheduledCommand(
        found.release,
        found.release.revision!,
        found.prefix
      ).slice(1),
      '--no-restart-busy',
      '--no-wait',
    ],
    'converge'
  );
  return ok ? null : 'SCHEDULE_RELEASE_CONVERGE_FAILED';
}

if (import.meta.main) {
  const { name } = packageInfo();
  const repository = sourceRepository();
  const code = await followRelease(name, {
    kept: join(machineRoot(), 'followed'),
    // <own>/node_modules/<name>, and a scoped name is two directories.
    own: resolve(PACKAGE_ROOT, '..', ...name.split('/').map(() => '..')),
    latest: async () =>
      repository ? latestVersion(repository, runCommand) : null,
    execute: async (args, stage) =>
      stage === 'install'
        ? (await runCommand(args, { timeoutMs: INSTALL_TIMEOUT_MS })).ok
        : spawnSync(args[0]!, args.slice(1), {
            stdio: 'inherit',
            timeout: 1_800_000,
          }).status === 0,
  });
  if (code) {
    console.error(
      JSON.stringify({
        ok: false,
        code,
        remedy:
          'Retry the schedule or run homelab converge --schedule enable --apply --yes from the project with the desired pinned release.',
      })
    );
    process.exitCode = 1;
  }
}
