import { z } from 'zod';
import policy from '../ansible/ubuntu/policy.json';

const { slowedWarnSeconds } = policy.longevity.gpu;

/** What the hardware telemetry reader says of the NVIDIA GPUs of a worker.
 * The reader of an earlier release says less, and null is not measured. */
export const GpuReading = z.object({
  gpuFault: z.enum(['missing', 'unresponsive', 'needs-reset']).nullish(),
  gpuMemoryErrors: z.number().int().nonnegative().nullish(),
  gpuMemoryFailing: z.boolean().nullish(),
  gpuHotSeconds: z.number().int().nonnegative().nullish(),
  gpuPowerBrakeSeconds: z.number().int().nonnegative().nullish(),
  gpuNarrowLinks: z
    .array(
      z.object({
        lanes: z.number().int().positive(),
        widest: z.number().int().positive(),
      })
    )
    .nullish(),
});

export interface HardwareFinding {
  summary: string;
  remedy: string;
}

const FAULTS = {
  missing:
    "HARDWARE_GPU_MISSING (NVIDIA's tools are installed, and no NVIDIA GPU is on the PCI bus)",
  unresponsive:
    'HARDWARE_GPU_UNRESPONSIVE (an NVIDIA GPU is on the PCI bus, and its driver does not answer)',
  'needs-reset':
    'HARDWARE_GPU_NEEDS_RESET (the driver says that only a reset or a reboot brings the GPU back)',
};

const FAULT_REMEDY =
  "The worker reboots itself once for this, as soon as it runs no agent turn. If that does not bring the GPU back, switch off the worker and the GPU's own power supply, check the power and data cables of the GPU, and switch both on again. After taking a GPU out for good, remove NVIDIA's packages from the worker.";

const slowed = (seconds: number | null | undefined): seconds is number =>
  (seconds ?? 0) >= slowedWarnSeconds;

const minutes = (seconds: number): string =>
  `${Math.round(seconds / 60)} min since the worker started`;

/** What is wrong with the GPUs of a worker, with what to do about each. */
export function gpuFindings(
  reading: z.infer<typeof GpuReading>
): HardwareFinding[] {
  const findings: HardwareFinding[] = [];
  if (reading.gpuFault)
    findings.push({
      summary: FAULTS[reading.gpuFault],
      remedy: FAULT_REMEDY,
    });
  if (reading.gpuMemoryErrors)
    findings.push({
      summary: `HARDWARE_GPU_MEMORY_ERRORS (${reading.gpuMemoryErrors} uncorrectable since the worker started)`,
      remedy:
        'Do not rely on what the GPU computed since then. It puts spare memory in place of the faulty part when it is reset; replace the card if the errors come again.',
    });
  if (reading.gpuMemoryFailing)
    findings.push({
      summary:
        'HARDWARE_GPU_MEMORY_FAILING (spare memory could not take the place of a faulty part)',
      remedy: 'Take the GPU out of use and replace the card.',
    });
  if (slowed(reading.gpuHotSeconds))
    findings.push({
      summary: `HARDWARE_GPU_THROTTLED (too hot for ${minutes(reading.gpuHotSeconds)})`,
      remedy:
        'The GPU or its memory passed its own limit and slowed itself. Check its fan, the dust in its heatsink and the airflow around it.',
    });
  if (slowed(reading.gpuPowerBrakeSeconds))
    findings.push({
      summary: `HARDWARE_GPU_POWER_BRAKE (slowed by its power supply for ${minutes(reading.gpuPowerBrakeSeconds)})`,
      remedy:
        "Check the GPU's power supply, its power cables and what else draws from that supply.",
    });
  if (reading.gpuNarrowLinks?.length)
    findings.push({
      summary: `HARDWARE_GPU_LINK_NARROW (${reading.gpuNarrowLinks
        .map(({ lanes, widest }) => `x${lanes}, and x${widest} before`)
        .join('; ')})`,
      remedy:
        "Switch off the worker and the GPU's own power supply, then reseat the card and its data cable (OCuLink, riser). If fewer lanes are meant, delete /var/lib/homelab-longevity-gpu/links.json on the worker: its next start remembers the new number.",
    });
  return findings;
}
