/** Nightly Ubuntu T3 distribution. Shared tool installation owns artifacts;
 * Workstation owns services. Never touches ~/.t3 or replaces an existing launcher.
 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { replaceFile, settle } from './durable';
import { workspaceRoot } from './global-config';
import { installedT3, latestT3, releaseFile, type Release } from './t3-release';
export function nativeT3Artifact(
  release: Release,
  architecture: string,
  platform: string = 'linux'
) {
  const { version } = release;
  if (
    !['linux-x64', 'linux-arm64', 'darwin-arm64'].includes(
      platform + '-' + architecture
    )
  )
    throw new Error('Unsupported T3 architecture.');
  const sha256 =
    release.assets[`t3-${version}-${platform}-${architecture}.tar.gz`] ?? '';
  if (
    !/^\d+\.\d+\.\d+(?:-nightly\.\d{8}\.\d+)?$/.test(version) ||
    !/^[a-f0-9]{64}$/.test(sha256)
  )
    throw new Error('Invalid T3 release.');
  const name = `t3-${version}-${platform}-${architecture}`;
  return {
    version,
    sha256,
    name,
    url: `https://github.com/pingdotgg/t3code/releases/download/v${version}/${name}.tar.gz`,
  };
}
export function managedT3(): { path: string; version: string } {
  const release = installedT3();
  if (!release) throw new Error('T3 installation missing.');
  const artifact = nativeT3Artifact(release, process.arch, process.platform);
  return {
    path: join(homedir(), '.local/share/personal/tools', artifact.name, 't3'),
    version: artifact.version,
  };
}
/** What an install reads from the network, and where it records the release. */
const PRODUCTION = {
  record: releaseFile,
  latest: (current: Release | undefined): Promise<Release> => latestT3(current),
  download: (url: string): Promise<Response> =>
    fetch(url, { signal: AbortSignal.timeout(120_000) }),
  settle,
};

/** Installs the latest, checksum-verified server archive on a worker and on
 * the manager, so both run the latest nightly. An archive or an installation
 * that does not match its checksum is put back: a power cut can leave either
 * cut short. The release is recorded last, once the drive holds its files, so
 * what is recorded can always start.
 */
export async function installNativeT3(
  scheduled = false,
  machine = PRODUCTION
): Promise<void> {
  if (!['linux', 'darwin'].includes(process.platform)) return;
  const record = machine.record();
  const current = installedT3(record);
  const release = await machine.latest(current).catch((error: unknown) => {
    if (current && !scheduled) return current;
    throw error;
  });
  if (scheduled && release === current) return;
  const artifact = nativeT3Artifact(release, process.arch, process.platform);
  const root = dirname(record);
  const archive = join(root, `${artifact.name}.tar.gz`);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!existsSync(archive) || sha256(readFileSync(archive)) !== artifact.sha256)
    await fetchArchive(artifact, archive, machine.download);
  const directory = join(root, artifact.name);
  if (!existsSync(directory) || !matchesArchive(archive, directory))
    unpackArchive(archive, directory);
  const version = spawnSync(join(directory, 't3'), ['--version'], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (
    version.status !== 0 ||
    version.stdout.trim() !== `t3 v${artifact.version}`
  )
    throw new Error('T3 executable verification failed.');
  machine.settle(root);
  replaceFile(record, JSON.stringify(release), 0o600);
}

const sha256 = (bytes: Buffer): string =>
  createHash('sha256').update(bytes).digest('hex');

async function fetchArchive(
  artifact: ReturnType<typeof nativeT3Artifact>,
  archive: string,
  download: (url: string) => Promise<Response>
): Promise<void> {
  const response = await download(artifact.url);
  if (!response.ok) throw new Error('Verified T3 artifact unavailable.');
  const bytes = Buffer.from(await response.arrayBuffer());
  if (sha256(bytes) !== artifact.sha256)
    throw new Error('T3 artifact checksum mismatch.');
  const partial = `${archive}.${process.pid}.partial`;
  writeFileSync(partial, bytes, { mode: 0o600 });
  renameSync(partial, archive);
}

/** Unpacks beside the installation and swaps them, so a T3 that runs from it
 * misses its files for no longer than two renames take.
 */
function unpackArchive(archive: string, directory: string): void {
  const staging = `${directory}.${process.pid}.staging`;
  const replaced = `${directory}.${process.pid}.replaced`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true, mode: 0o700 });
  try {
    const unpacked = spawnSync(
      'tar',
      [
        '--same-permissions',
        '--strip-components=1',
        '-xzf',
        archive,
        '-C',
        staging,
      ],
      { timeout: 120_000 }
    );
    if (unpacked.status !== 0 || !matchesArchive(archive, staging))
      throw new Error('T3 extraction failed.');
    if (existsSync(directory)) renameSync(directory, replaced);
    renameSync(staging, directory);
  } finally {
    rmSync(staging, { recursive: true, force: true });
    rmSync(replaced, { recursive: true, force: true });
  }
}

/** The release names its top directory as it likes (it was `t3-<version>-…`,
 * then `t3-linux-x64`), so the archive's members are compared with the
 * installation directory itself, below that top directory.
 */
function matchesArchive(archive: string, root: string): boolean {
  return (
    spawnSync(
      'python3',
      [join(workspaceRoot, 'bootstrap/verify-t3-archive.py'), archive, root],
      { timeout: 120_000 }
    ).status === 0
  );
}
