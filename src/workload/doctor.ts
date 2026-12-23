import type { ScheduledJobStatus } from '../platform/types';
import { sourceStatus } from './schema';
import { STORE_VERSION, type WorkloadStore } from './store';

/** Whether the profiler itself is in order. Reads only. */
export interface Finding {
  id: string;
  status: 'pass' | 'warn' | 'fail';
  summary: string;
  remedy?: string;
}

const DAY = 86_400_000;
const STALE_DAYS = 3;
const INGEST = 'homelab workload --ingest';

function storage(store: WorkloadStore): Finding {
  const [result] = store.all<{ quick_check: string }>('PRAGMA quick_check(1)');
  return result?.quick_check === 'ok'
    ? {
        id: 'workload-store',
        status: 'pass',
        summary: `The store is whole, at version ${STORE_VERSION}.`,
      }
    : {
        id: 'workload-store',
        status: 'fail',
        summary: 'WORKLOAD_STORE_DAMAGED',
        remedy: `Move workload.db aside and run ${INGEST}: it is rebuilt from the histories that still exist.`,
      };
}

function ingestion(
  store: WorkloadStore,
  machine: string,
  now: number
): Finding {
  const id = `workload-ingestion:${machine}`;
  const [last] = store.all<{ started: number; status: string }>(
    'SELECT started, status FROM run WHERE machine=? ORDER BY id DESC LIMIT 1',
    machine
  );
  const [good] = store.all<{ at: number | null }>(
    "SELECT max(started) AS at FROM run WHERE machine=? AND status='ok'",
    machine
  );
  if (!last)
    return {
      id,
      status: 'fail',
      summary: 'Never ingested.',
      remedy: `${INGEST} --node ${machine}`,
    };
  const age = good?.at ? (now - good.at) / DAY : null;
  if (last.status !== 'ok' || age === null || age > STALE_DAYS)
    return {
      id,
      status: 'warn',
      summary: `Last run: ${last.status}. Last complete one: ${age === null ? 'none' : `${Math.floor(age)} days ago`}.`,
      remedy: `Check that the machine is reachable, then: ${INGEST} --node ${machine}`,
    };
  return { id, status: 'pass', summary: 'Ingested within the last days.' };
}

/** Sources whose format an adapter did not know, or that were damaged. */
function sources(store: WorkloadStore): Finding[] {
  return store
    .all<{ machine: string; body: string }>(
      'SELECT machine, body FROM source ORDER BY machine, source'
    )
    .flatMap(({ machine, body }): Finding[] => {
      const { source, status, reason, format } = sourceStatus.parse(
        JSON.parse(body)
      );
      const id = `workload-source:${machine}:${source}`;
      if (status === 'available') return [];
      if (status === 'unavailable')
        return [
          {
            id,
            status: 'warn',
            summary: `Unavailable: ${reason ?? 'unknown'}.`,
            remedy:
              'The report leaves its metrics out. docs/workload.md says what each source needs.',
          },
        ];
      return [
        {
          id,
          status: 'fail',
          summary: `Unsupported format ${format ?? reason ?? 'unknown'}: nothing of it was read.`,
          remedy:
            'Update homelab. If this is the newest release, report it where homelab --help says.',
        },
      ];
    });
}

export function doctor(
  store: WorkloadStore,
  machines: string[],
  { now, schedule }: { now: number; schedule: ScheduledJobStatus }
): Finding[] {
  return [
    storage(store),
    ...machines.map((machine) => ingestion(store, machine, now)),
    ...sources(store),
    {
      id: 'workload-schedule',
      status: 'pass',
      summary: schedule.installed
        ? 'A schedule ingests on this machine.'
        : 'No schedule: ingestion runs when asked. Histories that their clients delete before the next one are lost.',
    },
  ];
}
