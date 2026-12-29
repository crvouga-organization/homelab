import { z } from 'zod';
import policy from '../ansible/ubuntu/policy.json';
import type { FleetDefinition } from './definition';
import type { Check, Runner } from './types';
import { notApplicable } from './worker-features';

const id = 'worker:ups';
const REPORT = '/run/homelab-ups/status.json';
const silentSeconds = policy.ups.silentMinutes * 60;

type Workers = Pick<FleetDefinition, 'workers'>;

/** Where a worker reads its UPS: on itself when the USB cable is plugged in
 * there, else over the tailnet on the worker that has it. */
export function upsHost({ workers }: Workers, node: string): string | null {
  const plugged = workers.find((entry) => entry.id === node)?.ups;
  if (plugged === undefined) return null;
  if (plugged === node) return 'localhost';
  const { network } = workers.find((entry) => entry.id === plugged)!;
  return network!.tailscaleName;
}

/** Whether another worker reads the UPS that is plugged into this one. */
export const upsShared = ({ workers }: Workers, node: string): boolean =>
  workers.some((entry) => entry.ups === node && entry.id !== node);

/** What ansible/ubuntu/ups.py found on its last run. */
const Report = z.object({
  sampledAt: z.number(),
  unseenSeconds: z.number(),
  ups: z
    .object({
      flags: z.array(z.string()),
      charge: z.number().nullable(),
      seconds: z.number().nullable(),
      load: z.number().nullable(),
    })
    .nullable(),
  state: z.object({ paused: z.object({}).optional() }),
});
type Report = z.infer<typeof Report>;

async function lastReport(run: Runner): Promise<Report | undefined> {
  const { stdout } = await run(['cat', REPORT]);
  try {
    return Report.safeParse(JSON.parse(stdout)).data;
  } catch {
    return undefined;
  }
}

function measured(ups: Report['ups']): string {
  const parts = [
    ups?.charge == null ? '' : `battery ${Math.round(ups.charge)}%`,
    ups?.seconds == null ? '' : `${Math.floor(ups.seconds / 60)} min left`,
    ups?.load == null ? '' : `load ${Math.round(ups.load)}%`,
  ].filter(Boolean);
  return parts.length > 0 ? ` (${parts.join(', ')})` : '';
}

const ACTION = {
  UPS_UNMEASURED:
    'Read journalctl -u homelab-ups.service on the worker, then run homelab converge, which installs the guard again.',
  UPS_WORK_PAUSED:
    'Nothing to do: the work goes on once the mains have been back for some minutes. To work on the battery all the same, run sudo systemctl stop homelab-ups.timer, start what you need, and start that timer again when you are done.',
  UPS_ON_BATTERY: 'Nothing to do: the work pauses before the battery is empty.',
  HARDWARE_UPS_UNREACHABLE:
    'Check the USB cable between the UPS and the worker it is plugged into, and that this worker is up and reachable over the tailnet. On that worker, journalctl -u nut-driver@ups.service names the fault.',
  HARDWARE_UPS_BATTERY_WORN:
    'Replace the battery of the UPS: the UPS says that it no longer holds enough.',
  HARDWARE_UPS_OVERLOADED:
    'Plug machines into another outlet: the UPS cannot carry them all once the mains fail.',
};

/** What stands in the report, the most pressing first. */
function findings({ ups, unseenSeconds, state }: Report) {
  const found: [keyof typeof ACTION, string][] = [];
  const says = (flag: string) => ups?.flags.includes(flag) ?? false;
  if (state.paused)
    found.push([
      'UPS_WORK_PAUSED',
      'the battery ran low, so the agents, CI jobs and containers stand still',
    ]);
  else if (says('OB') || says('DISCHRG'))
    found.push(['UPS_ON_BATTERY', 'the mains are out and the work goes on']);
  if (!ups && unseenSeconds >= silentSeconds)
    found.push([
      'HARDWARE_UPS_UNREACHABLE',
      `it has not answered for ${Math.floor(unseenSeconds / 60)} minutes`,
    ]);
  if (says('RB'))
    found.push(['HARDWARE_UPS_BATTERY_WORN', 'it asks for a new battery']);
  if (says('OVER'))
    found.push(['HARDWARE_UPS_OVERLOADED', 'it carries more than it can']);
  return found;
}

/** The UPS a worker runs on: whether it can be read, what it says, and
 * whether the work is paused. Only warns: the worker has power. */
export async function upsCheck(
  run: Runner,
  declared: string | undefined,
  now: number
): Promise<Check> {
  if (declared === undefined)
    return notApplicable(id, 'fleet.json names no UPS for this worker');
  const report = await lastReport(run);
  const found: [keyof typeof ACTION, string][] =
    report && now / 1000 - report.sampledAt < silentSeconds
      ? findings(report)
      : [['UPS_UNMEASURED', 'the guard of this worker has not reported']];
  if (found.length === 0)
    return {
      id,
      status: 'pass',
      summary: report!.ups
        ? `The UPS is on the mains${measured(report!.ups)}.`
        : `The UPS has not answered for ${Math.round(report!.unseenSeconds)} seconds.`,
    };
  return {
    id,
    status: 'warn',
    summary: `${found.map(([code, what]) => `${code}: ${what}`).join('; ')}${measured(report?.ups ?? null)}.`,
    remedy: { action: found.map(([code]) => ACTION[code]).join(' ') },
  };
}
