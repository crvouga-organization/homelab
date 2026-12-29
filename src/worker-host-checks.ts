import { powerRecoveryCheck } from './power-recovery';
import { clockBatteryCheck } from './clock-battery';
import { kernelCheck, unattendedRecoveryCheck } from './unattended-recovery';
import { driveHealthCheck } from './drive-health';
import { mountsCheck } from './worker-mounts';
import { unitsCheck } from './worker-units';
import { upsCheck } from './ups';
import { hardwareHealthCheck } from './hardware-health';
import { wifiPowerSaveCheck } from './wifi-powersave';
import { workerPerformanceCheck } from './worker-performance';
import { workerEgressCheck } from './worker-egress';
import { auditUbuntu } from './platform/ubuntu-audit';
import { verifyUbuntuBoot } from './platform/ubuntu-verify';
import { wipGuardCheck } from './platform/wip-guard-check';
import { verifyResourceSafety } from './platform/resource-verify';
import { headlessCheck } from './platform/headless';
import policy from '../ansible/ubuntu/policy.json';
import { userInfo } from 'node:os';
import {
  T3_HEALTH_SCRIPT,
  deadlineRestartsCheck,
  hangEvidence,
  t3StabilityCheck,
  runningVersionCheck,
  t3Unit,
} from './platform/t3-service';
import {
  DEFAULT_FEATURES,
  featuresCheck,
  notApplicable,
  offReason,
  partsOff,
  presentParts,
  type WorkerFeatures,
} from './worker-features';
import { detectMachineClass, type MachineClass } from './machine/machine-class';
import { fleet } from './fleet-config';
import { rebootsWhileBusy, type WorkerPower } from './definition';
import { compareDebianVersions } from './platform/debian-version';
import { packagePins, ubuntuRelease } from './platform/ubuntu-release';
import type { Check, Runner } from './types';

function check(id: string, ok: boolean, summary: string): Check {
  return {
    id,
    status: ok ? 'pass' : 'fail',
    summary,
    ...(!ok
      ? {
          remedy: {
            action:
              'Apply the approved converge revision over verified SSH, then rerun check --workers. No password prompt or state reset is attempted by health.',
          },
        }
      : {}),
  };
}
/** A pin is a minimum (docs/worker-contract.md): Ubuntu's security updates
 * may move a package past it, which is reported but never undone. */
export function pinnedPackage(
  name: string,
  pinned: string,
  installed: string | undefined
): Check {
  const order =
    installed === undefined ? -1 : compareDebianVersions(installed, pinned);
  if (order < 0 && name === 'tailscale' && installed !== undefined)
    return {
      id: `worker:package:${name}`,
      status: 'fail',
      summary: `PACKAGE_BELOW_PIN ${name} ${installed}, pinned ${pinned}`,
      remedy: {
        action:
          'A converge never upgrades an active VPN. Run homelab converge --maintenance-reboot: it upgrades Tailscale to the pin in a detached unit on the worker and waits for the worker to answer again.',
      },
    };
  if (order <= 0)
    return check(
      `worker:package:${name}`,
      order === 0,
      order === 0
        ? 'Installed at the version the policy pins.'
        : `PACKAGE_BELOW_PIN ${name} ${installed ?? 'missing'}, pinned ${pinned}`
    );
  return {
    id: `worker:package:${name}`,
    status: 'warn',
    summary: `PACKAGE_NEWER_THAN_PIN ${name} ${installed}, pinned ${pinned}`,
    remedy: {
      action:
        'An unattended security update moved this package past its pin, and it is kept. Raise the pin in the Ubuntu policy when the snapshot moves.',
    },
  };
}

/** Observed unit state for a failed service check, e.g.
 * `SERVICE_NOT_INSTALLED beszel-agent.service (inactive)`. */
