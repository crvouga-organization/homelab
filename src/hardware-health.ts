import { z } from 'zod';
import policy from '../ansible/ubuntu/policy.json';
import { gpuFindings, GpuReading } from './gpu-health';
import type { MachineClass } from './machine/machine-class';
import { pcieFindings, PcieReading } from './pcie-health';
import { notApplicable } from './worker-features';
import type { Check, Runner } from './types';

const id = 'worker:hardware-health';
const { cooling, thermal } = policy.longevity;

const Reading = GpuReading.extend(PcieReading.shape).extend({
  guardStale: z.boolean().optional(),
  overBudget: z.boolean().optional(),
  unsafeDelta: z.number().int().nonnegative().optional(),
  coolingRiseC: z.number().finite().nullish(),
  dailyGB: z.number().nonnegative().nullish(),
  wearDays: z.number().int().nonnegative().nullish(),
  cpuMaxC: z.number().finite().nullable(),
  gpuMaxC: z.number().finite().nullable(),
  dimmMaxC: z.number().finite().nullable(),
  driveMaxC: z.number().finite().nullable(),
  edacCorrectable: z.number().int().nonnegative().nullable(),
  edacUncorrectable: z.number().int().nonnegative().nullable(),
  cpuThrottleCount: z.number().int().nonnegative().nullable(),
});

type Telemetry = z.infer<typeof Reading>;

function parseReading(text: string): Telemetry | null {
  try {
    return Reading.safeParse(JSON.parse(text)).data ?? null;
  } catch {
    return null;
  }
}

function sensorParts(reading: Telemetry): string[] {
  const parts: string[] = [];
  if (reading.cpuMaxC !== null) parts.push(`CPU ${reading.cpuMaxC}°C`);
  if (reading.gpuMaxC !== null) parts.push(`GPU ${reading.gpuMaxC}°C`);
  if (reading.dimmMaxC !== null) parts.push(`DIMM ${reading.dimmMaxC}°C`);
  if (reading.driveMaxC !== null) parts.push(`NVMe ${reading.driveMaxC}°C`);
  return parts;
}

const REMEDY =
  'Inspect airflow, intake/exhaust dust, fans, heatsinks and thermal paste on the worker (docs/quiet-operation.md). For ECC memory errors, schedule a maintenance window to inspect DIMM seating and plan replacement before uncorrectable errors occur.';

function evaluateHardware(reading: Telemetry): Check {
  const failing: string[] = [];
  const warning: string[] = [];

  if ((reading.edacUncorrectable ?? 0) > 0)
    failing.push(
      `HARDWARE_MEMORY_ERRORS (${reading.edacUncorrectable} uncorrectable ECC)`
    );

  const sensors: [string, number | null, number, number][] = [
    ['CPU', reading.cpuMaxC, thermal.cpuWarnC, thermal.cpuFailC],
    ['GPU', reading.gpuMaxC, thermal.gpuWarnC, thermal.gpuFailC],
    ['DIMM', reading.dimmMaxC, thermal.dimmWarnC, thermal.dimmFailC],
    ['NVMe', reading.driveMaxC, thermal.driveWarnC, thermal.driveFailC],
  ];
  const over = sensors
    .filter(([, value, , fail]) => value !== null && value >= fail)
    .map(([label, value, , fail]) => `${label} ${value}°C >= ${fail}°C`);
  if (over.length > 0)
    failing.push(`HARDWARE_OVERHEATING (${over.join(', ')})`);

  const hot = sensors
    .filter(
      ([, value, warn, fail]) => value !== null && value >= warn && value < fail
    )
    .map(([label, value, warn]) => `${label} ${value}°C >= ${warn}°C`);
  if (hot.length > 0) warning.push(`HARDWARE_RUNNING_HOT (${hot.join(', ')})`);

  if ((reading.cpuThrottleCount ?? 0) > 0)
    warning.push(
      `HARDWARE_THERMAL_THROTTLED (${reading.cpuThrottleCount} events)`
    );

  if ((reading.edacCorrectable ?? 0) > 0)
    warning.push(
      `HARDWARE_MEMORY_ECC_CORRECTED (${reading.edacCorrectable} correctable)`
    );

  addTrendWarnings(reading, warning);
  return verdict(reading, failing, warning);
}

