import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseDefinition } from '../definition';
import { latestVersion, releaseRevision } from '../homelabd/releases';
import {
  defaultBranchHolds,
  prepareSource,
  supersedes,
} from '../machine/source';
import {
  publishDeployment,
  readCurrentPointer,
  readDeploymentManifest,
  readWorkerReport,
  type PullStore,
} from '../pull/store';
import {
  staleVerification,
  type CurrentDeploymentPointer,
  type WorkerDeploymentManifest,
  type WorkerPullStatus,
} from '../pull/types';
import { installRelease, sourceRepository } from '../release-install';
import {
  bundleRevision,
  sweepTransferBundles,
  type RevisionBundle,
} from '../revision-bundle';
import type { Runner } from '../types';
import { failedLook, type ReleaseRecord } from './record';

type Refused = { code: string };

/** Where releases come from. Each step answers a code when it is refused. */
export interface ReleaseSource {
  /** The version of the newest release, or null when GitHub did not say. */
  latest: () => Promise<string | null>;
  /** The commit of a release whose digest and attestation both hold. */
  verify: (version: string) => Promise<string | Refused>;
  /** The snapshot of a commit on the source repository's default branch. */
  bundle: (revision: string) => Promise<RevisionBundle | Refused>;
}

/** One look for a release. The newest one is published to every worker with
 * the configuration they already run, as the deployment the manager would
 * publish: the canary still takes it first, and running agent turns are kept.
 *
 * A revision the manager chose by hand (`--revision`, `--rollback`) stands
 * until a release appears that is newer than the one it was chosen over.
 * A release earlier than the newest one the anchor has dealt with is never
 * offered: the fleet goes back only when a person takes it back.
 */
export async function followReleases(
  store: PullStore,
  last: ReleaseRecord | undefined,
  source: ReleaseSource,
  now: Date
): Promise<ReleaseRecord> {
  const checkedAt = now.toISOString();
  const found = await newest(last, source);
  const outcome =
    'code' in found ? found : await offer(store, last, { found, source, now });
  if (!('code' in outcome)) return { checkedAt, ...outcome };
  return failedLook(last, checkedAt, outcome.code);
}

interface Release {
  release: string;
  revision: string;
}

type Settled = Release & { outcome: 'current' | 'published' | 'held' };

/** The newest release and its commit, verified once. */
async function newest(
  last: ReleaseRecord | undefined,
  source: ReleaseSource
): Promise<Release | Refused> {
  const release = await source.latest();
  if (!release) return { code: 'ANCHOR_RELEASE_LOOKUP_FAILED' };
  if (last?.release === release && last.revision)
    return { release, revision: last.revision };
  // What GitHub calls the newest release can move back: a release deleted,
  // or an earlier one published again. The fleet never follows it there.
  if (last?.release && last.revision && earlier(release, last.release))
    return { release: last.release, revision: last.revision };
  const revision = await source.verify(release);
  return typeof revision === 'string' ? { release, revision } : revision;
}

/** Whether release `a` comes before release `b`: `1.9.0` before `1.10.0`. */
function earlier(a: string, b: string): boolean {
  const [left, right] = [a, b].map((version) => version.split('.').map(Number));
  for (let part = 0; part < 3; part += 1) {
    const difference = (left![part] ?? 0) - (right![part] ?? 0);
    if (difference !== 0) return difference < 0;
  }
  return false;
}

/** Publishes the release unless the fleet has it or is to stay without it. */
async function offer(
  store: PullStore,
  last: ReleaseRecord | undefined,
  { found, source, now }: { found: Release; source: ReleaseSource; now: Date }
): Promise<Settled | Refused> {
  const pointer = await readCurrentPointer(store);
  if (!pointer) return { code: 'ANCHOR_NO_DEPLOYMENT' };
  if (pointer.revision === found.revision)
    return { ...found, outcome: 'current' };
  const offered = !last?.release || last.release === found.release;
  if (pointer.pinned && offered) return { ...found, outcome: 'held' };
  const manifest = await readDeploymentManifest(store, pointer.deploymentId);
  if (!manifest) return { code: 'ANCHOR_DEPLOYMENT_INVALID' };
  const bundle = await source.bundle(found.revision);
  if ('code' in bundle) return bundle;
  return (await publish(store, { pointer, manifest, bundle, now }))
    ? { ...found, outcome: 'published' }
    : { code: 'ANCHOR_DEPLOYMENT_CHANGED' };
}

/** False when the manager published something else in the meantime: the next
 * look starts from that.
 */