export function serviceState(name: string, show: string): string {
  const field = (key: string) =>
    new RegExp(`^${key}=(.*)$`, 'm').exec(show)?.[1] ?? '';
  const file = field('UnitFileState');
  const state = field('ActiveState') || 'unknown';
  const code = !file
    ? 'SERVICE_NOT_INSTALLED'
    : state !== 'active'
      ? 'SERVICE_NOT_RUNNING'
      : file !== 'enabled'
        ? 'SERVICE_NOT_ENABLED'
        : 'SERVICE_RESTART_POLICY';
  return `${code} ${name}.service (${state}, unit file ${file || 'missing'}, restart ${field('Restart') || 'unknown'})`;
}

/** Measured runtime evidence, independent of installer receipts. What a
 * worker's declared features leave out, and what its class of machine does
 * not have, is reported as not applicable, with the reason. */
export async function workerHostChecks(
  user: string,
  run: Runner,
  features: WorkerFeatures = DEFAULT_FEATURES,
  power: WorkerPower = {}
): Promise<Check[]> {
  const audit = await auditUbuntu(run);
  const off = partsOff(features);
  const { machine, virtualization } = await detectMachineClass(run);
  const checks = [
    check(
      'worker:ubuntu',
      audit.supported,
      'Required Ubuntu release and architecture.'
    ),
    check(
      'worker:sudo',
      audit.passwordlessSudo,
      'Designated worker user has noninteractive sudo.'
    ),
    ...Object.entries(packagePins(ubuntuRelease(audit.release))).map(
      ([name, version]) =>
        off.packages.includes(name)
          ? notApplicable(`worker:package:${name}`, offReason(features, name))
          : pinnedPackage(name, version, audit.packages[name])
    ),
    pinnedPackage(
      'tailscale',
      policy.tailscale.version,
      audit.packages['tailscale']
    ),
  ];
  for (const name of policy.alwaysOnServices) {
    if (off.services.includes(name)) {
      checks.push(
        notApplicable(`worker:service:${name}`, offReason(features, name))
      );
      continue;
    }
    const unit = await run([
      'systemctl',
      'show',
      `${name}.service`,
      '--property=UnitFileState,ActiveState,Restart',
    ]);
    const active =
      name === 'beszel-agent'
        ? /^ActiveState=active$/m.test(unit.stdout)
        : audit.services[name] === true;
    const ok =
      unit.ok &&
      active &&
      /^UnitFileState=enabled$/m.test(unit.stdout) &&
      /^Restart=always$/m.test(unit.stdout);
    checks.push(
      check(
        `worker:service:${name}`,
        ok,
        ok
          ? 'Required system service is active, enabled for boot and restarts unconditionally.'
          : serviceState(name, unit.stdout)
      )
    );
  }
  checks.push(
    await rebootPendingCheck(audit.rebootPending, run, {
      whileBusy: rebootsWhileBusy(fleet),
    })
  );
  checks.push(await updatesPendingCheck(run));
  checks.push(featuresCheck(features, await presentParts(run, user, features)));
  checks.push(await headlessCheck(run));
  checks.push(
    ...(await recoveryChecks(run, {
      machine,
      virtualization,
      ...power,
    }))
  );
  checks.push(...(await verifyUbuntuBoot(user, run, machine)));
  checks.push(...(await verifyResourceSafety(userInfo().homedir, run)));
  return checks;
}

