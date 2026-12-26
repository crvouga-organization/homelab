import { z } from 'zod';
import policy from '../ansible/ubuntu/policy.json';
import type { MachineClass } from './machine/machine-class';
import { notApplicable } from './worker-features';
import type { Check, Runner } from './types';

const id = 'worker:drive-health';
const limits = policy.driveHealth;
const thermal = policy.longevity.thermal;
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
    temperature: count.optional(),
    warning_temp_time: count.optional(),
    critical_comp_time: count.optional(),
    unsafe_shutdowns: count.optional(),
  }),
});

const SataAttribute = z.object({
  id: count,
  value: count.optional(),
  raw: z.object({ value: count }).optional(),
});

const SataHealth = z
  .object({
    smart_status: z.object({ passed: z.boolean() }).optional(),
    temperature: z.object({ current: count }).optional(),
    ata_smart_attributes: z
      .object({ table: z.array(SataAttribute) })
      .optional(),
  })
  .refine(
    (data) =>
      data.smart_status !== undefined ||
      data.temperature !== undefined ||
      data.ata_smart_attributes !== undefined
  );

type Log = z.infer<typeof Health>['nvme_smart_health_information_log'];
type SataLog = z.infer<typeof SataHealth>;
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

function nvmeFailures(log: Log): string[] {
  const failing: string[] = [];
  if (log.critical_warning !== 0) failing.push('critical warning');
  if (log.media_errors !== 0) failing.push(`${log.media_errors} media errors`);
  if (log.available_spare <= log.available_spare_threshold)
    failing.push('spare exhausted');
  if (log.percentage_used >= limits.failUsedPercent) failing.push('worn out');
  if ((log.critical_comp_time ?? 0) > 0)
    failing.push('critical temperature time');
  if ((log.temperature ?? -1) >= thermal.driveFailC)
    failing.push(`temperature ${log.temperature}°C`);
  return failing;
}

function nvmeHotReasons(log: Log): string[] {
  const reasons: string[] = [];
  if ((log.temperature ?? -1) >= thermal.driveWarnC)
    reasons.push(`temperature ${log.temperature}°C`);
  if ((log.warning_temp_time ?? 0) > 0)
    reasons.push(`${log.warning_temp_time}m warning temperature time`);
  return reasons;
}

function judgeNvme(name: string, log: Log): Finding {
  const days = daysLeft(log);
  const tempText =
    log.temperature === undefined ? '' : `, ${log.temperature}°C`;
  const unsafeText =
    log.unsafe_shutdowns !== undefined && log.unsafe_shutdowns > 0
      ? `, ${log.unsafe_shutdowns} unsafe shutdowns`
      : '';
  const measured = `${name}: ${log.percentage_used}% of its rated endurance used, ${(log.data_units_written / UNITS_PER_TB).toFixed(1)} TB written in ${log.power_on_hours} powered-on hours, ${log.available_spare}% spare${tempText}${unsafeText}`;
  const failing = nvmeFailures(log);
  if (failing.length > 0)
    return {
      status: 'fail',
      text: `DRIVE_FAILING (${failing.join(', ')}) ${measured}`,
    };
  const hotReasons = nvmeHotReasons(log);
  if (hotReasons.length > 0)
    return {
      status: 'warn',
      text: `DRIVE_HOT (${hotReasons.join(', ')}) ${measured}`,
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

function sataWearUsed(
  table: z.infer<typeof SataAttribute>[]
): number | undefined {
  for (const attrId of [231, 233, 177]) {
    const attr = table.find((entry) => entry.id === attrId);
    if (attr?.value !== undefined && attr.value <= 100) return 100 - attr.value;
  }
  return undefined;
}

function sataFailures(
  log: SataLog,
  table: z.infer<typeof SataAttribute>[],
  used: number | undefined,
  temp: number | undefined
): string[] {
  const rawOf = (attrId: number) =>
    table.find((entry) => entry.id === attrId)?.raw?.value ?? 0;
  const reallocated = rawOf(5);
  const pending = rawOf(197);
  const uncorrectable = rawOf(198);
  const failing: string[] = [];
  if (log.smart_status?.passed === false) failing.push('SMART failed');
  if (reallocated > 0) failing.push(`${reallocated} reallocated sectors`);
  if (pending > 0) failing.push(`${pending} pending sectors`);
  if (uncorrectable > 0) failing.push(`${uncorrectable} uncorrectable sectors`);
  if ((used ?? -1) >= limits.failUsedPercent) failing.push('worn out');
  if ((temp ?? -1) >= thermal.driveFailC) failing.push(`temperature ${temp}°C`);
  return failing;
}

function judgeSata(name: string, log: SataLog): Finding {
  const table = log.ata_smart_attributes?.table ?? [];
  const temp = log.temperature?.current;
  const used = sataWearUsed(table);
  const details = [
    ...(used === undefined ? [] : [`${used}% of its rated endurance used`]),
    ...(temp === undefined ? [] : [`${temp}°C`]),
  ];
  const measured = `${name}: ${details.length > 0 ? details.join(', ') : 'SMART passed'}`;
  const failing = sataFailures(log, table, used, temp);
  if (failing.length > 0)
    return {
      status: 'fail',
      text: `DRIVE_FAILING (${failing.join(', ')}) ${measured}`,
    };
  if (temp !== undefined && temp >= thermal.driveWarnC)
    return {
      status: 'warn',
      text: `DRIVE_HOT (temperature ${temp}°C) ${measured}`,
    };
  if (used !== undefined && used >= limits.warnUsedPercent)
    return { status: 'warn', text: `DRIVE_WORN ${measured}` };
  return { status: 'pass', text: measured };
}

const REMEDY = {
  action:
    'Find what writes: compare wbytes in io.stat under /sys/fs/cgroup/user.slice and system.slice on the worker, and move the heaviest writers to another worker or to the RAM-backed /tmp. Improve airflow or heatsink contact for a hot drive, and order a replacement for a drive that is failing or worn after pushing the work it holds.',
};

/** Wear, temperature and errors as the NVMe and SATA drives of a physical
 * worker report them. smartctl's exit status is a bit mask that is also set
 * by a failing drive, so its output is read whatever the status. */
export async function driveHealthCheck(
  run: Runner,
  machine: MachineClass
): Promise<Check> {
  if (machine !== 'physical')
    return notApplicable(id, 'only a physical machine has drives of its own');
  const smartctl = ['sudo', '-n', '/usr/sbin/smartctl', '--json=c'];
  const scan = parse(Scan, (await run([...smartctl, '--scan-open'])).stdout);
  const drives = (scan?.devices ?? []).filter(
    ({ name, protocol }) =>
      (protocol === 'NVMe' && /^\/dev\/nvme\d+$/.test(name)) ||
      ((protocol === 'ATA' || protocol === 'SAT') &&
        /^\/dev\/sd[a-z]+$/.test(name))
  );
  if (scan && drives.length === 0)
    return notApplicable(id, 'the machine has no NVMe or SATA drive');
  const findings = await Promise.all(
    drives.map(async ({ name, protocol }): Promise<Finding> => {
      const read = await run([...smartctl, '--health', '--attributes', name]);
      const label = name.replace('/dev/', '');
      if (protocol === 'NVMe') {
        const health = parse(Health, read.stdout);
        return health
          ? judgeNvme(label, health.nvme_smart_health_information_log)
          : { status: 'warn', text: `DRIVE_HEALTH_UNMEASURED ${label}` };
      }
      const health = parse(SataHealth, read.stdout);
      return health
        ? judgeSata(label, health)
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
