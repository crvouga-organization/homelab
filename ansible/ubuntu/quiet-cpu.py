#!/usr/bin/python3
"""Run workers cool for a long hardware life; never control fans or power limits.

Supported physical CPU drivers are pinned to low-power preferences and frequency
or performance ceilings loaded from the fleet longevity policy JSON. Fans stay
with the firmware or SMC on every machine.
"""
import argparse
import json
from pathlib import Path

DEFAULT_POLICY = '/usr/local/lib/homelab-longevity-policy.json'

# Defaults matching ansible/ubuntu/policy.json ("longevity.cpu").
AMD_GOVERNOR = 'powersave'
AMD_EPP = 'power'
AMD_MAX_KHZ = 2600000
AMD_GENERIC_MAX_PERCENT = 70
INTEL_MAX_PERF_PERCENT = 75
APPLE_BOOST = 0


def load_cpu_policy(policy_path=DEFAULT_POLICY):
    defaults = {
        'msA2': {
            'governor': AMD_GOVERNOR,
            'epp': AMD_EPP,
            'maxFreqKHz': AMD_MAX_KHZ,
        },
        'amdEpp': {
            'governor': AMD_GOVERNOR,
            'epp': AMD_EPP,
            'maxFreqPercent': AMD_GENERIC_MAX_PERCENT,
        },
        'intelPstate': {
            'governor': AMD_GOVERNOR,
            'epp': AMD_EPP,
            'maxPerfPercent': INTEL_MAX_PERF_PERCENT,
        },
        'apple': {
            'governor': 'schedutil',
            'boost': APPLE_BOOST,
        },
    }
    path = Path(policy_path)
    if not path.is_file():
        return defaults
    loaded = json.loads(path.read_text()).get('cpu', {})
    if not isinstance(loaded, dict):
        return defaults
    for key, values in defaults.items():
        override = loaded.get(key)
        if isinstance(override, dict):
            defaults[key] = {**values, **override}
    return defaults


def writable(path):
    return path.is_file() and bool(path.stat().st_mode & 0o222)


def select_epp(available, preferred):
    if preferred in available:
        return preferred
    if 'balance_power' in available:
        return 'balance_power'
    raise ValueError('Required EPP unavailable')


