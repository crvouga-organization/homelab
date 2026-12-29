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

const SYSCTL_TUPLE_KEYS = new Set(['net.ipv4.tcp_rmem', 'net.ipv4.tcp_wmem']);

const SYSCTL_STANDARD_ENTRIES = Object.entries(
  policy.performance.sysctl
).filter(([key]) => key !== 'kernel.sched_autogroup_enabled');

const SMARTD_MARKER = '# Managed by homelab: periodic SMART self-tests';

const REMEDY = {
  action:
    'Run homelab converge to apply worker performance, cooling and longevity tuning (kernel sysctl, TCP BBR, open-file limits, daily SSD TRIM, scheduled SMART self-tests and hardware CPU/GPU longevity policy), then rerun homelab check --workers. Inspect higher-priority /etc/sysctl.d/ overrides if a sysctl stays below policy.',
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

async function unitActiveAndEnabled(
  run: Runner,
  unit: string
): Promise<boolean> {
  const [active, enabled] = await Promise.all([
    run(['systemctl', 'is-active', unit]),
    run(['systemctl', 'is-enabled', unit]),
  ]);
  return (
    active.ok &&
    active.stdout.trim() === 'active' &&
    enabled.ok &&
    enabled.stdout.trim() === 'enabled'
  );
}

async function missingFstrim(run: Runner): Promise<string[]> {
  const unit = await run([
    'test',
    '-f',
    '/usr/lib/systemd/system/fstrim.timer',
  ]);
  if (!unit.ok) return [];
  return (await unitActiveAndEnabled(run, 'fstrim.timer'))
    ? []
    : ['fstrim-timer'];
}

async function inspectCpuAdapter(
  run: Runner,
  profile: 'amd' | 'amd-generic' | 'intel' | 'apple'
): Promise<boolean> {
  const inspect = await run([
    '/usr/bin/python3',
    '-I',
    '-B',
    '/usr/local/lib/homelab-quiet-cpu.py',
    profile,
    '--inspect',
  ]);
  return inspect.ok && inspect.stdout.trim() === 'converged';
}

async function amdHardwareTuning(
  run: Runner,
  unit: string,
  profile: 'amd' | 'amd-generic'
): Promise<{ missing: string[]; label: string }> {
  const [unitOk, ppd, policyOk] = await Promise.all([
    unitActiveAndEnabled(run, unit),
    run(['systemctl', 'is-active', 'power-profiles-daemon.service']),
    inspectCpuAdapter(run, profile),
  ]);
  const missing = [
    ...(unitOk ? [] : ['amd-cpu-unit']),
    ...(ppd.ok && ppd.stdout.trim() === 'active' ? ['amd-ppd-active'] : []),
    ...(policyOk ? [] : ['amd-cpu-policy']),
  ];
  return { missing, label: 'AMD long-life CPU policy' };
}

async function intelHardwareTuning(
  run: Runner
): Promise<{ missing: string[]; label?: string }> {
  const status = await run([
    'cat',
    '/sys/devices/system/cpu/intel_pstate/status',
  ]);
  if (!status.ok || status.stdout.trim() !== 'active') return { missing: [] };
  const [unitOk, ppd, policyOk] = await Promise.all([
    unitActiveAndEnabled(run, 'homelab-quiet-intel.service'),
    run(['systemctl', 'is-active', 'power-profiles-daemon.service']),
    inspectCpuAdapter(run, 'intel'),
  ]);
  const missing = [
    ...(unitOk ? [] : ['intel-cpu-unit']),
    ...(ppd.ok && ppd.stdout.trim() === 'active' ? ['intel-ppd-active'] : []),
    ...(policyOk ? [] : ['intel-cpu-policy']),
  ];
  return { missing, label: 'Intel long-life CPU policy' };
}

async function appleHardwareTuning(
  run: Runner
): Promise<{ missing: string[]; label?: string }> {
  const [unitOk, fanOverride, policyOk] = await Promise.all([
    unitActiveAndEnabled(run, 'homelab-quiet-apple.service'),
    run(['test', '-e', '/etc/modprobe.d/60-homelab-macsmc-fan.conf']),
    inspectCpuAdapter(run, 'apple'),
  ]);
  const missing = [
    ...(unitOk ? [] : ['apple-cpu-unit']),
    // Fan speeds belong to the SMC firmware: an override must not stay behind.
    ...(fanOverride.ok ? ['apple-fan-override'] : []),
    ...(policyOk ? [] : ['apple-cpu-policy']),
  ];
  return { missing, label: 'Apple scheduler CPU policy with firmware fans' };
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
  if (driver === 'amd-pstate-epp') {
    if (product === 'MS-A2') {
      const cpuinfo = await run(['cat', '/proc/cpuinfo']);
      if (cpuinfo.ok && cpuinfo.stdout.includes('9955HX'))
        return amdHardwareTuning(run, 'homelab-quiet-amd.service', 'amd');
    }
    return amdHardwareTuning(
      run,
      'homelab-quiet-amd-generic.service',
      'amd-generic'
    );
  }
  if (driver === 'intel_pstate') return intelHardwareTuning(run);
  if (driver === 'apple-cpufreq') return appleHardwareTuning(run);
  return { missing: [] };
}

async function gpuPowerTuning(
  run: Runner
): Promise<{ missing: string[]; label?: string }> {
  const inspect = await run([
    '/usr/bin/python3',
    '-I',
    '-B',
    '/usr/local/lib/homelab-longevity-gpu.py',
    '--inspect',
  ]);
  const state = inspect.ok ? inspect.stdout.trim() : '';
  // worker:hardware-health reports a GPU that is missing, does not answer or
  // needs a reset.
  if (!['converged', 'drift'].includes(state)) return { missing: [] };
  const unitOk = await unitActiveAndEnabled(
    run,
    'homelab-longevity-gpu.service'
  );
  const missing = [
    ...(unitOk ? [] : ['gpu-power-unit']),
    ...(state === 'converged' ? [] : ['gpu-power-policy']),
  ];
  return { missing, label: 'GPU power limit' };
}

async function hasSmartCapableDrive(run: Runner): Promise<boolean> {
  const scan = await run([
    'sudo',
    '-n',
    '/usr/sbin/smartctl',
    '--json=c',
    '--scan-open',
  ]);
  try {
    const parsed = JSON.parse(scan.stdout) as {
      devices?: { name?: unknown; protocol?: unknown }[];
    };
    return (parsed.devices ?? []).some(
      ({ name, protocol }) =>
        typeof name === 'string' &&
        ((protocol === 'NVMe' && /^\/dev\/nvme\d+$/.test(name)) ||
          ((protocol === 'ATA' || protocol === 'SAT') &&
            /^\/dev\/sd[a-z]+$/.test(name)))
    );
  } catch {
    return false;
  }
}

async function smartdLongevity(
  run: Runner
): Promise<{ missing: string[]; label?: string }> {
  const binary = await run(['test', '-x', '/usr/sbin/smartd']);
  if (!binary.ok) return { missing: [] };
  const [conf, hasDrive] = await Promise.all([
    run(['cat', '/etc/smartd.conf']),
    hasSmartCapableDrive(run),
  ]);
  const managed = conf.ok && conf.stdout.includes(SMARTD_MARKER);
  if (!managed && !hasDrive) return { missing: [] };
  const confOk =
    managed &&
    conf.stdout.includes(`-s ${policy.longevity.smartd.schedule}`) &&
    conf.stdout.includes('-n standby');
  const unitOk = await unitActiveAndEnabled(run, 'smartmontools.service');
  const missing = [
    ...(confOk ? [] : ['smartd-config']),
    ...(unitOk ? [] : ['smartd-service']),
  ];
  return { missing, label: 'scheduled SMART self-tests' };
}

function joinLabels(labels: string[]): string {
  if (labels.length <= 1) return labels[0] ?? '';
  return `${labels.slice(0, -1).join(', ')} and ${labels.at(-1)}`;
}

/** Measure live worker performance, cooling and SSD longevity settings:
 * kernel sysctls, TCP BBR congestion control, systemd open-file limits,
 * daily SSD TRIM, scheduled SMART self-tests, and physical CPU/GPU longevity
 * policies (fans stay with firmware). */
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

  const none: { missing: string[]; label?: string } = { missing: [] };
  const [sysctls, bbr, nofile, fstrim, hardware, gpu, smartd] =
    await Promise.all([
      missingSysctls(run),
      missingTcpBbr(run),
      missingNofileLimits(run),
      missingFstrim(run),
      machine === 'physical' ? hardwareTuning(run) : none,
      machine === 'physical' ? gpuPowerTuning(run) : none,
      machine === 'physical' ? smartdLongevity(run) : none,
    ]);
  const missing = [
    ...sysctls,
    ...bbr,
    ...nofile,
    ...fstrim,
    ...hardware.missing,
    ...smartd.missing,
  ];

  // A GPU that refuses its limit runs warmer. That must not hold up the
  // deployment of everything else, so on its own it is a warning.
  if (missing.length + gpu.missing.length > 0)
    return {
      id,
      status: missing.length > 0 ? 'fail' : 'warn',
      summary: `WORKER_PERFORMANCE_DRIFT: ${[...missing, ...gpu.missing].join(', ')}.`,
      remedy: REMEDY,
    };

  const labels = [hardware.label, gpu.label, smartd.label].filter(
    (label): label is string => label !== undefined
  );
  return {
    id,
    status: 'pass',
    summary: `Kernel performance limits, TCP BBR, system and user open-file limits and daily SSD TRIM are active${labels.length > 0 ? `, with ${joinLabels(labels)}` : ''}.`,
  };
}
