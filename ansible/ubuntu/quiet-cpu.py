#!/usr/bin/python3
"""Run tested workers cool for a long hardware life; never control fans or power limits.

The MS-A2 keeps the scheduler-driven powersave governor and boost, with an
energy preference and a frequency ceiling measured to hold sustained agent load
well below the CPU's thermal limit (docs/quiet-operation.md). The Mac Studio
uses schedutil; its boost and fans stay with the kernel and the SMC firmware.
"""
import argparse
from pathlib import Path

# Measured on the MS-A2 (docs/quiet-operation.md, "Measurements and limits").
AMD_GOVERNOR = 'powersave'
AMD_EPP = 'balance_power'
AMD_MAX_KHZ = 3600000


def desired(profile):
    root = Path('/sys/devices/system/cpu/cpufreq')
    policies = sorted(root.glob('policy*'))
    if not policies:
        raise ValueError('No CPU frequency policies exposed')
    product = Path('/sys/class/dmi/id/product_name').read_text().strip()
    writes = []
    if profile == 'amd':
        if product != 'MS-A2' or '9955HX' not in Path('/proc/cpuinfo').read_text():
            raise ValueError('Untested AMD hardware')
        for p in policies:
            if (p / 'scaling_driver').read_text().strip() != 'amd-pstate-epp':
                raise ValueError('Unexpected AMD driver')
            if AMD_EPP not in (p / 'energy_performance_available_preferences').read_text().split():
                raise ValueError('Required EPP unavailable')
            if AMD_GOVERNOR not in (p / 'scaling_available_governors').read_text().split():
                raise ValueError('Required governor unavailable')
            lowest = int((p / 'cpuinfo_min_freq').read_text().strip())
            highest = int((p / 'cpuinfo_max_freq').read_text().strip())
            if not lowest < AMD_MAX_KHZ <= highest:
                raise ValueError('Frequency ceiling outside the hardware range')
            writes.extend([
                (p / 'scaling_governor', AMD_GOVERNOR),
                (p / 'energy_performance_preference', AMD_EPP),
                (p / 'scaling_min_freq', str(lowest)),
                (p / 'boost', '1'),
                (p / 'scaling_max_freq', str(AMD_MAX_KHZ)),
            ])
    else:
        if product != 'Mac14,13':
            raise ValueError('Untested Apple hardware')
        for p in policies:
            if (p / 'scaling_driver').read_text().strip() != 'apple-cpufreq':
                raise ValueError('Unexpected Apple driver')
            if 'schedutil' not in (p / 'scaling_available_governors').read_text().split():
                raise ValueError('Required governor unavailable')
            writes.append((p / 'scaling_governor', 'schedutil'))
    # Read every target before writing anything: a missing ABI fails preflight.
    return [(path, value, path.read_text().strip()) for path, value in writes]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('profile', choices=['amd', 'apple'])
    parser.add_argument('--inspect', action='store_true')
    args = parser.parse_args()
    writes = desired(args.profile)
    drift = any(value != current for _, value, current in writes)
    if not args.inspect:
        for path, value, current in writes:
            if value != current:
                path.write_text(value)
    print('drift' if drift else 'converged')


if __name__ == '__main__':
    main()