async function recoveryChecks(
  run: Runner,
  host: { machine: MachineClass; virtualization: string } & WorkerPower
): Promise<Check[]> {
  const checks: Check[] = [];
  const t3 = await run([
    'systemctl',
    '--user',
    'show',
    t3Unit(),
    '--property=ActiveState,UnitFileState,Restart',
  ]);
  checks.push(
    check(
      'worker:t3-recovery',
      t3.ok &&
        /^ActiveState=active$/m.test(t3.stdout) &&
        /^UnitFileState=enabled$/m.test(t3.stdout) &&
        /^Restart=(always|on-failure)$/m.test(t3.stdout),
      'The T3 server runs as an enabled lingering user service with automatic crash recovery.'
    )
  );
  checks.push(await t3HealthCheck(run));
  checks.push(await wipGuardCheck(run));
  checks.push(await t3StabilityCheck(run, userInfo().homedir));
  checks.push(await runningVersionCheck(run, userInfo().uid, Date.now()));
  checks.push(await deadlineRestartsCheck(run));
  const renewal = await run([
    'systemctl',
    '--user',
    'is-active',
    'personal-worker-auth.timer',
  ]);
  checks.push(
    check(
      'worker:credential-renewal',
      renewal.ok,
      'Worker credential renewal timer is active.'
    )
  );
  checks.push(await serviceRecoveryCheck(run));
  checks.push(
    host.machine === 'virtual'
      ? notApplicable(
          'worker:power-loss-recovery',
          `a virtual machine (${host.virtualization}) has no firmware its guest can read, and its provider restarts it after a power loss${host.powerRecoveryNote ? ` (${host.powerRecoveryNote})` : ''}`
        )
      : await powerRecoveryCheck(run, host.powerLossTest)
  );
  checks.push(await clockBatteryCheck(run, host.machine, host.powerLossTest));
  checks.push(await upsCheck(run, host.ups, Date.now()));
  checks.push(await wifiPowerSaveCheck(run));
  checks.push(await workerEgressCheck(run));
  checks.push(await unattendedRecoveryCheck(run));
  checks.push(await kernelCheck(run));
  checks.push(await workerPerformanceCheck(run, host.machine));
  checks.push(await mountsCheck(run));
  checks.push(await unitsCheck(run, host.machine));
  checks.push(await driveHealthCheck(run, host.machine));
  checks.push(await hardwareHealthCheck(run, host.machine));
  return checks;
}

/** The recovery timer is active, the script its unit runs exists, and the
 * last run of the unit succeeded: a watchdog that fails on every tick is not
 * recovery. */
export async function serviceRecoveryCheck(run: Runner): Promise<Check> {
  const timer = await run([
    'systemctl',
    '--user',
    'is-active',
    'personal-worker-recovery.timer',
  ]);
  const script = await run(['test', '-r', T3_HEALTH_SCRIPT]);
  const unit = await run([
    'systemctl',
    '--user',
    'show',
    'personal-worker-recovery.service',
    '--property=Result',
  ]);
  const result = /^Result=(.*)$/m.exec(unit.stdout)?.[1] ?? 'unknown';
  const summary = !timer.ok
    ? 'WORKER_RECOVERY_TIMER_INACTIVE'
    : !script.ok
      ? 'WORKER_RECOVERY_SCRIPT_MISSING'
      : !unit.ok || result !== 'success'
        ? `WORKER_RECOVERY_LAST_RUN_FAILED (${/^[\w-]+$/.test(result) ? result : 'unknown'})`
        : 'Worker service recovery timer is active and its last run succeeded.';
  return check(
    'worker:service-recovery',
    timer.ok && script.ok && unit.ok && result === 'success',
    summary
  );
}

/** The retained first successful loopback probe, measured from this boot. */
async function bootToServingSeconds(run: Runner): Promise<number | null> {
  const marker = await run([
    'cat',
    `/run/user/${userInfo().uid}/personal-t3-boot-readiness-ms`,
  ]);
  const value = marker.stdout.trim();
  const milliseconds = Number(value);
  return marker.ok && /^\d+$/.test(value) && Number.isSafeInteger(milliseconds)
    ? milliseconds / 1000
    : null;
}

