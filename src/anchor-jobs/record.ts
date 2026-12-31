import { z } from 'zod';
import type { PullStore } from '../pull/store';
import { scheduleIntervals } from '../schedule-check';
import type { FleetDefinition } from '../definition';
import type { Check } from '../types';

/** What the manager asks of the anchor's jobs: whether it publishes each new
 * release to the fleet. Written by `converge --schedule` only.
 */
export const ANCHOR_SCHEDULE_OBJECT = 'anchor/schedule.json';
/** What the anchor's jobs last did. Written by the anchor only, so its age
 * says whether the anchor does the work.
 */
export const ANCHOR_JOBS_OBJECT = 'anchor/jobs.json';

const time = z.string().refine((value) => !Number.isNaN(Date.parse(value)));
const revision = z.string().regex(/^[a-f0-9]{40}$/);

const ScheduleSchema = z.object({
  version: z.literal(1),
  followReleases: z.boolean(),
  changedAt: time,
});
export type AnchorSchedule = z.infer<typeof ScheduleSchema>;

const JobsSchema = z.object({
  version: z.literal(1),
  node: z.string(),
  watchedAt: time.optional(),
  /** The checks of the last watch itself that failed. */
  watchFailing: z.array(z.string()).optional(),
  releases: z
    .object({
      checkedAt: time,
      /** `held`: a revision the manager chose stands until the next release. */
      outcome: z.enum(['current', 'published', 'held', 'failed']),
      code: z
        .string()
        .regex(/^[A-Z_]{1,64}$/)
        .optional(),
      /** The newest release the anchor dealt with, and its commit. */
      release: z.string().optional(),
      revision: revision.optional(),
      /** The main commit the anchor last started catch-up for, and when. */
      catchUpHead: revision.optional(),
      catchUpAt: time.optional(),
      /** `failed`: when the first of the failed looks in a row was. */
      failingSince: time.optional(),
    })
    .optional(),
});
export type AnchorJobs = z.infer<typeof JobsSchema>;
export type ReleaseRecord = NonNullable<AnchorJobs['releases']>;

