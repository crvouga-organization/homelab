import policy from '../ansible/ubuntu/policy.json';
import type { MachineClass } from './machine/machine-class';
import { hasIniSetting } from './unattended-recovery';
import { notApplicable } from './worker-features';
import type { Check, Runner } from './types';

const SYSCTL_FLOOR_KEYS = new Set([
  'fs.inotify.max_user_watches',
  'fs.inotify.max_user_instances',
  'fs.file-max',
  'vm.max_map_count',
  'net.core.rmem_max',
  'net.core.wmem_max',
  'net.core.somaxconn',
  'net.core.netdev_max_backlog',
]);

const SYSCTL_TUPLE_KEYS = new Set([
  'net.ipv4.tcp_rmem',
  'net.ipv4.tcp_wmem',
]);

const SYSCTL_STANDARD_ENTRIES = Object.entries(
  policy.performance.sysctl
).filter(([key]) => key !== 'kernel.sched_autogroup_enabled');

const REMEDY = {
  action:
    'Run homelab converge to apply worker performance, cooling and longevity tuning (kernel sysctl, TCP BBR, open-file limits, daily SSD TRIM and hardware CPU/fan policy), then rerun homelab check --workers. Inspect higher-priority /etc/sysctl.d/ overrides if a sysctl stays below policy.',
  command: 'homelab converge --node <worker>',
};

function sysctlMismatch(
  key: string,
  expected: string | number,
  observed: string | undefined
): boolean {
  if (observed === undefined) return true;
  if (SYSCTL_TUPLE_KEYS.has(key))
    return observed.replace(/\s+/g, ' ').trim() !== String(expected);
  const value = Number(observed);
  if (!Number.isFinite(value)) return true;
  if (SYSCTL_FLOOR_KEYS.has(key)) return value < Number(expected);
  return value !== Number(expected);
}

async function missingSysctls(run: Runner): Promise<string[]> {
  const missing: string[] = [];
  const keys = SYSCTL_STANDARD_ENTRIES.map(([key]) => key);
  const [sysctl, hasAutogroup] = await Promise.all([
    run(['/usr/sbin/sysctl', '-n', ...keys]),
    run(['test', '-f', '/proc/sys/kernel/sched_autogroup_enabled']),
  ]);
  if (!sysctl.ok) {
    missing.push('sysctl-unreadable');
  } else {
    const lines = sysctl.stdout
      .trim()
      .split('\n')
      .map((line) => line.trim());
    for (const [index, [key, expected]] of SYSCTL_STANDARD_ENTRIES.entries()) {
      if (sysctlMismatch(key, expected, lines[index]))
        missing.push(`sysctl-${key}`);
    }
  }
  if (hasAutogroup.ok) {
    const autogroup = await run([
      'cat',
      '/proc/sys/kernel/sched_autogroup_enabled',
    ]);
    const want = String(
      policy.performance.sysctl['kernel.sched_autogroup_enabled']
    );
    if (!autogroup.ok || autogroup.stdout.trim() !== want)
      missing.push('sysctl-kernel.sched_autogroup_enabled');
  }
  return missing;
}

async function missingTcpBbr(run: Runner): Promise<string[]> {
  const [availCc, hasBbrFile] = await Promise.all([
    run(['cat', '/proc/sys/net/ipv4/tcp_available_congestion_control']),
    run(['test', '-f', '/etc/sysctl.d/60-personal-fleet-bbr.conf']),
  ]);
  const bbrAvailable =
    availCc.ok &&
    availCc.stdout
      .trim()
      .split(/\s+/)
      .includes(policy.performance.bbr.congestionControl);
  if (!bbrAvailable && !hasBbrFile.ok) return [];
  const [activeCc, activeQdisc] = await Promise.all([
    run(['cat', '/proc/sys/net/ipv4/tcp_congestion_control']),
    run(['cat', '/proc/sys/net/core/default_qdisc']),
  ]);
  return !activeCc.ok ||
    activeCc.stdout.trim() !== policy.performance.bbr.congestionControl ||
    !activeQdisc.ok ||
    activeQdisc.stdout.trim() !== policy.performance.bbr.qdisc
    ? ['tcp-bbr']
    : [];
}

async function missingNofileLimits(run: Runner): Promise<string[]> {
  const missing: string[] = [];
  const expected = String(policy.performance.nofileLimit);
  const [systemConf, userConf] = await Promise.all([
    run(['cat', '/etc/systemd/system.conf.d/61-personal-fleet-nofile.conf']),
    run(['cat', '/etc/systemd/user.conf.d/61-personal-fleet-nofile.conf']),
  ]);
  if (
    !systemConf.ok ||
    !hasIniSetting(systemConf.stdout, 'DefaultLimitNOFILE', expected)
  )
    missing.push('nofile-system');
  if (
    !userConf.ok ||
    !hasIniSetting(userConf.stdout, 'DefaultLimitNOFILE', expected)
  )
    missing.push('nofile-user');
  return missing;
}

