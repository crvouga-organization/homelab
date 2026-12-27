/** Compare homelabd's verified release with the running pull agent's evidence.
 * This process never takes the worker operation lock or publishes a receipt.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { idsOf } from '../../bootstrap/worker-renames';
import {
  pullStore,
  readCurrentPointer,
  readDeploymentManifest,
  readWorkerReport,
  type PullStore,
} from '../pull/store';
import {
  staleVerification,
  type WorkerDeploymentManifest,
  type WorkerPullStatus,
} from '../pull/types';
import { sourceRepository } from '../release-install';
import { runCommand } from '../runner';
import { readBucket } from '../state/bucket';
import { tick, type TickInput } from './tick';

interface Trial extends Pick<
  TickInput,
  'node' | 'repository' | 'run' | 'runSync' | 'now'
> {
  store: PullStore;
}

function isActiveCanary(manifest: WorkerDeploymentManifest, node: string) {
  const names = idsOf(manifest.config, node);
  const named = (id: string) => names.includes(id);
  return (
    manifest.canary &&
    named(manifest.canary) &&
    !manifest.parkedWorkers.some(named) &&
    (!manifest.targetWorkers || manifest.targetWorkers.some(named))
  );
}

function verifiedPull(
  report: WorkerPullStatus | null,
  manifest: WorkerDeploymentManifest,
  now: Date
) {
  return (
    report?.deploymentId === manifest.id &&
    report.revision === manifest.revision &&
    report.configSha256 === manifest.configSha256 &&
    report.status === 'converged' &&
    report.ok &&
    !staleVerification(report.verifiedAt, now)
  );
}

export async function reportCanary(input: Trial) {
  const { node, store } = input;
  const pointer = await readCurrentPointer(store);
  if (!pointer) return { action: 'no-deployment' } as const;
  const manifest = await readDeploymentManifest(store, pointer.deploymentId);
  if (!manifest || manifest.revision !== pointer.revision)
    return { action: 'failed', code: 'HOMELABD_INVALID_DEPLOYMENT' } as const;
  if (!isActiveCanary(manifest, node)) return { action: 'skipped' } as const;

  // Even a verified tarball must never replace a Git checkout the pull
  // agent might be using. In particular the two commits can be identical.
  const root = mkdtempSync(join(tmpdir(), 'homelabd-report-'));
  try {
    // The pull can complete during a long download. Share the receipt
    // tick reads after attestation, and surface any bucket read failure.
    let receipt: Promise<WorkerPullStatus | null> | undefined;
    const readReport = () =>
      (receipt ??= readWorkerReport(store, node, manifest.config));
    const result = await tick({
      ...input,
      root,
      canaries: [node],
      soakMs: 0,
      dependencies: false,
      readReport,
    });
    if (result.action === 'no-release') return result;
    if (result.action !== 'ready') {
      const { version: release, ...outcome } = result;
      return { ...outcome, release };
    }
    const report = await readReport();
    const current = await readCurrentPointer(store);
    if (
      current?.deploymentId !== pointer.deploymentId ||
      current.publishedAt !== pointer.publishedAt
    )
      return { action: 'superseded' } as const;

    const now = input.now?.() ?? new Date();
    return {
      action: 'compared',
      release: result.version,
      revision: result.revision,
      publishedRevision: manifest.revision,
      pinned: pointer.pinned === true,
      matchesDeployment: result.revision === manifest.revision,
      deploymentVerified: verifiedPull(report, manifest, now),
    } as const;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function main() {
  const node = process.env['HOMELAB_NODE'];
  const repository = sourceRepository();
  const store = pullStore(
    readBucket(join(homedir(), '.config/homelab/worker-bucket.json'))
  );
  if (!node || !repository || !store)
    return { action: 'failed', code: 'HOMELABD_NOT_CONFIGURED' } as const;
  return reportCanary({ node, repository, store, run: runCommand });
}

if (import.meta.main) {
  const result = await main().catch(() => ({
    action: 'failed',
    code: 'HOMELABD_REPORT_FAILED',
  }));
  const failed = result.action === 'failed' || result.action === 'no-release';
  // A timed-out bucket request can still be outstanding.
  process.stdout.write(
    JSON.stringify({ version: 1, reportOnly: true, ...result }) + '\n',
    () => process.exit(failed ? 1 : 0)
  );
}
