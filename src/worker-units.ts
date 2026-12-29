import policy from '../ansible/ubuntu/policy.json';
import type { MachineClass } from './machine/machine-class';
import { notApplicable } from './worker-features';
import type { Check, Runner } from './types';

const id = 'worker:units';
const { restarts, settledMinutes } = policy.restartLoop;

/** What a person can repair. A scope is not among them: a program makes one for
 * a single command, and one that failed stays listed until the next boot. */
const KINDS = [
  'service',
  'timer',
  'socket',
  'path',
  'mount',
  'automount',
  'swap',
];
const NAME = new RegExp(`^[\\w:.\\\\@-]{1,255}\\.(?:${KINDS.join('|')})$`);

/** These fail to show a verdict another check gives with its reason. The unit
 * of a fault (`ansible/ubuntu/fault-verdict.py`) may repeat this very check. */
const EXPLAINED = [
  /^homelab-fault@/,
  /^homelab-longevity-gpu\.service$/, // worker:hardware-health
  /^personal-t3-stability\.service$/, // worker:t3-stability
];

interface Unit {
  name: string;
  state: string;
  restarts: number;
  /** Seconds after the boot, when it last became active. */
  activeAt: number;
}

function parseUnits(text: string, suffix: string): Unit[] {
  return text.split(/\n{2,}/).flatMap((block) => {
    const field = (key: string) =>
      new RegExp(`^${key}=(.*)$`, 'm').exec(block)?.[1] ?? '';
    const name = field('Id');
    return NAME.test(name) && !EXPLAINED.some((unit) => unit.test(name))
      ? [
          {
            name: `${name}${suffix}`,
            state: field('ActiveState'),
            restarts: Number(field('NRestarts')) || 0,
            activeAt:
              (Number(field('ActiveEnterTimestampMonotonic')) || 0) / 1e6,
          },
        ]
      : [];
  });
}

/** systemd starts a crashed service again and calls it active or activating,
 * never failed, however often that happens. */
const loops = (unit: Unit, uptime: number): boolean =>
  unit.restarts >= restarts &&
  (unit.state === 'activating' ||
    (unit.state === 'active' && uptime - unit.activeAt < settledMinutes * 60));

function named(units: string[]): string {
  const shown = units.slice(0, 5).join(', ');
  return units.length > 5 ? `${shown} and ${units.length - 5} more` : shown;
}

/** Whether a systemd unit of the worker, or of the user who runs the agents,
 * failed or never stays up. Nothing else says it: the other checks look at the
 * units homelab depends on, one by one. */
export async function unitsCheck(
  run: Runner,
  machine: MachineClass
): Promise<Check> {
  if (machine === 'unsupported')
    return notApplicable(id, 'a container has no systemd of its own to ask');
  const show = (scope: string[]) =>
    run([
      'systemctl',
      ...scope,
      'show',
      '--property=Id,ActiveState,NRestarts,ActiveEnterTimestampMonotonic',
      ...KINDS.map((kind) => `*.${kind}`),
    ]);
  const [system, user, booted] = await Promise.all([
    show([]),
    show(['--user']),
    run(['cat', '/proc/uptime']),
  ]);
  const uptime = Number(booted.stdout.split(' ')[0]);
  const units = [
    ...(system.ok ? parseUnits(system.stdout, '') : []),
    ...(user.ok ? parseUnits(user.stdout, ' of the user') : []),
  ];
  const failed = units.filter(({ state }) => state === 'failed');
  const looping = units.filter((unit) => loops(unit, uptime));
  const findings = [
    ...(failed.length > 0
      ? [`WORKER_UNITS_FAILED (${named(failed.map(({ name }) => name))})`]
      : []),
    ...(looping.length > 0
      ? [
          `WORKER_UNITS_RESTARTING (${named(
            looping.map((unit) => `${unit.name}, ${unit.restarts} times`)
          )})`,
        ]
      : []),
    ...(system.ok && user.ok && booted.ok && Number.isFinite(uptime)
      ? []
      : ['WORKER_UNITS_UNMEASURED (systemd did not list every unit)']),
  ];
  if (findings.length === 0)
    return {
      id,
      status: 'pass',
      summary:
        'No systemd unit of the worker or its user failed, and none restarts again and again.',
    };
  return {
    id,
    status: 'warn',
    summary: `${findings.join('; ')}.`,
    remedy: {
      action:
        failed.length + looping.length > 0
          ? 'On the worker, read why: systemctl status NAME and journalctl --unit NAME, both with --user for a unit of the user. Repair it and start it again, or disable one nobody needs (systemctl disable --now NAME).'
          : 'Run systemctl --failed and systemctl --user --failed on the worker, then rerun homelab check --workers.',
    },
  };
}