async function publish(
  store: PullStore,
  {
    pointer,
    manifest,
    bundle,
    now,
  }: {
    pointer: CurrentDeploymentPointer;
    manifest: WorkerDeploymentManifest;
    bundle: RevisionBundle;
    now: Date;
  }
): Promise<boolean> {
  const canary = await canaryOf(store, manifest, now);
  const current = await readCurrentPointer(store);
  if (
    current?.deploymentId !== pointer.deploymentId ||
    current.publishedAt !== pointer.publishedAt
  )
    return false;
  await publishDeployment(
    store,
    {
      revision: bundle.revision,
      sourceRepository: manifest.sourceRepository,
      config: manifest.config,
      ...(manifest.clientSettings === undefined
        ? {}
        : { clientSettings: manifest.clientSettings }),
      restartBusy: false,
      allowMiseDowngrade: false,
      parkedWorkers: manifest.parkedWorkers,
      ...(canary ? { canary } : {}),
      bundleBytes: bundle.bytes,
      bundleSha256: bundle.digest,
    },
    now
  );
  return true;
}

/** The worker converge would send a new revision to first: the declared
 * canary, else the first worker, that has reported lately and does not fail
 * by itself. One that is switched off, or that has a fault no release can
 * mend, would hold every other worker back for good. When no worker is left,
 * the first choice stands.
 */
async function canaryOf(
  store: PullStore,
  manifest: WorkerDeploymentManifest,
  now: Date
): Promise<string | undefined> {
  const definition = parseDefinition(JSON.parse(manifest.config));
  const { canary, workers } = definition;
  const awake = workers
    .map((worker) => worker.id)
    .filter((id) => !manifest.parkedWorkers.includes(id));
  const order = canary && awake.includes(canary) ? [canary, ...awake] : awake;
  const reports = (
    await Promise.all(
      order.map((id) =>
        readWorkerReport(store, id, definition).catch(() => null)
      )
    )
  ).filter((report) => report !== null);
  const lately = reports.filter((report) => seen(report, now));
  const proven = new Set(reports.flatMap(converged));
  const able = lately.find(
    ({ status, deploymentId }) =>
      status !== 'failed' || !proven.has(deploymentId)
  );
  return (able ?? lately[0])?.node ?? order[0];
}

/** Whether a worker has shown itself lately: by a verification, or by saying
 * that it waits for the canary, when its last verification grows old. */
const seen = ({ verifiedAt, waiting }: WorkerPullStatus, now: Date): boolean =>
  !staleVerification(verifiedAt, now) ||
  (waiting !== undefined && !staleVerification(waiting.at, now));

/** The deployments a worker is known to have converged on. A worker that
 * fails one of them has a fault of its own: the deployment is good. */
const converged = (report: WorkerPullStatus): string[] => [
  ...(report.status === 'converged' ? [report.deploymentId] : []),
  ...(report.lastVerifiedDeploymentId ? [report.lastVerifiedDeploymentId] : []),
];

/** The published revision when it comes after `revision` in the source
 * repository's history, or null: what the fleet runs is never taken back by
 * a manager that slept through a release.
 */
export async function laterRevision(
  store: PullStore | null,
  revision: string,
  root: string,
  run: Runner
): Promise<string | null> {
  const pointer = store && (await readCurrentPointer(store).catch(() => null));
  return pointer && (await supersedes(root, pointer.revision, revision, run))
    ? pointer.revision
    : null;
}

/** Writing a bundle is stopped long before this. */
const ABANDONED_BUNDLE_MS = 60 * 60 * 1000;

/** GitHub's releases of the repository this package names, and the anchor's
 * own clone of the fleet's source repository under `root`.
 */
export function githubReleases(root: string, run: Runner): ReleaseSource {
  const repository = sourceRepository();
  return {
    latest: async () =>
      repository ? latestVersion(repository, run) : Promise.resolve(null),
    verify: (version) =>
      Promise.resolve(verifiedRevision(repository ?? '', version)),
    bundle: async (revision) => {
      await sweepTransferBundles(root, ABANDONED_BUNDLE_MS);
      // The guard converge has: the fleet runs merged revisions only.
      if ((await defaultBranchHolds(root, revision, run)) !== 'merged')
        return { code: 'FLEET_REVISION_UNMERGED' };
      const source = await prepareSource(root, revision, run);
      const bundle =
        source && (await bundleRevision({ root, source, revision }, run));
      return bundle || { code: 'FLEET_SOURCE_UNAVAILABLE' };
    },
  };
}

function verifiedRevision(
  repository: string,
  version: string
): string | Refused {
  const prefix = mkdtempSync(join(tmpdir(), 'homelab-release-'));
  try {
    let revision: string | null = null;
    const installed = installRelease({
      name: 'homelab',
      prefix,
      version,
      repository,
      dependencies: false,
      place: (unpacked) => {
        revision = releaseRevision(unpacked);
        return revision && join(prefix, revision);
      },
    });
    if (!installed.ok) return { code: installed.code };
    return revision ?? { code: 'RELEASE_INSTALL_FAILED' };
  } finally {
    rmSync(prefix, { recursive: true, force: true });
  }
}