/** What the longevity service sees over days and weeks. */
function addTrendWarnings(reading: Telemetry, warning: string[]) {
  if (reading.guardStale) warning.push('HARDWARE_GUARD_STALE');
  if (reading.coolingRiseC != null && reading.coolingRiseC >= cooling.warmerC)
    warning.push(
      `HARDWARE_COOLING_WORSE (CPU ${reading.coolingRiseC}°C warmer than in its best week, at the same power)`
    );
  if (reading.overBudget) warning.push('DRIVE_WRITE_BUDGET_EXCEEDED');
  if (reading.unsafeDelta)
    warning.push(
      `DRIVE_UNSAFE_SHUTDOWNS (+${reading.unsafeDelta} across drives)`
    );
  if (reading.wearDays != null && reading.wearDays < 3653)
    warning.push(
      `DRIVE_ENDURANCE_TREND (about ${reading.wearDays} days left at recent wear rate)`
    );
}

/** What is wrong with a GPU or a link of PCI Express is a warning: the worker
 * does its work all the same, and still takes new deployments. */
function verdict(
  reading: Telemetry,
  failing: string[],
  warning: string[]
): Check {
  const devices = [...gpuFindings(reading), ...pcieFindings(reading)];
  const others = [...failing, ...warning];
  const writes =
    reading.dailyGB == null
      ? ''
      : ` NVMe writes average ${reading.dailyGB.toFixed(1)} GB/day.`;
  const findings = [...others, ...devices.map(({ summary }) => summary)];
  if (findings.length === 0) {
    const parts = sensorParts(reading);
    return {
      id,
      status: 'pass',
      summary:
        parts.length > 0
          ? `Temperatures and memory counters are within longevity limits (${parts.join(', ')}).${writes}`
          : 'No hardware thermal sensors reported overheating, throttling or memory errors.',
    };
  }
  const remedies = [
    ...(reading.guardStale
      ? ['Check homelab-longevity.timer and its service journal.']
      : []),
    ...(reading.unsafeDelta
      ? ['Check power, UPS logs and shutdown history.']
      : []),
    ...(reading.overBudget || reading.wearDays != null
      ? [
          'Inspect per-drive trends in /run/homelab-longevity/status.json and move disposable writes off the affected disk.',
        ]
      : []),
    ...(others.length > 0 ? [REMEDY] : []),
    ...devices.map(({ remedy }) => remedy),
  ];
  return {
    id,
    status: failing.length > 0 ? 'fail' : 'warn',
    summary: `${findings.join('; ')}.${writes}`,
    remedy: { action: remedies.join(' ') },
  };
}

/** Read CPU, GPU, DIMM and NVMe temperatures, CPU thermal throttle counts,
 * EDAC memory error counters, PCI Express errors and what the NVIDIA GPUs
 * report of themselves from a physical worker. */
export async function hardwareHealthCheck(
  run: Runner,
  machine: MachineClass
): Promise<Check> {
  if (machine !== 'physical')
    return notApplicable(
      id,
      'only a physical machine exposes hardware thermal and memory-error sensors'
    );
  const result = await run([
    '/usr/bin/python3',
    '-I',
    '-B',
    '/usr/local/lib/homelab-hardware-health.py',
  ]);
  const reading = result.ok ? parseReading(result.stdout) : null;
  if (!reading)
    return {
      id,
      status: 'warn',
      summary: 'HARDWARE_HEALTH_UNMEASURED',
      remedy: {
        action:
          'Run homelab converge to install the hardware telemetry reader and rerun homelab check --workers.',
      },
    };
  return evaluateHardware(reading);
}
