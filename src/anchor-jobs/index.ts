import { join } from 'node:path';
import {
  fleetWatch,
  watchFailures,
  type FleetWatchServices,
} from '../cli/fleet-watch';
import type { FleetDefinition } from '../definition';
import { secretVia } from '../fleet-config';
import type { PullStore } from '../pull/store';
import { sourceRepository } from '../release-install';
import { scheduleIntervals } from '../schedule-check';
import type { Bucket } from '../state/bucket';
import type { Runner } from '../types';
import { dispatchCatchUp, type CatchUpServices } from './catch-up';
import {
  due,
  failedLook,
  readJobs,
  readSchedule,
  writeJobs,
  type AnchorJobs,
  type ReleaseRecord,
} from './record';
import { followReleases, githubReleases, type ReleaseSource } from './releases';
import { reportedWatchServices } from './watch';

/** The fleet's jobs that must run while the manager sleeps: publishing a new
 * release, and watching the fleet. The anchor's pull agent asks for them
 * every time it wakes, before it pulls, and each runs at its own interval
 * (`manager.schedule` in fleet.json). They have no unit of their own: a
 * worker that becomes the anchor starts them, and one that no longer is
 * stops, with nothing to install or remove.
 */
export interface AnchorJobServices {
  store: PullStore;
  releases: ReleaseSource;
  watch: FleetWatchServices;
  now: () => Date;
  /** Writes one line to the journal of the pull agent. */
  log: (line: string) => void;
  /** Starts catch-up.yml when main has moved past the newest release.
   * Absent, the anchor never dispatches. */
  catchUp?: CatchUpServices;
}

export function anchorJobServices(
  bucket: Bucket,
  store: PullStore,
  home: string,
  run: Runner
): AnchorJobServices {
  return {
    store,
    releases: githubReleases(
      join(home, '.local/share/personal/fleet/anchor'),
      run
    ),
    watch: reportedWatchServices(bucket, store, run),
    now: () => new Date(),
    log: (line) => process.stderr.write(`homelab-worker-pull: ${line}\n`),
    // Only with a token that may dispatch workflows does the anchor start
    // catch-up; without one, the half-hour schedule and pull requests do.
    catchUp: {
      repository: () => sourceRepository(),
      token: () => secretVia(run)('github-actions-token'),
    },
  };
}

/** Runs the jobs that are due on the worker `node`; null on any worker that
 * is not the anchor. One job that fails never keeps the other from running.
 */
export async function runAnchorJobs(
  node: string,
  definition: Pick<FleetDefinition, 'anchor' | 'manager'>,
  services: AnchorJobServices
): Promise<AnchorJobs | null> {
  if (definition.anchor !== node) return null;
  const { store } = services;
  const now = services.now();
  const { syncSeconds, watchMinutes } = scheduleIntervals(definition.manager);
  const before = await readJobs(store);
  // Another anchor's record says nothing about this one's jobs.
  let jobs: AnchorJobs =
    before?.node === node
      ? before
      : {
          version: 1,
          node,
          ...(before?.releases ? { releases: before.releases } : {}),
        };
  const keep = async (next: Partial<AnchorJobs>): Promise<void> => {
    jobs = { ...jobs, ...next };
    await writeJobs(store, jobs);
  };
  const schedule = await readSchedule(store);
  if (
    schedule?.followReleases &&
    due(jobs.releases?.checkedAt, syncSeconds, now)
  )
    await releasesLook(services, jobs.releases, now, keep);
  if (due(jobs.watchedAt, watchMinutes * 60, now)) {
    const failing = watchFailures(await fleetWatch({}, services.watch));
    if (failing.length)
      services.log(`the watch of the fleet failed: ${failing.join(', ')}`);
    await keep({ watchedAt: now.toISOString(), watchFailing: failing });
  }
  return jobs;
}

/** One release look does both jobs: the newest release, and whether main
 * has moved past it without CI or a release. */
async function releasesLook(
  services: AnchorJobServices,
  last: ReleaseRecord | undefined,
  now: Date,
  keep: (next: Partial<AnchorJobs>) => Promise<void>
): Promise<void> {
  const releases = await look(services, last, now);
  await keep({ releases });
  if (!services.catchUp) return;
  const caughtUp = await dispatchCatchUp(releases, services.catchUp, now).catch(
    () => null
  );
  if (caughtUp) await keep({ releases: caughtUp });
}

const look = (
  { store, releases }: AnchorJobServices,
  last: ReleaseRecord | undefined,
  now: Date
): Promise<ReleaseRecord> =>
  followReleases(store, last, releases, now).catch(() =>
    failedLook(last, now.toISOString(), 'ANCHOR_RELEASE_FAILED')
  );
