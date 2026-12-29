import { z } from 'zod';
import policy from '../ansible/ubuntu/policy.json';
import type { HardwareFinding } from './gpu-health';

const { repeatedWarnPerDay } = policy.longevity.pcie;

/** What the kernel of a worker counted on the links of PCI Express, to its
 * drives, network cards and GPUs. */
export const PcieReading = z.object({
  pcieErrors: z
    .array(
      z.object({
        device: z.string().regex(/^[\w .:()+/-]{1,100}$/),
        repeatedPerDay: z.number().int().nonnegative(),
        lost: z.number().int().nonnegative(),
      })
    )
    .nullish(),
  pcieUnseen: z.boolean().nullish(),
});

/** The links that are bad enough to look at, with what to do about them. */
export function pcieFindings(
  reading: z.infer<typeof PcieReading>
): HardwareFinding[] {
  const findings: HardwareFinding[] = [];
  const bad = (reading.pcieErrors ?? []).filter(
    ({ repeatedPerDay, lost }) =>
      lost > 0 || repeatedPerDay >= repeatedWarnPerDay
  );
  if (bad.length > 0)
    findings.push({
      summary: `HARDWARE_PCIE_ERRORS (${bad
        .map(
          ({ device, repeatedPerDay, lost }) =>
            `${device} repeated ${repeatedPerDay} transfers a day${lost > 0 ? ` and lost ${lost}` : ''}`
        )
        .join('; ')})`,
      remedy:
        'Repeated transfers do no harm by themselves; many of them announce a bad contact, cable or drive. Switch off the worker, and the power supply of an external GPU, and reseat the device and its data cable. A drive model that makes errors whenever it saves power belongs in ansible/ubuntu/drives.rules.',
    });
  if (reading.pcieUnseen)
    findings.push({
      summary:
        'HARDWARE_PCIE_UNSEEN (the kernel was started with pcie_aspm=off or pci=noaer, and gets no reports of PCI Express errors)',
      remedy:
        'Remove the option from /etc/default/grub or its file in /etc/default/grub.d and run sudo update-grub. It takes effect at the next start.',
    });
  return findings;
}
