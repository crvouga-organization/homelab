/**
 * Installs one published release of homelab where the manager's schedule
 * runs it: `<prefix>/node_modules/<name>`, the place an npm install used to
 * put it, so a schedule installed by an earlier release still finds its entry
 * point there.
 *
 *   bun src/release-install.ts --name <name> --prefix <dir> --version <X.Y.Z|latest>
 *
 * A release is a GitHub Release of the source repository (`repository` in
 * package.json): the tarball, SHA256SUMS and the build-provenance attestation
 * of the tarball. The tarball must match its digest and its attestation must
 * name the release workflow of that repository before anything is unpacked.
 * The release then installs its own locked dependencies, without running
 * their scripts, and replaces the installed one in a single rename. Any
 * failure leaves the installed release as it was.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { PACKAGE_ROOT } from './package-info';

export const RELEASE_TARBALL = /^homelab-(\d+\.\d+\.\d+)\.tar\.gz$/;

/** `owner/name` of the repository the package says it was published from. */
export function sourceRepository(root = PACKAGE_ROOT): string | null {
  try {
    const manifest = JSON.parse(
      readFileSync(join(root, 'package.json'), 'utf8')
    ) as { repository?: unknown };
    const field = manifest.repository;
    const url =
      typeof field === 'string'
        ? field
        : typeof field === 'object' && field !== null
          ? (field as { url?: unknown }).url
          : null;
    if (typeof url !== 'string') return null;
    const match =
      /^(?:github:|https:\/\/github\.com\/|git\+https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(
        url
      );
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

/** The digest SHA256SUMS lists for a file, or null. */
export function listedDigest(sums: string, file: string): string | null {
  for (const line of sums.split('\n')) {
    const [digest, name] = line.trim().split(/\s+\*?/);
    if (name === file && digest && /^[a-f0-9]{64}$/.test(digest)) return digest;
  }
  return null;
}

export interface InstallInput {
  name: string;
  prefix: string;
  /** An exact `X.Y.Z`, or `latest`. */
  version: string;
  repository: string;
  /** Where the unpacked release goes, from the version it carries and the
   * directory it was unpacked to; null refuses it. Default:
   * `<prefix>/node_modules/<name>`.
   */
  place?: (unpacked: string, version: string) => string | null;
  /** False leaves out the release's dependencies: it is only read. */
  dependencies?: boolean;
  /** Runs one command; true when it exits 0. */
  run?: (command: string[], cwd: string) => boolean;
}

/** How long one command of an install may take, and an install at most: it
 * downloads, verifies, unpacks and installs dependencies. Whoever starts the
 * installer waits longer than all of them, so it always ends by itself and
 * removes what it staged.
 */
const STEP_TIMEOUT_MS = 300_000;
const STEPS = 4;
export const INSTALL_TIMEOUT_MS = STEPS * STEP_TIMEOUT_MS + 60_000;

function defaultRun(command: string[], cwd: string): boolean {
  const result = spawnSync(command[0]!, command.slice(1), {
    cwd,
    stdio: 'ignore',
    timeout: STEP_TIMEOUT_MS,
  });
  return !result.error && result.status === 0;
}

type Outcome = { ok: true; version: string } | { ok: false; code: string };
type Run = (command: string[], cwd: string) => boolean;

/** Download the release's assets; the tarball's name and version, or a code. */
function download(
  input: InstallInput,
  run: Run,
  staging: string,
  directory: string
): { tarball: string; version: string } | { code: string } {
  const tag = input.version === 'latest' ? [] : [`v${input.version}`];
  const patterns = [
    'homelab-*.tar.gz',
    'homelab-*.tar.gz.sigstore.json',
    'SHA256SUMS',
  ].flatMap((pattern) => ['--pattern', pattern]);
  const fetched = run(
    [
      'gh',
      'release',
      'download',
      ...tag,
      '--repo',
      input.repository,
      ...patterns,
      '--dir',
      directory,
    ],
    staging
  );
  if (!fetched) return { code: 'RELEASE_DOWNLOAD_FAILED' };
  const tarballs = readdirSync(directory).filter((file) =>
    RELEASE_TARBALL.test(file)
  );
  const version =
    tarballs.length === 1 ? RELEASE_TARBALL.exec(tarballs[0]!)![1]! : null;
  const complete =
    version !== null &&
    (input.version === 'latest' || version === input.version) &&
    existsSync(join(directory, 'SHA256SUMS')) &&
    existsSync(join(directory, `${tarballs[0]}.sigstore.json`));
  return complete
    ? { tarball: tarballs[0]!, version }
    : { code: 'RELEASE_ASSETS_INVALID' };
}

/** The digest, then the attestation; a code when either does not hold. */
function verify(
  input: InstallInput,
  run: Run,
  directory: string,
  tarball: string
): string | null {
  const path = join(directory, tarball);
  const digest = createHash('sha256').update(readFileSync(path)).digest('hex');
  const sums = readFileSync(join(directory, 'SHA256SUMS'), 'utf8');
  if (digest !== listedDigest(sums, tarball)) return 'RELEASE_DIGEST_MISMATCH';
  const attested = run(
    [
      'gh',
      'attestation',
      'verify',
      path,
      '--repo',
      input.repository,
      '--bundle',
      join(directory, `${tarball}.sigstore.json`),
      '--signer-workflow',
      `${input.repository}/.github/workflows/release.yml`,
    ],
    directory
  );
  return attested ? null : 'RELEASE_ATTESTATION_FAILED';
}

/** Unpack the verified tarball and, unless left out, install its locked
 * dependencies.
 */
function unpack(
  run: Run,
  staging: string,
  { tarball, version }: { tarball: string; version: string },
  dependencies: boolean
): { root: string } | { code: string } {
  if (!run(['tar', '-xzf', tarball, '-C', staging], staging))
    return { code: 'RELEASE_UNPACK_FAILED' };
  const root = join(staging, `homelab-${version}`);
  if (!existsSync(join(root, 'package.json')))
    return { code: 'RELEASE_UNPACK_FAILED' };
  // This process's own Bun, not a shim: a mise shim would read the
  // release's mise.toml, which nobody has trusted.
  const install = [
    process.execPath,
    'install',
    '--frozen-lockfile',
    '--production',
    '--ignore-scripts',
  ];
  if (dependencies && existsSync(join(root, 'bun.lock')) && !run(install, root))
    return { code: 'RELEASE_DEPENDENCIES_FAILED' };
  return { root };
}

/** Put the release in place of the installed one, or put that one back. */
function swap(unpacked: string, target: string, staging: string): boolean {
  const previous = join(staging, 'previous');
  mkdirSync(dirname(target), { recursive: true });
  if (existsSync(target)) renameSync(target, previous);
  try {
    renameSync(unpacked, target);
    return true;
  } catch {
    if (existsSync(previous)) renameSync(previous, target);
    return false;
  }
}

/** Install the release; returns its version, or the reason it was refused. */
export function installRelease(input: InstallInput): Outcome {
  const run = input.run ?? defaultRun;
  if (input.version !== 'latest' && !/^\d+\.\d+\.\d+$/.test(input.version))
    return { ok: false, code: 'RELEASE_VERSION_INVALID' };
  mkdirSync(input.prefix, { recursive: true });
  const staging = mkdtempSync(join(input.prefix, '.release-'));
  try {
    const directory = join(staging, 'download');
    mkdirSync(directory);
    const assets = download(input, run, staging, directory);
    if ('code' in assets) return { ok: false, code: assets.code };
    const refused = verify(input, run, directory, assets.tarball);
    if (refused) return { ok: false, code: refused };
    const tarball = join(directory, assets.tarball);
    const unpacked = unpack(
      run,
      staging,
      { tarball, version: assets.version },
      input.dependencies !== false
    );
    if ('code' in unpacked) return { ok: false, code: unpacked.code };
    const target = input.place
      ? input.place(unpacked.root, assets.version)
      : join(input.prefix, 'node_modules', input.name);
    if (target === null) return { ok: false, code: 'RELEASE_INSTALL_FAILED' };
    return swap(unpacked.root, target, staging)
      ? { ok: true, version: assets.version }
      : { ok: false, code: 'RELEASE_INSTALL_FAILED' };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function argument(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const name = argument(args, '--name');
  const prefix = argument(args, '--prefix');
  const version = argument(args, '--version');
  const repository = sourceRepository();
  const result =
    name && prefix && version && repository
      ? installRelease({ name, prefix, version, repository })
      : ({ ok: false, code: 'RELEASE_USAGE' } as const);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = result.ok ? 0 : 1;
}
