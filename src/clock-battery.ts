import type { PowerLossTest } from './definition';
import type { MachineClass } from './machine/machine-class';
import type { Check, Runner } from './types';
import { notApplicable } from './worker-features';

const id = 'worker:clock-battery';
const DAY = 86_400;

/** No worker ran before this, so nobody set a clock that says less. */
const OLDEST = Date.UTC(2020, 0) / 1000;

/** What the clock had at each start the journal still holds, oldest first, in
 * seconds since the epoch. The kernel says it before anything can set it. */
async function clockAtStarts(run: Runner): Promise<number[]> {
  const { stdout } = await run([
    'sudo',
    '-n',
    'journalctl',
    '--quiet',
    '--output=cat',
    '--grep=setting system clock to',
    '_TRANSPORT=kernel',
  ]);
  return [...stdout.matchAll(/ UTC \((\d+)\)$/gm)].map(([, at]) => Number(at));
}

/** What the clock had at the last start that found it set back: earlier than
 * at a start before. A restart keeps the power on and the clock right, however
 * empty the battery is. So only a start that had the time, up to the day of
 * the recorded test, says that the battery was replaced. */
function setBack(starts: number[], test?: PowerLossTest): number | undefined {
  // The day of the test is over everywhere half a day after it is in UTC.
  const tested = test ? Date.parse(test.date) / 1000 + 1.5 * DAY : 0;
  let latest = OLDEST;
  let found: number | undefined;
  for (const start of starts) {
    // Less than a day is a clock that changed from local time to UTC.
    if (start < latest - DAY) found = start;
    else if (start < tested) found = undefined;
    latest = Math.max(latest, start);
  }
  return found;
}

/** Whether the battery on the mainboard keeps the clock while there is no
 * power. The clock itself cannot tell: network time sets it at every start. */
export async function clockBatteryCheck(
  run: Runner,
  machine: MachineClass,
  test?: PowerLossTest
): Promise<Check> {
  if (machine !== 'physical')
    return notApplicable(id, 'its host keeps its clock, so it has no battery');
  const starts = await clockAtStarts(run);
  if (starts.length === 0)
    return {
      id,
      status: 'skip',
      summary:
        'CLOCK_BATTERY_UNOBSERVED: the journal does not say what the clock had at a start.',
    };
  const lost = setBack(starts, test);
  if (lost === undefined)
    return {
      id,
      status: 'pass',
      summary: `The clock had the time at every start in the journal (${starts.length}).`,
    };
  const day = new Date(lost * 1000).toISOString().slice(0, 10);
  return {
    id,
    status: 'warn',
    summary: `HARDWARE_CLOCK_BATTERY_EMPTY: this worker started with its clock at ${day}, so the battery that keeps it without power is empty.`,
    remedy: {
      action:
        'Replace the battery on the mainboard, then test that the worker comes back after an outage and record the day in fleet.json (docs/operations.md, A clock that starts in 1970). Until then every outage sets the clock back, and a Mac also forgets that it has to power on after one.',
    },
  };
}