def desired(profile, policy_path=DEFAULT_POLICY):
    cfg = load_cpu_policy(policy_path)
    root = Path('/sys/devices/system/cpu/cpufreq')
    policies = sorted(root.glob('policy*'))
    if not policies:
        raise ValueError('No CPU frequency policies exposed')
    writes = []
    if profile == 'amd':
        product = Path('/sys/class/dmi/id/product_name').read_text().strip()
        if product != 'MS-A2' or '9955HX' not in Path('/proc/cpuinfo').read_text():
            raise ValueError('Untested AMD hardware')
        ms_a2 = cfg['msA2']
        governor = str(ms_a2['governor'])
        epp = str(ms_a2['epp'])
        max_khz = int(ms_a2['maxFreqKHz'])
        for p in policies:
            if (p / 'scaling_driver').read_text().strip() != 'amd-pstate-epp':
                raise ValueError('Unexpected AMD driver')
            if epp not in (p / 'energy_performance_available_preferences').read_text().split():
                raise ValueError('Required EPP unavailable')
            if governor not in (p / 'scaling_available_governors').read_text().split():
                raise ValueError('Required governor unavailable')
            lowest = int((p / 'cpuinfo_min_freq').read_text().strip())
            highest = int((p / 'cpuinfo_max_freq').read_text().strip())
            if not lowest < max_khz <= highest:
                raise ValueError('Frequency ceiling outside the hardware range')
            writes.extend([
                (p / 'scaling_governor', governor),
                (p / 'energy_performance_preference', epp),
                (p / 'scaling_min_freq', str(lowest)),
                (p / 'boost', '1'),
                (p / 'scaling_max_freq', str(max_khz)),
            ])
    elif profile == 'amd-generic':
        amd_cfg = cfg['amdEpp']
        governor = str(amd_cfg['governor'])
        preferred_epp = str(amd_cfg['epp'])
        max_percent = int(amd_cfg['maxFreqPercent'])
        if not 1 <= max_percent <= 100:
            raise ValueError('Frequency percentage outside valid range')
        for p in policies:
            if (p / 'scaling_driver').read_text().strip() != 'amd-pstate-epp':
                raise ValueError('Unexpected AMD driver')
            if governor not in (p / 'scaling_available_governors').read_text().split():
                raise ValueError('Required governor unavailable')
            available_epp = (p / 'energy_performance_available_preferences').read_text().split()
            epp = select_epp(available_epp, preferred_epp)
            lowest = int((p / 'cpuinfo_min_freq').read_text().strip())
            highest = int((p / 'cpuinfo_max_freq').read_text().strip())
            if highest <= lowest:
                raise ValueError('Frequency ceiling outside the hardware range')
            nonlinear_path = p / 'amd_pstate_lowest_nonlinear_freq'
            nonlinear = int(nonlinear_path.read_text().strip()) if nonlinear_path.is_file() else lowest
            floor_khz = max(lowest + 1, nonlinear) if nonlinear < highest else lowest
            target = min(highest, max(floor_khz, int(highest * max_percent // 100)))
            writes.extend([
                (p / 'scaling_governor', governor),
                (p / 'energy_performance_preference', epp),
                (p / 'scaling_min_freq', str(lowest)),
                (p / 'scaling_max_freq', str(target)),
            ])
            boost = p / 'boost'
            if writable(boost):
                writes.append((boost, '1'))
    elif profile == 'intel':
        intel_cfg = cfg['intelPstate']
        governor = str(intel_cfg['governor'])
        preferred_epp = str(intel_cfg['epp'])
        max_perf_pct = int(intel_cfg['maxPerfPercent'])
        intel_root = Path('/sys/devices/system/cpu/intel_pstate')
        if (intel_root / 'status').read_text().strip() != 'active':
            raise ValueError('Intel pstate is not active')
        min_perf_path = intel_root / 'min_perf_pct'
        min_perf_pct = int(min_perf_path.read_text().strip()) if min_perf_path.is_file() else 0
        target_perf_pct = max(min_perf_pct, min(100, max_perf_pct))
        for p in policies:
            if (p / 'scaling_driver').read_text().strip() != 'intel_pstate':
                raise ValueError('Unexpected Intel driver')
            if governor not in (p / 'scaling_available_governors').read_text().split():
                raise ValueError('Required governor unavailable')
            lowest = int((p / 'cpuinfo_min_freq').read_text().strip())
            avail_epp_path = p / 'energy_performance_available_preferences'
            epp_path = p / 'energy_performance_preference'
            writes.extend([
                (p / 'scaling_governor', governor),
                (p / 'scaling_min_freq', str(lowest)),
            ])
            if avail_epp_path.is_file() and writable(epp_path):
                epp = select_epp(avail_epp_path.read_text().split(), preferred_epp)
                writes.append((epp_path, epp))
        writes.append((intel_root / 'max_perf_pct', str(target_perf_pct)))
    else:
        apple_cfg = cfg['apple']
        governor = str(apple_cfg['governor'])
        apple_boost = str(int(apple_cfg['boost']))
        for p in policies:
            if (p / 'scaling_driver').read_text().strip() != 'apple-cpufreq':
                raise ValueError('Unexpected Apple driver')
            if governor not in (p / 'scaling_available_governors').read_text().split():
                raise ValueError('Required governor unavailable')
            writes.append((p / 'scaling_governor', governor))
            boost = p / 'boost'
            boost_freqs = p / 'scaling_boost_frequencies'
            if writable(boost) and boost_freqs.is_file() and boost_freqs.read_text().strip():
                writes.append((boost, apple_boost))
    # Read every target before writing anything: a missing ABI fails preflight.
    return [(path, value, path.read_text().strip()) for path, value in writes]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('profile', choices=['amd', 'amd-generic', 'intel', 'apple'])
    parser.add_argument('--inspect', action='store_true')
    parser.add_argument('--policy', default=DEFAULT_POLICY)
    args = parser.parse_args()
    writes = desired(args.profile, args.policy)
    drift = any(value != current for _, value, current in writes)
    if not args.inspect:
        for path, value, current in writes:
            if value != current:
                path.write_text(value)
    print('drift' if drift else 'converged')


if __name__ == '__main__':
    main()
