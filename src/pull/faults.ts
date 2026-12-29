import { readFile, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import policy from '../../ansible/ubuntu/policy.json';
import { faults } from '../faults';
import { deploymentBlocking, type Check } from '../types';
import { atomicWriteFile } from './atomic-write';

/** A systemd unit fails for each kind of fault while one stands
 * (`ansible/ubuntu/fault-verdict.py`): failed services are the only finding
 * the hub takes from a machine. */
const { codes, failedAttempts } = policy.faultUnits;

/** The faults of each kind, as `check CODE`. */
const Kinds = z.record(z.string(), z.array(z.string()));
const Recorded = z.object({ version: z.literal(1), faults: Kinds });

/** Heat has an alert of the hub's own, and comes and goes with the work. */
const HEAT = /_(?:HOT|OVERHEATING)$/;

const faultsPath = (home: string): string =>
  join(home, '.local/share/personal/fleet/faults.json');

async function recordedFaults(home: string): Promise<z.infer<typeof Kinds>> {
  try {
    const text = await readFile(faultsPath(home), 'utf8');
    return Recorded.parse(JSON.parse(text)).faults;
  } catch {
    return {};
  }
}

/** The kind a code belongs to is the first one whose codes start like it. */
const kindOf = (fault: string): string | undefined =>
  Object.entries(codes).find(([, start]) =>
    fault.split(' ')[1]?.startsWith(start)
  )?.[0];

/** Records what the checks of a converge found. One that fails may have stopped
 * early and says nothing about a drive then: a fault stands until its check runs
 * again. One that went well (`attempts` 0) ran every check there is. Not to
 * converge, `attempts` times in a row, is a fault as well, which stands until
 * the worker does. */
export async function recordFaults(
  home: string,
  checks: Check[],
  attempts: number,
  at: Date
): Promise<void> {
  const { converge = [], ...before } = await recordedFaults(home);
  const ran = checks.map(({ id }) => `${id} `);
  const standing = Object.values(attempts > 0 ? before : {})
    .flat()
    .filter((fault) => !ran.some((id) => fault.startsWith(id)));
  const found: z.infer<typeof Kinds> = {
    converge:
      attempts >= failedAttempts || (attempts > 0 && converge.length > 0)
        ? checks.filter(deploymentBlocking).map(({ id }) => id)
        : [],
  };
  for (const fault of [...standing, ...checks.flatMap(faults)]) {
    const kind = HEAT.test(fault) ? undefined : kindOf(fault);
    if (kind) (found[kind] ??= []).push(fault);
  }
  await atomicWriteFile(
    faultsPath(home),
    JSON.stringify({ version: 1, faults: found }, null, 2) + '\n'
  );
  await renewFaults(home, at);
}

/** Says that the pull still looks after this worker, also when it has nothing
 * to converge: one that waits for the canary, or is parked. The unit of
 * `converge` fails once the record is too old. */
export async function renewFaults(home: string, at: Date): Promise<void> {
  await utimes(faultsPath(home), at, at).catch(() => undefined);
}
