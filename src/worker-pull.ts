import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { runLockedCommand as runCommand } from './runner';
import { readBucket } from './state/bucket';
import { pullStore } from './pull/store';
import { DEFAULT_DRIFT_CHECK_MS, reconcileWorker } from './pull/reconcile';
import { hostId } from './topology';
import { existsSync } from 'node:fs';
import { anchorJobServices, runAnchorJobs } from './anchor-jobs';
import { fleet, installedPath } from './fleet-config';
import { currentId } from '../bootstrap/worker-renames';
import type { Bucket } from './state/bucket';
import type { PullStore } from './pull/store';

/** Worker pull agent entrypoint invoked by homelab-worker-pull.service.
 * Reads ~/.config/homelab/worker-bucket.json (mode 0600), reconciles the
 * approved deployment locally, and writes structured status back to the bucket.
 */
async function main(): Promise<void> {
  const home = homedir();
  const node = process.env['HOMELAB_NODE']?.trim() || hostId(hostname());
  const bucketFile =
    process.env['HOMELAB_WORKER_BUCKET']?.trim() ||
    join(home, '.config/homelab/worker-bucket.json');
  const bucket = readBucket(bucketFile);
  const store = pullStore(bucket);
  if (!bucket || !store) {
    process.stderr.write(
      'homelab-worker-pull: no worker bucket configured at ~/.config/homelab/worker-bucket.json\n'
    );
    process.exitCode = 1;
    return;
  }
  const driftMinutes = Number(process.env['HOMELAB_PULL_DRIFT_MINUTES'] ?? '');
  const driftCheckIntervalMs =
    Number.isFinite(driftMinutes) && driftMinutes > 0
      ? driftMinutes * 60 * 1000
      : DEFAULT_DRIFT_CHECK_MS;
  // First: the anchor pulls the release it publishes in the same run.
  await anchorJobs(node, home, bucket, store);
  const force = process.argv.includes('--force');
  const outcome = await reconcileWorker({
    node,
    home,
    store,
    run: runCommand,
    driftCheckIntervalMs,
    force,
  });
  process.stdout.write(JSON.stringify({ version: 1, node, ...outcome }) + '\n');
  if (outcome.action === 'applied' && !outcome.status.ok) {
    process.exitCode = 1;
  }
}

/** A job that fails is recorded or, when the bucket does not answer, missed;
 * it never keeps a worker from converging.
 */
async function anchorJobs(
  node: string,
  home: string,
  bucket: Bucket,
  store: PullStore
): Promise<void> {
  // A worker that never converged holds no configuration yet.
  if (!existsSync(installedPath(home))) return;
  try {
    const id = currentId(fleet, node);
    if (fleet.anchor !== id) return;
    await runAnchorJobs(
      id,
      fleet,
      anchorJobServices(bucket, store, home, runCommand)
    );
  } catch {
    process.stderr.write(
      "homelab-worker-pull: this run missed the anchor's jobs; the next one tries again\n"
    );
  }
}

/** Ends the process once what it printed is written out. A request the bucket
 * never answered would otherwise keep it, and the operation lock with it.
 */
export async function endRun(): Promise<never> {
  await new Promise((done) => process.stdout.write('', done));
  process.exit();
}

if (import.meta.main) {
  await main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'pull failed';
    process.stderr.write(`homelab-worker-pull: ${message}\n`);
    process.exitCode = 1;
  });
  await endRun();
}