async function missingFstrim(run: Runner): Promise<string[]> {
  const unit = await run([
    'test',
    '-f',
    '/usr/lib/systemd/system/fstrim.timer',
  ]);
  if (!unit.ok) return [];
  const [enabled, active] = await Promise.all([
    run(['systemctl', 'is-enabled', 'fstrim.timer']),
    run(['systemctl', 'is-active', 'fstrim.timer']),
  ]);
  return !enabled.ok ||
    enabled.stdout.trim() !== 'enabled' ||
    !active.ok ||
    active.stdout.trim() !== 'active'
    ? ['fstrim-timer']
    : [];
}

async function hardwareTuning(
  run: Runner
): Promise<{ missing: string[]; label?: string }> {
  const [productRes, driverRes] = await Promise.all([
    run(['cat', '/sys/class/dmi/id/product_name']),
    run(['cat', '/sys/devices/system/cpu/cpufreq/policy0/scaling_driver']),
  ]);
  const product = productRes.ok ? productRes.stdout.trim() : '';
  const driver = driverRes.ok ? driverRes.stdout.trim() : '';
  const missing: string[] = [];

  if (product === 'MS-A2' && driver === 'amd-pstate-epp') {
    const cpuinfo = await run(['cat', '/proc/cpuinfo']);
    if (!cpuinfo.ok || !cpuinfo.stdout.includes('9955HX')) return { missing };
    const [active, enabled, ppd, inspect] = await Promise.all([
      run(['systemctl', 'is-active', 'homelab-quiet-amd.service']),
      run(['systemctl', 'is-enabled', 'homelab-quiet-amd.service']),
      run(['systemctl', 'is-active', 'power-profiles-daemon.service']),
      run([
        '/usr/bin/python3',
        '-I',
        '-B',
        '/usr/local/lib/homelab-quiet-cpu.py',
        'amd',
        '--inspect',
      ]),
    ]);
    if (
      !active.ok ||
      active.stdout.trim() !== 'active' ||
      !enabled.ok ||
      enabled.stdout.trim() !== 'enabled'
    )
      missing.push('amd-cpu-unit');
    if (ppd.ok && ppd.stdout.trim() === 'active') missing.push('amd-ppd-active');
    if (!inspect.ok || inspect.stdout.trim() !== 'converged')
      missing.push('amd-cpu-policy');
    return { missing, label: 'AMD performance CPU policy' };
  }

  if (product === 'Mac14,13' && driver === 'apple-cpufreq') {
    const [active, enabled, modprobeConf, inspect] = await Promise.all([
      run(['systemctl', 'is-active', 'homelab-quiet-apple.service']),
      run(['systemctl', 'is-enabled', 'homelab-quiet-apple.service']),
      run(['cat', '/etc/modprobe.d/60-homelab-macsmc-fan.conf']),
      run([
        '/usr/bin/python3',
        '-I',
        '-B',
        '/usr/local/lib/homelab-quiet-cpu.py',
        'apple',
        '--inspect',
      ]),
    ]);
    if (
      !active.ok ||
      active.stdout.trim() !== 'active' ||
      !enabled.ok ||
      enabled.stdout.trim() !== 'enabled'
    )
      missing.push('apple-cpu-unit');
    if (
      !modprobeConf.ok ||
      !modprobeConf.stdout.includes('options macsmc_hwmon fan_control=1')
    )
      missing.push('apple-fan-modprobe');
    if (!inspect.ok || inspect.stdout.trim() !== 'converged')
      missing.push('apple-cpu-fan-policy');
    return {
      missing,
      label: 'Apple performance CPU, boost and maximum fan cooling',
    };
  }

  return { missing };
}

/** Measure live worker performance, cooling and SSD longevity settings:
 * kernel sysctls, TCP BBR congestion control, systemd open-file limits,
 * daily SSD TRIM, and tested hardware CPU/fan cooling policy. */
export async function workerPerformanceCheck(
  run: Runner,
  machine: MachineClass = 'physical'
): Promise<Check> {
  const id = 'worker:performance';
  if (machine === 'unsupported')
    return notApplicable(
      id,
      'kernel, CPU and fan tuning do not apply inside a container'
    );

  const [sysctls, bbr, nofile, fstrim, hardware] = await Promise.all([
    missingSysctls(run),
    missingTcpBbr(run),
    missingNofileLimits(run),
    missingFstrim(run),
    hardwareTuning(run),
  ]);
  const missing = [...sysctls, ...bbr, ...nofile, ...fstrim, ...hardware.missing];

  if (missing.length > 0)
    return {
      id,
      status: 'fail',
      summary: `WORKER_PERFORMANCE_DRIFT: ${missing.join(', ')}.`,
      remedy: REMEDY,
    };

  return {
    id,
    status: 'pass',
    summary: `Kernel performance limits, TCP BBR, system and user open-file limits and daily SSD TRIM are active${hardware.label ? `, with ${hardware.label}` : ''}.`,
  };
}
