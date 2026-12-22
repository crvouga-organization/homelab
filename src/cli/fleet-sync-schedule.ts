import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { currentPlatform } from '../platform';
import type { Platform } from '../platform/types';
import { PACKAGE_ROOT, packageInfo, type PackageInfo } from '../package-info';
import { INSTALL_TIMEOUT_MS } from '../release-install';
import {
  readHistory,
  recordSchedule,
  type ScheduleRecord,
} from '../state/history';
import macos from '../../ansible/macos/policy.json';
import { fleet } from '../fleet-config';
import { projectDirectory } from './project';
import {
  scheduleCheck,
  scheduleIntervals,
  SCHEDULE_INTERVAL_SECONDS,
} from '../schedule-check';
import {
  anchorJobChecks,
  anchorWatches,
  readJobs,
  readSchedule,
  writeSchedule,
} from '../anchor-jobs/record';
import { launchAgentPath } from '../platform/launchd';
import type { PullStore } from '../pull/store';
import type { Check, Runner } from '../types';
import type { CommandOutcome } from './contracts';
import { machineRoot } from './fleet-sync';

/** The launchd label and systemd unit already on running managers. */
export const SCHEDULE_LABEL = macos.fleetSync.label;
const LABEL = SCHEDULE_LABEL;
export type ScheduleAction =
  'enable' | 'follow' | 'pause' | 'resume' | 'disable' | 'status';
interface ScheduleInput {
  action: ScheduleAction;
  revision: string;
  config: string;
  authorized: boolean;
  /** The package this CLI runs from; the schedule installs the same one. */
  release?: Release;
  /** Where the schedule is recorded in the fleet state; tests replace it. */
  record?: (schedule: ScheduleRecord) => void;
  /** The manager's caches; tests name their own. */
  root?: string;
  now?: Date;
  /** The bucket the anchor reads its work from, in a fleet that has one: it
   * runs the schedule then, and this machine keeps none.
   */
  anchor?: { store: PullStore | null };
  /** How often the schedule runs; `manager.schedule.syncMinutes` otherwise. */
  intervalSeconds?: number;
}

/** The published package a schedule installs and runs: its name, exact
 * version and the entry point its manifest declares.
 */
export interface Release extends PackageInfo {
  bin: string | null;
}