/** Check the current server independently of the boot readiness record. */
export async function t3HealthCheck(run: Runner): Promise<Check> {
  const probe = await run(
    [
      'curl',
      '--fail',
      '--silent',
      '--max-time',
      '10',
      'http://127.0.0.1:3773/.well-known/t3/environment',
    ],
    { timeoutMs: 15_000 }
  );
  const answers = probe.ok && hasEnvironmentIdentity(probe.stdout);
  const boot = answers ? await bootServing(run) : { late: false, summary: '' };
  const ok = answers && !boot.late;
  return {
    id: 'worker:t3-health',
    status: ok ? 'pass' : 'fail',
    summary: boot.late
      ? boot.summary
      : `${answers ? 'T3 local API answers with its environment identity within 10 seconds.' : 'T3 local API did not answer with its environment identity within 10 seconds.'}${boot.summary}${await hangEvidence(run, userInfo().homedir)}`,
    ...(!ok
      ? {
          remedy: {
            action: boot.late
              ? 'The first successful T3 loopback probe was later than t3Service.bootServingSeconds in ansible/ubuntu/policy.json. Read the journal of the T3 unit and of personal-worker-recovery for what delayed the start after boot.'
              : 'Apply the approved converge revision over verified SSH, then rerun check --workers. No password prompt or state reset is attempted by health.',
          },
        }
      : {}),
  };
}

function hasEnvironmentIdentity(response: string): boolean {
  try {
    const value: unknown = JSON.parse(response);
    return (
      typeof value === 'object' &&
      value !== null &&
      typeof (value as Record<string, unknown>)['environmentId'] === 'string'
    );
  } catch {
    return false;
  }
}

/** Compare the first successful loopback probe with the boot-serving deadline. */
async function bootServing(
  run: Runner
): Promise<{ late: boolean; summary: string }> {
  const limit = policy.t3Service.bootServingSeconds;
  const serving = await bootToServingSeconds(run);
  if (serving === null)
    return { late: false, summary: ' Boot readiness was not measured.' };
  if (serving > limit)
    return {
      late: true,
      summary: `T3_BOOT_SERVING_LATE: The first successful T3 loopback probe was ${serving} seconds after boot, past the ${limit} seconds a worker is given to serve after a power loss.`,
    };
  return {
    late: false,
    summary: ` The first successful T3 loopback probe was ${serving} seconds after boot (at most ${limit}).`,
  };
}

const DAY_SECONDS = 86_400;

/** When the idle reboot first saw that a reboot is required
 * (ansible/ubuntu/tasks/updates.yml): Ubuntu's own file gets a new time with
 * every further update. */
const REBOOT_SINCE = '/run/personal-fleet-idle-reboot/since';

/** For how many whole days a reboot has been required, or null when no file
 * says. stat prints the time of each file that exists, and fails when one
 * does not. */
async function rebootAge(run: Runner, now: number): Promise<number | null> {
  const since = await run([
    'stat',
    '-c',
    '%Y',
    '/var/run/reboot-required',
    REBOOT_SINCE,
  ]);
  const times = since.stdout.split('\n').filter((line) => /^\d+$/.test(line));
  if (times.length === 0) return null;
  const first = Math.min(...times.map(Number));
  return Math.max(0, Math.floor((now / 1000 - first) / DAY_SECONDS));
}

/** Kernel and library updates apply only after a reboot. A pending reboot
 * warns with its age, and fails once it is older than `policy.json` allows.
 * Past the deadline of the idle reboot it says whether the worker still waits
 * for the fleet's owner to allow ending agent turns (`whileBusy`).
 */
export async function rebootPendingCheck(
  pending: boolean,
  run: Runner,
  options: { now?: number; whileBusy?: boolean } = {}
): Promise<Check> {
  const { now = Date.now(), whileBusy = false } = options;
  const id = 'worker:reboot-pending';
  if (!pending) return { id, status: 'pass', summary: 'No reboot is pending.' };
  const days = await rebootAge(run, now);
  const { deadlineDays } = policy.updates.idleReboot;
  const undecided = days !== null && days >= deadlineDays && !whileBusy;
  const age = days === null ? '' : ` for ${days} days`;
  return {
    id,
    status:
      days !== null && days > policy.rebootPendingFailDays ? 'fail' : 'warn',
    summary: `REBOOT_PENDING${age}: installed updates apply only after a reboot.${
      undecided
        ? ` It is past its deadline of ${deadlineDays} days and waits for the owner of the fleet to decide whether it may end agent turns (updates.rebootWhileBusy in fleet.json).`
        : ''
    }`,
    remedy: {
      action: `Reboot the worker when no agent turn is running (sudo systemctl reboot on the worker), then confirm it returns to ready with homelab check --workers.${
        undecided
          ? ` To let a worker reboot itself after ${deadlineDays} days even while an agent turn runs, set updates.rebootWhileBusy to true in fleet.json and run homelab converge.`
          : ''
      }`,
    },
  };
}

