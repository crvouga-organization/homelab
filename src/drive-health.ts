import { z } from 'zod';
import policy from '../ansible/ubuntu/policy.json';
import type { MachineClass } from './machine/machine-class';
import { notApplicable } from './worker-features';
import type { Check, Runner } from './types';

const id = 'worker:drive-health';
const limits = policy.driveHealth;
const DAY_HOURS = 24;
/** NVMe counts a data unit as 1000 blocks of 512 bytes. */
const UNITS_PER_TB = 1e12 / 512_000;

const count = z.number().int().nonnegative();

const Scan = z.object({
  devices: z.array(z.object({ name: z.string(), protocol: z.string() })),
});

const Health = z.object({
  nvme_smart_health_information_log: z.object({
    critical_warning: count,
    available_spare: count,
    available_spare_threshold: count,
    percentage_used: count,
    data_units_written: count,
    power_on_hours: count,
    media_errors: count,
  }),
});

type Log = z.infer<typeof Health>['nvme_smart_health_information_log'];
type Finding = { status: 'pass' | 'warn' | 'fail'; text: string };

function parse<T>(schema: z.ZodType<T>, text: string): T | null {
  try {
    return schema.safeParse(JSON.parse(text)).data ?? null;
  } catch {
    return null;
  }
}

/** Powered-on days until the rated endurance is used at the drive's average
 * wear so far, or null while too little is used to tell. */
function daysLeft(log: Log): number | null {
  if (log.percentage_used < limits.projectFromUsedPercent) return null;
  const hoursPerPercent = log.power_on_hours / log.percentage_used;
  return Math.floor(
    (Math.max(0, 100 - log.percentage_used) * hoursPerPercent) / DAY_HOURS
  );
}

function judge(name: string, log: Log): Finding {
  const days = daysLeft(log);
  const measured = `${name}: ${log.percentage_used}% of its rated endurance used, ${(log.data_units_written / UNITS_PER_TB).toFixed(1)} TB written in ${log.power_on_hours} powered-on hours, ${log.available_spare}% spare`;
  const failing = [
    ...(log.critical_warning === 0 ? [] : ['critical warning']),
    ...(log.media_errors === 0 ? [] : [`${log.media_errors} media errors`]),
    ...(log.available_spare > log.available_spare_threshold
      ? []
      : ['spare exhausted']),
    ...(log.percentage_used < limits.failUsedPercent ? [] : ['worn out']),
  ];
  if (failing.length > 0)
    return {
      status: 'fail',
      text: `DRIVE_FAILING (${failing.join(', ')}) ${measured}`,
    };
  if (days !== null && days < limits.warnDaysLeft)
    return {
      status: 'warn',
      text: `DRIVE_WEARING_FAST ${measured}, about ${days} powered-on days left at that rate`,
    };
  if (log.percentage_used >= limits.warnUsedPercent)
    return { status: 'warn', text: `DRIVE_WORN ${measured}` };
  return { status: 'pass', text: measured };
}

const REMEDY = {
  action:
    'Find what writes: compare wbytes in io.stat under /sys/fs/cgroup/user.slice and system.slice on the worker, and move the heaviest writers to another worker or to the RAM-backed /tmp. Order a replacement for a drive that is failing or worn, and push the work it holds first.',
};

/** Wear and errors as the drives of a physical worker report them. smartctl's
 * exit status is a bit mask that is also set by a failing drive, so its
 * output is read whatever the status. */
export async function driveHealthCheck(
  run: Runner,
  machine: MachineClass
): Promise<Check> {
  if (machine !== 'physical')
    return notApplicable(id, 'only a physical machine has drives of its own');
  const smartctl = ['sudo', '-n', '/usr/sbin/smartctl', '--json=c'];
  const scan = parse(Scan, (await run([...smartctl, '--scan-open'])).stdout);
  const drives = (scan?.devices ?? []).filter(
    ({ name, protocol }) => protocol === 'NVMe' && /^\/dev\/nvme\d+$/.test(name)
  );
  if (scan && drives.length === 0)
    return notApplicable(id, 'the machine has no NVMe drive');
  const findings = await Promise.all(
    drives.map(async ({ name }): Promise<Finding> => {
      const read = await run([...smartctl, '--health', '--attributes', name]);
      const health = parse(Health, read.stdout);
      const label = name.replace('/dev/', '');
      return health
        ? judge(label, health.nvme_smart_health_information_log)
        : { status: 'warn', text: `DRIVE_HEALTH_UNMEASURED ${label}` };
    })
  );
  if (!scan) findings.push({ status: 'warn', text: 'DRIVE_HEALTH_UNMEASURED' });
  const status =
    (['fail', 'warn'] as const).find((level) =>
      findings.some((finding) => finding.status === level)
    ) ?? 'pass';
  return {
    id,
    status,
    summary: `${findings.map((finding) => finding.text).join('; ')}.`,
    ...(status === 'pass' ? {} : { remedy: REMEDY }),
  };
}