export function release(root = PACKAGE_ROOT): Release {
  let bin: unknown;
  try {
    const manifest = JSON.parse(
      readFileSync(join(root, 'package.json'), 'utf8')
    ) as { bin?: unknown };
    bin = typeof manifest.bin === 'string' ? manifest.bin : null;
    if (typeof manifest.bin === 'object' && manifest.bin !== null)
      bin = (manifest.bin as Record<string, unknown>)['homelab'] ?? null;
  } catch {
    bin = null;
  }
  return {
    ...packageInfo(root),
    bin: typeof bin === 'string' ? bin.replace(/^\.\//, '') : null,
  };
}

/** Only a published release can be scheduled: it names an exact version and
 * the commit it was built from, so every unattended run is the same code.
 */
export function publishedRelease(release: Release): boolean {
  return (
    /^\d+\.\d+\.\d+$/.test(release.version) &&
    release.revision !== null &&
    release.bin !== null &&
    !release.bin.split('/').includes('..')
  );
}

/** What launchd (or the systemd timer) runs: the installed package's own
 * entry point under Node, with the tools converge installs on PATH. No path
 * into the project or the package the operator ran is written into it.
 */
export function scheduledCommand(
  release: Release,
  _revision: string,
  prefix: string
): string[] {
  return [
    '/usr/bin/env',
    'node',
    join(prefix, 'node_modules', release.name, release.bin ?? ''),
    'converge',
    '--apply',
    '--yes',
    '--non-interactive',
    '--json',
  ];
}

export function scheduledEnvironment(home = homedir()): Record<string, string> {
  return {
    PATH: [
      join(home, '.local/share/mise/shims'),
      join(home, '.local/bin'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/sbin',
      '/usr/bin',
      '/bin',
    ].join(':'),
    HOMELAB_TRIGGER: 'schedule',
  };
}

export async function managerSchedule(
  input: ScheduleInput,
  run: Runner,
  platform: Platform = currentPlatform()
): Promise<CommandOutcome> {
  if (input.anchor) return anchorSchedule(input, input.anchor.store, platform);
  if (input.action === 'status') return statusReport(platform, input.now);
  if (!input.authorized)
    return required('Manager scheduling changes require --apply --yes.');
  if (input.action === 'pause' || input.action === 'disable')
    return removeSchedule(input, platform);
  return enableSchedule(input, run, platform);
}

/** The schedule of a fleet with an anchor. Its workers keep to the published
 * deployment by themselves, so all there is to turn on is publishing each new
 * release.
 */
async function anchorSchedule(
  input: ScheduleInput,
  store: PullStore | null,
  platform: Platform
): Promise<CommandOutcome> {
  const now = input.now ?? new Date();
  if (input.action === 'status') {
    const checks = await anchorJobChecks(store, fleet, now);
    return {
      exitCode: 0,
      data: {
        version: 2,
        command: 'converge',
        execution: 'anchor',
        scheduling: scheduleStatus(platform),
        checks,
      },
    };
  }
  if (!input.authorized)
    return required('Schedule changes require --apply --yes.');
  if (!store)
    return required(
      'The anchor reads its work from the fleet’s bucket, and fleet.json names none under "state". Nothing was changed.'
    );
  if (input.action === 'enable')
    return required(
      'The workers of a fleet with an anchor keep to the revision converge last published, with no schedule. Run converge from the project after changing its homelab pin, or have the anchor publish each new release: homelab converge --schedule follow --apply --yes. Nothing was changed.'
    );
  return turnAnchorSchedule(input, store, { platform, now });
}

async function turnAnchorSchedule(
  input: ScheduleInput,
  store: PullStore,
  { platform, now }: { platform: Platform; now: Date }
): Promise<CommandOutcome> {
  const follow = input.action === 'follow' || input.action === 'resume';
  await writeSchedule(store, follow, now);
  // Off stops both at once; on leaves this machine's job until the anchor
  // has taken over (handOverSchedule).
  const removed = follow || platform.removeScheduledJob(LABEL).ok;
  if (!follow && removed) remember(input, false);
  return {
    exitCode: removed ? 0 : 1,
    data: {
      version: 2,
      command: 'converge',
      ok: removed,
      scheduling: follow ? 'enabled' : input.action,
      summary: follow
        ? 'The anchor publishes each new release to the fleet, whether or not the manager is awake.'
        : 'The anchor publishes no release: a new one reaches the fleet when converge runs on the manager.',
    },
  };
}

/** Moves the schedule an earlier release installed on this machine to the
 * anchor, and only once the anchor is at work: until then the manager's job
 * goes on. Null when this machine has none. The last act of a converge: the
 * job may be the very one that runs it, and launchd ends it when it is removed.
 */
export async function handOverSchedule(
  store: PullStore | null,
  {
    platform = currentPlatform(),
    follows = followsReleases,
    record,
    now = new Date(),
  }: {
    platform?: Platform;
    /** Whether the installed job follows releases; tests replace it. */
    follows?: () => boolean;
    record: (schedule: ScheduleRecord) => Promise<void>;
    now?: Date;
  }
): Promise<Check | null> {
  if (!store || !platform.scheduledJobStatus(LABEL).installed) return null;
  if ((await readSchedule(store)) === null)
    await writeSchedule(store, follows(), now);
  if (!anchorWatches(await readJobs(store), fleet, now))
    return {
      id: 'manager:schedule',
      status: 'pass',
      summary:
        'The schedule stays on the manager until the anchor has taken this revision; the next converge moves it.',
    };
  await record({
    enabled: false,
    intervalSeconds: SCHEDULE_INTERVAL_SECONDS,
    changedAt: now.toISOString(),
  });
  const removed = platform.removeScheduledJob(LABEL).ok;
  return {
    id: 'manager:schedule',
    status: removed ? 'pass' : 'warn',
    summary: removed
      ? 'The schedule moved from the manager to the anchor.'
      : 'MANAGER_SCHEDULE_NOT_REMOVED',
    ...(removed
      ? {}
      : {
          remedy: {
            action: `The anchor runs the schedule and ${LABEL} is still loaded here. Remove it: homelab converge --schedule disable --apply --yes, then --schedule follow to keep the anchor’s.`,
          },
        }),
  };
}

function followsReleases(): boolean {
  try {
    return readFileSync(launchAgentPath(LABEL), 'utf8').includes(
      'src/scheduled-release.ts'
    );
  } catch {
    return false;
  }
}

function statusReport(platform: Platform, now = new Date()): CommandOutcome {
  const history = readHistory();
  const check = scheduleCheck(history, now);
  return {
    exitCode: 0,
    data: {
      version: 2,
      command: 'converge',
      execution: 'worker-pull',
      scheduling: scheduleStatus(platform),
      intervalSeconds:
        history.schedule?.intervalSeconds ?? SCHEDULE_INTERVAL_SECONDS,
      runs: history.runs
        .filter((entry) => entry.trigger === 'schedule')
        .slice(-3)
        .reverse(),
      ...(check ? { checks: [check] } : {}),
    },
  };
}

function remember(
  input: ScheduleInput,
  enabled: boolean,
  intervalSeconds = SCHEDULE_INTERVAL_SECONDS
): void {
  try {
    (input.record ?? recordSchedule)({
      enabled,
      intervalSeconds,
      changedAt: (input.now ?? new Date()).toISOString(),
    });
  } catch {
    // The schedule changed either way; the next run records it again.
  }
}

function removeSchedule(
  input: ScheduleInput,
  platform: Platform
): CommandOutcome {
  const result = platform.removeScheduledJob(LABEL);
  if (result.ok) remember(input, false);
  return {
    exitCode: result.ok ? 0 : 1,
    data: {
      version: 2,
      command: 'converge',
      ok: result.ok,
      scheduling: input.action,
      summary: result.ok
        ? 'Manager schedule removed; node application services are untouched.'
        : 'Manager scheduler removal failed; inspect its platform status.',
    },
  };
}
/** The command that installs a published release where the schedule runs it:
 * the GitHub Release, checked against its digest and attestation (see
 * src/release-install.ts), under `<prefix>/node_modules/<name>`. The package
 * that asks runs the installer, with the Bun it runs on.
 */
export function installReleaseCommand(
  prefix: string,
  name: string,
  version: string,
  root = PACKAGE_ROOT
): string[] {
  return [
    process.execPath,
    join(root, 'src/release-install.ts'),
    '--name',
    name,
    '--prefix',
    prefix,
    '--version',
    version,
  ];
}

async function enableSchedule(
  input: ScheduleInput,
  run: Runner,
  platform: Platform
): Promise<CommandOutcome> {
  const published = input.release ?? release();
  if (!publishedRelease(published))
    return required(
      'Scheduling requires a published CLI with clean source provenance; dirty review artifacts cannot enable unattended deployment.'
    );
  const root = input.root ?? machineRoot();
  const prefix = join(root, 'runtime');
  const installed = await run(
    installReleaseCommand(prefix, published.name, published.version),
    { timeoutMs: INSTALL_TIMEOUT_MS }
  );
  if (!installed.ok)
    return required(
      'The exact CLI package could not be installed in the managed manager runtime. No schedule was enabled.'
    );
  const intervalSeconds =
    input.intervalSeconds ?? scheduleIntervals(fleet.manager).syncSeconds;
  const directory = projectDirectory();
  if (!directory)
    return required(
      'Scheduling starts in the project that holds fleet.json. Run homelab converge --schedule enable --apply --yes from that project; no schedule was enabled.'
    );
  const result = platform.installScheduledJob({
    label: LABEL,
    intervalSeconds,
    command:
      input.action === 'follow'
        ? [
            '/usr/bin/env',
            'bun',
            join(
              prefix,
              'node_modules',
              published.name,
              'src/scheduled-release.ts'
            ),
          ]
        : scheduledCommand(published, input.revision, prefix),
    logDir: join(root, 'logs'),
    workingDirectory: directory,
    env: scheduledEnvironment(),
  });
  if (result.ok) remember(input, true, intervalSeconds);
  return {
    exitCode: result.ok ? 0 : 1,
    data: {
      version: 2,
      command: 'converge',
      ok: result.ok,
      scheduling: result.ok ? 'enabled' : 'action-required',
      revision: input.revision,
      summary:
        input.action === 'follow'
          ? 'Each scheduled run converges with the newest published release, which it installs and verifies once.'
          : 'Manager schedule uses one exact package and approved revision. Linux user scheduling requires lingering; macOS LaunchAgent requires the manager user session. Inspect status and logs; boot acceptance is separate.',
    },
  };
}
function required(summary: string): CommandOutcome {
  return {
    exitCode: 1,
    data: {
      version: 2,
      command: 'converge',
      ok: false,
      scheduling: 'action-required',
      summary,
    },
  };
}

function scheduleStatus(platform: Platform) {
  const { installed, supported } = platform.scheduledJobStatus(LABEL);
  return { installed, supported };
}