async function aptAge(run: Runner, stamp: string, now: number) {
  const result = await run([
    'stat',
    '-c',
    '%Y',
    `/var/lib/apt/periodic/${stamp}`,
  ]);
  const seconds = result.stdout.trim();
  if (!result.ok || !/^\d+$/.test(seconds) || Number(seconds) > now / 1000)
    return null;
  return Math.floor((now / 1000 - Number(seconds)) / DAY_SECONDS);
}

/** The simulation reads local indexes. Check apt-daily's refresh separately
 * from unattended-upgrades, even when those indexes list no updates. */
export async function updatesPendingCheck(
  run: Runner,
  now = Date.now()
): Promise<Check> {
  const origins = policy.updates.origins.join('|');
  const esm = policy.updates.esm ? '|UbuntuESM\\w*' : '';
  const offered = new RegExp(
    `^Inst \\S+ .*\\(\\S+ (?:Ubuntu${esm}):[^/\\s]+/\\S*-(?:${origins}|apps-security|infra-security)\\b`
  );
  const simulation = await run([
    'apt-get',
    '-s',
    '-o',
    'Debug::NoLocking=1',
    'dist-upgrade',
  ]);
  if (!simulation.ok)
    return {
      id: 'worker:updates-pending',
      status: 'warn',
      summary: 'UPDATES_UNMEASURED: the pending updates could not be listed.',
      remedy: {
        action:
          'Run apt-get -s dist-upgrade on the worker; a package manager that does not answer needs repair before anything updates.',
      },
    };
  const pending = simulation.stdout
    .split('\n')
    .filter((line) => offered.test(line)).length;
  const refresh = await aptAge(run, 'update-stamp', now);
  const upgrade = pending
    ? await aptAge(run, 'unattended-upgrades-stamp', now)
    : null;
  return updateStatus(pending, refresh, upgrade);
}

function updateStatus(
  pending: number,
  refresh: number | null,
  upgrade: number | null
): Check {
  const id = 'worker:updates-pending';
  const limit = policy.updates.pendingFailDays;
  if (pending && (upgrade === null || upgrade > limit))
    return {
      id,
      status: 'fail',
      summary: `UPDATES_NOT_INSTALLING: ${pending} updates are pending and unattended-upgrades ${upgrade === null ? 'has never run or has no valid timestamp' : `last ran ${upgrade} days ago`}.`,
      remedy: {
        action:
          'Run converge to restore the unattended-upgrades policy and timers. Check journalctl -u apt-daily-upgrade on the worker if updates stay pending.',
        command: 'homelab converge --node <worker>',
      },
    };
  if (refresh === null || refresh > limit)
    return {
      id,
      status: refresh === null ? 'warn' : 'fail',
      summary:
        refresh === null
          ? 'UPDATES_UNMEASURED: the last scheduled package list refresh could not be verified.'
          : `UPDATES_NOT_INSTALLING: apt-daily last refreshed the package lists ${refresh} days ago.`,
      remedy: {
        action:
          'Check journalctl -u apt-daily.service on the worker for package list errors. Run converge to restore the update timers.',
        command: 'homelab converge --node <worker>',
      },
    };
  if (pending === 0)
    return {
      id,
      status: 'pass',
      summary: 'Every update Ubuntu offers is installed.',
    };
  return {
    id,
    status: 'pass',
    summary: `${pending} updates will install at the next unattended run, which last ran ${upgrade} days ago.`,
  };
}
