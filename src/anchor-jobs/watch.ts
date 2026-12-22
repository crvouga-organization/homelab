import {
  bucketStore,
  type FleetWatchServices,
  type WatchedRevision,
} from '../cli/fleet-watch';
import { connectedTo } from '../worker-parking';
import { fleet, secret } from '../fleet-config';
import { readWorkerReport, type PullStore } from '../pull/store';
import {
  inspectPullFleet,
  type FleetPullOverview,
  type WorkerPullOverview,
} from '../pull/watch';
import type { Bucket } from '../state/bucket';
import { discoverTailnet } from '../tailscale';
import type { Check, NodeReport, Runner } from '../types';
import { anchorJobChecks } from './record';

type Machine = { id: string; network?: { tailscaleName: string } };

/** What the anchor knows of each worker without a login on it: the checks of
 * the worker's own last pull, the age of that pull, and whether the machine
 * is on the tailnet now. The manager is not among them: it may sleep.
 */
export async function reportedHealth(
  store: PullStore,
  workers: readonly Machine[],
  run: Runner,
  now: Date
): Promise<NodeReport[]> {
  const [overview, { computers }] = await Promise.all([
    inspectPullFleet(
      store,
      workers.map((worker) => worker.id),
      now
    ),
    discoverTailnet(run),
  ]);
  // A tailnet that cannot be asked says nothing about any worker.
  const seen = computers.length > 0;
  return Promise.all(
    workers.map(async ({ id, network }): Promise<NodeReport> => {
      const pull = overview?.workers[id];
      if (!pull || pull.state === 'parked') return { node: id, checks: [] };
      const status = await readWorkerReport(store, id, fleet).catch(() => null);
      return {
        node: id,
        checks: [
          ...(status?.checks ?? []),
          ...pullFailure(id, pull, status !== null),
          ...(seen && network && !connectedTo(network.tailscaleName, computers)
            ? [offline(id)]
            : []),
        ],
      };
    })
  );
}

/** `pending` with a report is a worker about to take a new deployment. */
function pullFailure(
  id: string,
  pull: WorkerPullOverview,
  reported: boolean
): Check[] {
  if (pull.state === 'converged') return [];
  if (pull.state === 'pending' && reported) return [];
  return [silent(id, pull.failureCode ?? 'WORKER_PULL_FAILED')];
}

const silent = (id: string, summary: string): Check => ({
  id: 'worker:pull-sync',
  status: 'fail',
  summary,
  remedy: {
    action: `Check that ${id} is on, then read journalctl -u homelab-worker-pull there.`,
  },
});

const offline = (id: string): Check => ({
  id: 'worker:online',
  status: 'fail',
  summary: 'WORKER_OFFLINE',
  remedy: {
    action: `${id} is not connected to the tailnet. Check its power and network; park it (homelab park --id ${id}) when it is to stay off.`,
  },
});

/** `anchor:releases` once it fails: an anchor that no longer brings releases
 * to the fleet is unhealthy, and whoever is notified hears of it.
 */
async function stuckReleases(store: PullStore, now: Date): Promise<Check[]> {
  const checks = await anchorJobChecks(store, fleet, now).catch(() => []);
  return checks.filter(
    (check) => check.id === 'anchor:releases' && check.status === 'fail'
  );
}

/** The revision the bucket names, applied once every worker runs it. */
export function publishedRevision(
  overview: FleetPullOverview
): WatchedRevision {
  const pulls = Object.values(overview.workers);
  const applied = pulls.every(({ state }) =>
    ['converged', 'parked'].includes(state)
  );
  return {
    approved: overview.revision,
    applied: applied ? overview.revision : null,
  };
}

/** The services of `notify` in a fleet with an anchor: everything comes from
 * the bucket and the tailnet, so the anchor and a person at the manager see
 * the same.
 */
export function reportedWatchServices(
  bucket: Bucket | null,
  store: PullStore,
  run: Runner,
  now: () => Date = () => new Date()
): FleetWatchServices {
  const inspect = () =>
    inspectPullFleet(
      store,
      fleet.workers.map((worker) => worker.id),
      now()
    );
  return {
    notify: fleet.notify,
    revision: async () => {
      const overview = await inspect();
      return overview && publishedRevision(overview);
    },
    pullStatus: inspect,
    status: async () => {
      const [reports, stuck] = await Promise.all([
        reportedHealth(store, fleet.workers, run, now()),
        stuckReleases(store, now()),
      ]);
      return reports.map((report) =>
        report.node === fleet.anchor
          ? { ...report, checks: [...report.checks, ...stuck] }
          : report
      );
    },
    store: bucketStore(bucket),
    secrets: secret,
    send: fetch,
    now,
  };
}