function parse<T>(schema: z.ZodType<T>, text: string | null): T | null {
  try {
    const parsed = schema.safeParse(JSON.parse(text ?? 'null'));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const write = (store: PullStore, key: string, value: unknown): Promise<void> =>
  store.writeText(key, JSON.stringify(value, null, 2) + '\n');

export const readSchedule = async (
  store: PullStore
): Promise<AnchorSchedule | null> =>
  parse(ScheduleSchema, await store.readText(ANCHOR_SCHEDULE_OBJECT));

export const writeSchedule = (
  store: PullStore,
  followReleases: boolean,
  now: Date
): Promise<void> =>
  write(store, ANCHOR_SCHEDULE_OBJECT, {
    version: 1,
    followReleases,
    changedAt: now.toISOString(),
  } satisfies AnchorSchedule);

export const readJobs = async (store: PullStore): Promise<AnchorJobs | null> =>
  parse(JobsSchema, await store.readText(ANCHOR_JOBS_OBJECT));

export const writeJobs = (store: PullStore, jobs: AnchorJobs): Promise<void> =>
  write(store, ANCHOR_JOBS_OBJECT, jobs);

/** The record of a look that failed after `last`. What the last look settled
 * stands, so the next one tries again, and the time the failing began is
 * kept: one failed look is a hiccup, a day of them is a fleet that no longer
 * updates.
 */
export function failedLook(
  last: ReleaseRecord | undefined,
  checkedAt: string,
  code: string
): ReleaseRecord {
  const { release, revision, catchUpHead, catchUpAt } = last ?? {};
  return {
    checkedAt,
    outcome: 'failed',
    code,
    failingSince:
      last?.outcome === 'failed'
        ? (last.failingSince ?? last.checkedAt)
        : checkedAt,
    ...(release ? { release } : {}),
    ...(revision ? { revision } : {}),
    ...(catchUpHead ? { catchUpHead } : {}),
    ...(catchUpAt ? { catchUpAt } : {}),
  };
}

/** Whether a job that last ran at `at` is to run again. The pull agent asks
 * every two minutes, so a job runs within that of its interval.
 */
export function due(
  at: string | undefined,
  intervalSeconds: number,
  now: Date
): boolean {
  const age = now.getTime() - Date.parse(at ?? '');
  return !(age >= 0 && age < intervalSeconds * 1000);
}

/** How long the anchor may be silent. A pull that converges the anchor to a
 * new toolchain keeps its jobs waiting for as long as an hour.
 */
const SILENCE_SECONDS = 3900;

const recent = (at: string | undefined, interval: number, now: Date): boolean =>
  !due(at, 2 * interval + SILENCE_SECONDS, now);

/** Whether looks have failed for longer than the anchor may be silent. */
const lasting = (
  last: ReleaseRecord | undefined,
  interval: number,
  now: Date
): boolean =>
  now.getTime() - Date.parse(last?.failingSince ?? '') >
  (2 * interval + SILENCE_SECONDS) * 1000;

/** Whether this fleet's anchor watches the fleet now: until it does, the
 * manager keeps the jobs it had.
 */
export function anchorWatches(
  jobs: AnchorJobs | null,
  { anchor, manager }: Pick<FleetDefinition, 'anchor' | 'manager'>,
  now: Date
): boolean {
  return (
    jobs !== null &&
    jobs.node === anchor &&
    recent(jobs.watchedAt, scheduleIntervals(manager).watchMinutes * 60, now)
  );
}

/** `anchor:watch` and `anchor:releases`: what `check` says of the jobs. */
export async function anchorJobChecks(
  store: PullStore | null,
  definition: Pick<FleetDefinition, 'anchor' | 'manager'>,
  now: Date
): Promise<Check[]> {
  if (!store)
    return [
      failure('anchor:watch', 'ANCHOR_JOBS_NO_BUCKET', {
        action:
          'Name the fleet’s bucket under "state" in fleet.json, then run converge: the anchor reads its work from the bucket.',
      }),
    ];
  let jobs: AnchorJobs | null;
  let schedule: AnchorSchedule | null;
  try {
    [jobs, schedule] = await Promise.all([
      readJobs(store),
      readSchedule(store),
    ]);
  } catch {
    return [
      failure('anchor:watch', 'ANCHOR_JOBS_UNREADABLE', {
        action:
          'Check the bucket credentials and connectivity (homelab state), then run check again.',
      }),
    ];
  }
  const watch = anchorWatches(jobs, definition, now)
    ? lastWatch(definition.anchor, jobs!)
    : failure('anchor:watch', 'ANCHOR_WATCH_STALE', {
        action: `The anchor ${definition.anchor} has not watched the fleet lately, so nobody is notified and no heartbeat is stored. Check that it is on, then read journalctl -u homelab-worker-pull there. A fleet that has just named it needs one converge first.`,
      });
  return [watch, releasesCheck(jobs, schedule, definition, now)];
}

/** An anchor that watches and cannot say what it found is no watch. */
function lastWatch(
  anchor: string | undefined,
  { watchedAt, watchFailing = [] }: AnchorJobs
): Check {
  if (watchFailing.length)
    return failure('anchor:watch', 'ANCHOR_WATCH_FAILING', {
      action: `The anchor ${anchor} watched the fleet at ${watchedAt}, and these checks of the watch failed: ${watchFailing.join(', ')}. A notification nobody took is tried again at the next watch. For notify:*, check that the target answers (homelab notify --test on the manager) and run converge, which grants the anchor the secret with its address; for watch:heartbeat, check the bucket credentials of the anchor.`,
    });
  return {
    id: 'anchor:watch',
    status: 'pass',
    summary: `The anchor last watched the fleet at ${watchedAt}.`,
  };
}

function releasesCheck(
  jobs: AnchorJobs | null,
  schedule: AnchorSchedule | null,
  { anchor, manager }: Pick<FleetDefinition, 'anchor' | 'manager'>,
  now: Date
): Check {
  const id = 'anchor:releases';
  if (!schedule?.followReleases)
    return {
      id,
      status: 'skip',
      summary:
        'The anchor does not follow releases: a new one reaches the fleet when converge runs on the manager. homelab converge --schedule follow --apply --yes turns it on.',
    };
  const last = jobs?.node === anchor ? jobs?.releases : undefined;
  const interval = scheduleIntervals(manager).syncSeconds;
  // Turned on a moment ago, the anchor has had no chance to look yet.
  if (
    !recent(last?.checkedAt, interval, now) &&
    !recent(schedule.changedAt, interval, now)
  )
    return failure(id, 'ANCHOR_RELEASES_STALE', {
      action: `The anchor ${anchor} has not looked for a release lately. Check that it is on, then read journalctl -u homelab-worker-pull there.`,
    });
  return lastLook(anchor, last, lasting(last, interval, now));
}

/** One failed look warns. Looks that keep failing fail the check, which the
 * watch reports: the fleet has stopped taking releases.
 */
function lastLook(
  anchor: string | undefined,
  last: ReleaseRecord | undefined,
  stuck: boolean
): Check {
  const id = 'anchor:releases';
  if (last?.outcome === 'failed')
    return {
      ...failure(id, last.code ?? 'ANCHOR_RELEASE_FAILED', {
        action: stuck
          ? `The anchor ${anchor} has not been able to publish the newest release since ${last.failingSince}, so the fleet no longer updates. Read journalctl -u homelab-worker-pull there and the runbook of this code; homelab converge on the manager publishes a release meanwhile.`
          : `The anchor ${anchor} could not publish the newest release; the fleet keeps the one it runs and the anchor tries again at its next look. Read journalctl -u homelab-worker-pull there when it does not pass.`,
      }),
      status: stuck ? 'fail' : 'warn',
    };
  if (!last)
    return {
      id,
      status: 'pass',
      summary: 'The anchor follows releases and has not had to look yet.',
    };
  return {
    id,
    status: 'pass',
    summary:
      last.outcome === 'held'
        ? `The fleet stays on the revision the manager chose until a release newer than ${last.release}.`
        : `The fleet was given release ${last.release}, the newest at ${last.checkedAt}.`,
  };
}

const failure = (
  id: string,
  summary: string,
  remedy: { action: string }
): Check => ({ id, status: 'fail', summary, remedy });
