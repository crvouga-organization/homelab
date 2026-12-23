import type { HubRequest } from '../monitoring/enroll';
import type { Runner } from '../types';
import { pullStates } from './github';
import { hubSamples } from './hub';
import type { FactOf, SourceStatus } from './schema';
import type { WorkloadStore } from './store';

/** The two sources that are asked over an API instead of read from files:
 * the Beszel hub for the machines, GitHub for the pull requests. Either may be
 * missing; the report then says so. */
const DAY = 86_400_000;
/** Pull requests asked about in one ingestion; the next goes on. */
const MOST_PULLS = 4000;
/** One GitHub no longer shows is asked about again after this long. */
const UNKNOWN_DAYS = 14;
/** What the fleet as a whole has, not one machine. */
export const FLEET = 'fleet';

const codeOf = (error: unknown): string =>
  error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message)
    ? error.message
    : 'UNREACHABLE';

const status = (
  source: 'beszel' | 'github',
  reason: string | null,
  files: number
): SourceStatus => ({
  source,
  status: reason ? 'unavailable' : 'available',
  reason,
  format: reason ? null : 'api',
  files,
  bytes: 0,
  malformed: 0,
});

function write(
  store: WorkloadStore,
  facts: (FactOf<'sample'> | FactOf<'pull'>)[],
  about: SourceStatus,
  now: number
): SourceStatus {
  store.begin();
  for (const fact of facts) store.put(fact, FLEET);
  store.status(FLEET, about, now);
  store.commit();
  return about;
}

export async function ingestHub(
  store: WorkloadStore,
  hub: () => Promise<HubRequest>,
  machines: string[],
  { now, retainDays }: { now: number; retainDays: number }
): Promise<SourceStatus> {
  const since = (machine: string, type: string): number => {
    const [row] = store.all<{ at: number | null }>(
      'SELECT max(at) AS at FROM sample WHERE machine=? AND key LIKE ?',
      machine,
      `beszel:${machine}:${type}:%`
    );
    return row?.at ?? now - retainDays * DAY;
  };
  try {
    const samples = await hubSamples(await hub(), machines, since);
    return write(store, samples, status('beszel', null, samples.length), now);
  } catch (error) {
    return write(store, [], status('beszel', codeOf(error), 0), now);
  }
}

/** Pull requests whose outcome is not known for good. */
function unsettled(store: WorkloadStore, now: number): string[] {
  return store
    .all<{ pull: string }>(
      `SELECT DISTINCT l.pull AS pull FROM pullLink l LEFT JOIN pull p ON p.key=l.pull
       WHERE p.key IS NULL
         OR (p.state='open')
         OR (p.state='unknown' AND p.synced<?)
         OR (p.state IN ('merged','closed') AND (p.files IS NULL OR p.checks='pending') AND p.synced<ifnull(p.merged,p.closed)+?)
       ORDER BY l.pull DESC`,
      now - UNKNOWN_DAYS * DAY,
      DAY
    )
    .map(({ pull }) => pull)
    .slice(0, MOST_PULLS);
}

export async function ingestPulls(
  store: WorkloadStore,
  run: Runner,
  now: number
): Promise<SourceStatus> {
  const urls = unsettled(store, now);
  const { pulls, asked, failed } = await pullStates(urls, run, now);
  if (asked && failed === asked)
    return write(
      store,
      [],
      status('github', 'WORKLOAD_GITHUB_UNANSWERED', 0),
      now
    );
  const found = new Set(pulls.map(({ key }) => key));
  const known = new Set(
    store.all<{ key: string }>('SELECT key FROM pull').map(({ key }) => key)
  );
  const missing = urls
    .filter((url) => !found.has(url) && !known.has(url))
    .map((key): FactOf<'pull'> => ({
      kind: 'pull',
      key,
      synced: now,
      state: 'unknown',
      created: null,
      merged: null,
      closed: null,
      added: null,
      removed: null,
      files: null,
      checks: 'unknown',
    }));
  return write(
    store,
    [...pulls, ...missing],
    status('github', null, pulls.length),
    now
  );
}
