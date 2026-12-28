import policy from '../ansible/ubuntu/policy.json';
import type { Check, Runner } from './types';

export const SYSTEMD_WATCHDOG_CONFIG =
  '/etc/systemd/system.conf.d/60-personal-fleet.conf';
export const GRUB_RECOVERY_CONFIG = '/etc/default/grub.d/60-personal-fleet.cfg';
export const CONNECTIVITY_WATCHDOG_TIMER =
  'personal-fleet-connectivity-watchdog.timer';

const REMEDY = {
  action:
    'Run homelab converge to apply the unattended recovery policy (kernel panic/lockup reboot, systemd hardware watchdog, GRUB unattended boot with a fallback kernel, connectivity watchdog, power-loss-safe Git writes and remote-access OOM protection), then rerun homelab check --workers.',
  command: 'homelab converge --node <worker>',
};

export function hasIniSetting(
  content: string,
  key: string,
  expected: string
): boolean {
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedVal = expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^\\s*${escapedKey}\\s*=\\s*${escapedVal}\\s*$`, 'm').test(
    content
  );
}

async function hasKernelPanicRecovery(run: Runner): Promise<boolean> {
  const expected = policy.unattendedRecovery;
  const sysctl = await run([
    '/usr/sbin/sysctl',
    '-n',
    'kernel.panic',
    'kernel.panic_on_oops',
    'kernel.softlockup_panic',
  ]);
  if (!sysctl.ok) return false;
  const lines = sysctl.stdout
    .trim()
    .split('\n')
    .map((line) => line.trim());
  const want = [
    String(expected.kernelPanicSeconds),
    String(expected.panicOnOops),
    String(expected.softlockupPanic),
  ];
  return want.every((value, index) => lines[index] === value);
}

async function hasSystemdWatchdog(run: Runner): Promise<boolean> {
  const expected = policy.unattendedRecovery;
  const watchdog = await run(['cat', SYSTEMD_WATCHDOG_CONFIG]);
  return (
    watchdog.ok &&
    hasIniSetting(
      watchdog.stdout,
      'RuntimeWatchdogSec',
      expected.runtimeWatchdogSec
    ) &&
    hasIniSetting(
      watchdog.stdout,
      'RebootWatchdogSec',
      expected.rebootWatchdogSec
    )
  );
}

/** systemd pets the watchdog only when a device exists: a configured
 * timeout without one never resets a hung machine. A virtual machine's
 * provider restarts it instead, so only physical hardware needs one.
 */
async function hasHardwareWatchdog(run: Runner): Promise<boolean> {
  const { device } = policy.unattendedRecovery.hardwareWatchdog;
  const state = await run(['cat', `${device}/state`]);
  if (state.ok) return state.stdout.trim() === 'active';
  return (await run(['systemd-detect-virt', '--quiet'])).ok;
}

async function hasGrubUnattendedBoot(run: Runner): Promise<boolean> {
  const hasGrub = await run(['test', '-f', '/etc/default/grub']);
  if (!hasGrub.ok) return true;
  const grub = await run(['cat', GRUB_RECOVERY_CONFIG]);
  const { grubTimeoutSeconds, kernelPanicSeconds } = policy.unattendedRecovery;
  return (
    grub.ok &&
    [
      `GRUB_RECORDFAIL_TIMEOUT=${grubTimeoutSeconds}`,
      'GRUB_DISABLE_SUBMENU=true',
    ].every((line) => grub.stdout.split('\n').includes(line)) &&
    [
      'fsck.repair=yes',
      `panic=${kernelPanicSeconds}`,
      'rd.shell=0',
      'rd.emergency=reboot',
    ].every((option) => grub.stdout.includes(option))
  );
}

/** GRUB starts an older kernel when the newest does not come up: the script
 * that generates its menu is installed, and every boot reports back. */
async function hasKernelFallback(run: Runner): Promise<boolean> {
  const hasGrub = await run(['test', '-f', '/etc/default/grub']);
  if (!hasGrub.ok) return true;
  const { grubScript, unit } = policy.unattendedRecovery.kernelFallback;
  const script = await run(['test', '-x', grubScript]);
  const reports = await run(['systemctl', 'is-enabled', unit]);
  return script.ok && reports.ok;
}

/** A disk that cannot be mounted does not end the boot in emergency mode, and
 * what does end there restarts. */
async function leavesEmergencyMode(run: Runner): Promise<boolean> {
  const disks = await run([
    'systemctl',
    'show',
    'local-fs.target',
    '--property=OnFailure',
    '--value',
  ]);
  const restarts = await run([
    'systemctl',
    'is-enabled',
    policy.unattendedRecovery.emergencyMode.timer,
  ]);
  return disks.ok && disks.stdout.trim() === '' && restarts.ok;
}

async function hasConnectivityWatchdog(run: Runner): Promise<boolean> {
  const timer = await run([
    'systemctl',
    'is-active',
    CONNECTIVITY_WATCHDOG_TIMER,
  ]);
  const script = await run([
    'test',
    '-r',
    policy.unattendedRecovery.connectivityWatchdog.script,
  ]);
  return timer.ok && script.ok;
}

/** Git flushes committed objects, refs and the index, so a power cut never
 * leaves an empty object in a checkout. Read from the file converge writes,
 * whatever the environment says about system configuration.
 */
async function hasGitDurability(run: Runner): Promise<boolean> {
  const expected = policy.unattendedRecovery.gitDurability;
  const read = (key: string) =>
    run(['git', 'config', '--file', expected.config, '--get', key]);
  const [fsync, method] = await Promise.all([
    read('core.fsync'),
    read('core.fsyncMethod'),
  ]);
  return (
    fsync.ok &&
    fsync.stdout.trim() === expected.fsync &&
    method.ok &&
    method.stdout.trim() === expected.fsyncMethod
  );
}

async function missingOomProtections(run: Runner): Promise<string[]> {
  const missing: string[] = [];
  for (const service of policy.remoteAccessServices) {
    const oom = await run([
      'systemctl',
      'show',
      `${service}.service`,
      '--property=OOMScoreAdjust',
      '--value',
    ]);
    if (!oom.ok || oom.stdout.trim() !== '-1000')
      missing.push(`oom-protection-${service}`);
  }
  return missing;
}

/** A warning converge answers: it authorises the manager's key (authoriseManager,
 * src/cli/fleet-sync-worker.ts). */
export const LAN_KEY_MISSING = 'WORKER_LAN_KEY_MISSING';

/** Somebody can log in without Tailscale's own SSH: the firewall lets private
 * networks reach sshd while Tailscale is down, and sshd takes keys only. */
async function authorizesKey(run: Runner): Promise<boolean> {
  // Fails for a file that holds no valid key, or that does not exist.
  const keys = await run([
    'sh',
    '-c',
    'ssh-keygen -l -f ~/.ssh/authorized_keys',
  ]);
  return keys.ok;
}

/** Measure unattended remote-server recovery settings on an Ubuntu worker:
 * kernel panic/oops/softlockup auto-reboot, systemd hardware watchdog drop-in
 * and a device it is petting,
 * GRUB recordfail/fsck.repair config and the fallback to an older kernel (when GRUB is present), connectivity
 * self-healing watchdog timer, Git's power-loss flushes, and OOM protection for remote-access services. */
export async function unattendedRecoveryCheck(run: Runner): Promise<Check> {
  const id = 'worker:unattended-recovery';
  const missing: string[] = [];

  if (!(await hasKernelPanicRecovery(run)))
    missing.push('kernel-panic-recovery');
  if (!(await hasSystemdWatchdog(run))) missing.push('systemd-watchdog');
  if (!(await hasHardwareWatchdog(run))) missing.push('hardware-watchdog');
  if (!(await hasGrubUnattendedBoot(run))) missing.push('grub-unattended-boot');
  if (!(await hasKernelFallback(run))) missing.push('kernel-fallback');
  if (!(await leavesEmergencyMode(run))) missing.push('emergency-mode');
  if (!(await hasConnectivityWatchdog(run)))
    missing.push('connectivity-watchdog');
  if (!(await hasGitDurability(run))) missing.push('git-durability');
  missing.push(...(await missingOomProtections(run)));

  if (missing.length > 0)
    return {
      id,
      status: 'fail',
      summary: `UNATTENDED_RECOVERY_INCOMPLETE: missing ${missing.join(', ')}.`,
      remedy: REMEDY,
    };
  if (!(await authorizesKey(run)))
    return {
      id,
      status: 'warn',
      summary: `${LAN_KEY_MISSING}: this worker authorises no SSH key, so nobody could log in over the local network while Tailscale is down.`,
      remedy: {
        action:
          "Run homelab converge on the manager: it authorises the manager's ~/.ssh/id_ed25519.pub on this worker. If the manager has no such key, make one there first (ssh-keygen -t ed25519).",
      },
    };

  return {
    id,
    status: 'pass',
    summary:
      'Kernel panic/lockup reboot, systemd hardware watchdog on a live watchdog device, unattended GRUB boot with a fallback kernel, connectivity watchdog, power-loss-safe Git writes and remote-access OOM protection are configured.',
  };
}

/** Whether a kernel update did not start on this machine, so that GRUB runs an
 * older kernel (ansible/ubuntu/grub-fallback.sh). It writes the version it
 * gave up on where every user can read it. */
export async function kernelCheck(run: Runner): Promise<Check> {
  const id = 'worker:kernel';
  const running = (await run(['uname', '-r'])).stdout.trim();
  const grub = await run(['cat', '/boot/grub/grubenv']);
  const failed = /^homelab_failed=(.+)$/m.exec(grub.stdout)?.[1];
  // Power cuts alone can use up the attempts of a kernel that is fine.
  if (!failed || failed === running)
    return {
      id,
      status: 'pass',
      summary: `No kernel failed to start; ${running} runs.`,
    };
  return {
    id,
    status: 'warn',
    summary: `WORKER_KERNEL_FALLBACK: kernel ${failed} did not come up, so ${running} runs until the next kernel update.`,
    remedy: {
      action:
        'Nothing is broken now, and the next kernel update is tried by itself. To try the skipped kernel again, for example after repeated power cuts, run sudo grub-editenv /boot/grub/grubenv unset homelab_failed on the worker and reboot it when no agent turn is running.',
    },
  };
}
