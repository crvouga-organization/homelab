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
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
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
/** Installs the latest, checksum-verified server archive on a worker and on
 * the manager, so both run the latest nightly.
 */
export async function installNativeT3(scheduled = false): Promise<void> {
  if (!['linux', 'darwin'].includes(process.platform)) return;
  const current = installedT3();
  const release = await latestT3(current).catch((error: unknown) => {
    if (current && !scheduled) return current;
    throw error;
  });
  if (scheduled && release === current) return;
  const artifact = nativeT3Artifact(release, process.arch, process.platform);
  const root = join(homedir(), '.local/share/personal/tools');
  const archive = join(root, `${artifact.name}.tar.gz`);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!existsSync(archive)) {
    const response = await fetch(artifact.url, {
      signal: AbortSignal.timeout(120_000),
    });
    if (!response.ok) throw new Error('Verified T3 artifact unavailable.');
    const bytes = Buffer.from(await response.arrayBuffer());
    if (createHash('sha256').update(bytes).digest('hex') !== artifact.sha256)
      throw new Error('T3 artifact checksum mismatch.');
    writeFileSync(`${archive}.${process.pid}.partial`, bytes, { mode: 0o600 });
    renameSync(`${archive}.${process.pid}.partial`, archive);
  }
  if (
    createHash('sha256').update(readFileSync(archive)).digest('hex') !==
    artifact.sha256
  )
    throw new Error(
      'T3 cached artifact drift; preserve running service and review maintenance recovery.'
    );
  const directory = join(root, artifact.name);
  if (!existsSync(directory)) {
    const staging = join(root, `${artifact.name}.${process.pid}.staging`);
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true, mode: 0o700 });
    try {
      if (
        spawnSync(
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
        ).status !== 0
      )
        throw new Error('T3 extraction failed.');
      verifyArchive(archive, staging);
      renameSync(staging, directory);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  } else verifyArchive(archive, directory);
  const version = spawnSync(join(directory, 't3'), ['--version'], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (
    version.status !== 0 ||
    version.stdout.trim() !== `t3 v${artifact.version}`
  )
    throw new Error('T3 executable verification failed.');
  const temporary = releaseFile() + '.' + process.pid;
  writeFileSync(temporary, JSON.stringify(release), { mode: 0o600 });
  renameSync(temporary, releaseFile());
}

/** The release names its top directory as it likes (it was `t3-<version>-…`,
 * then `t3-linux-x64`), so the archive's members are compared with the
 * installation directory itself, below that top directory.
 */
function verifyArchive(archive: string, root: string): void {
  if (
    spawnSync(
      'python3',
      [join(workspaceRoot, 'bootstrap/verify-t3-archive.py'), archive, root],
      { timeout: 120_000 }
    ).status !== 0
  )
    throw new Error(
      'Managed T3 files differ from the verified artifact; maintenance is required.'
    );
}
