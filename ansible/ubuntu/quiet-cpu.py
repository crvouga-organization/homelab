#!/usr/bin/python3
"""Run tested workers at full CPU performance. Apple fans go to their maximum."""
import argparse
from pathlib import Path


def apple_fans():
    writes = []
    root = Path('/sys/class/hwmon')
    if not root.is_dir():
        return writes
    manuals = sorted(root.glob('hwmon*/fan*_manual'))
    if manuals:
        for manual in manuals:
            prefix = manual.name.removesuffix('_manual')
            output = manual.with_name(prefix + '_output')
            ceiling = manual.with_name(prefix + '_max')
            if not output.is_file() or not ceiling.is_file():
                raise ValueError('Apple fan control is incomplete')
            writes.append((manual, '1'))
            writes.append((output, fan_ceiling(ceiling)))
        return writes
    for target in sorted(root.glob('hwmon*/fan*_target')):
        ceiling = target.with_name(target.name.removesuffix('_target') + '_max')
        if not ceiling.is_file():
            raise ValueError('Apple fan control is incomplete')
        writes.append((target, fan_ceiling(ceiling)))
    if writes:
        # macsmc-hwmon rejects target writes until this switch is on.
        writes.insert(0, apple_fan_switch())
    return writes


def fan_target_paths():
    root = Path('/sys/class/hwmon')
    if not root.is_dir():
        return []
    return sorted(root.glob('hwmon*/fan*_target'))


def writable_sysfs(path):
    # Mode, not access(): a 0444 sysfs node has no store method, even for root.
    return bool(path.stat().st_mode & 0o222)


def prepare_apple_fans():
    """Enable manual fan control and recreate read-only target nodes."""
    root = Path('/sys/class/hwmon')
    if not root.is_dir() or any(root.glob('hwmon*/fan*_manual')):
        return
    targets = fan_target_paths()
    if not targets:
        return
    for target in targets:
        fan_ceiling(target.with_name(target.name.removesuffix('_target') + '_max'))
    switch, value = apple_fan_switch()
    if switch.read_text().strip() != value:
        if not writable_sysfs(switch):
            raise ValueError('Apple fan control switch is not writable')
        switch.write_text(value)
        if switch.read_text().strip().lower() not in {'1', 'y', 'on'}:
            raise ValueError('Apple fan control switch did not enable')
    if all(writable_sysfs(target) for target in targets):
        return
    # The mode is fixed when the hwmon device is registered.
    rebind_hwmon(targets)
    targets = fan_target_paths()
    if not targets or not all(writable_sysfs(target) for target in targets):
        raise ValueError('Apple fan target is not writable')
    for target in targets:
        fan_ceiling(target.with_name(target.name.removesuffix('_target') + '_max'))


def rebind_hwmon(targets):
    devices = set()
    for target in targets:
        link = target.parent / 'device'
        if not link.exists():
            raise ValueError('Apple fan device is missing')
        devices.add(link.resolve())
    if len(devices) != 1:
        raise ValueError('Apple fan devices are ambiguous')
    device = next(iter(devices))
    driver_link = device / 'driver'
    if not driver_link.exists():
        raise ValueError('Apple fan driver is missing')
    driver = driver_link.resolve()
    if driver.name not in {'macsmc-hwmon', 'macsmc_hwmon'}:
        raise ValueError('Apple fan driver is unexpected')
    bound = driver / device.name
    if not bound.is_symlink() or bound.resolve() != device:
        raise ValueError('Apple fan device is not bound')
    unbind = driver / 'unbind'
    bind = driver / 'bind'
    if not unbind.is_file() or not bind.is_file():
        raise ValueError('Apple fan driver cannot be rebound')
    unbind.write_text(device.name + '\n')
    try:
        bind.write_text(device.name + '\n')
    except OSError as exc:
        raise ValueError('Apple fan driver did not bind again') from exc


def apple_fan_switch():
    names = ('macsmc_hwmon', 'macsmc-hwmon')
    found = [Path(f'/sys/module/{name}/parameters/fan_control') for name in names]
    found = [path for path in found if path.is_file()]
    if not found:
        raise ValueError('Apple fan control switch is missing')
    if len(found) != 1:
        raise ValueError('Apple fan control switch is ambiguous')
    current = found[0].read_text().strip()
    if current.lower() not in {'0', '1', 'y', 'n', 'on', 'off'}:
        raise ValueError('Apple fan control switch is implausible')
    enabled = current.lower() in {'1', 'y', 'on'}
    return (found[0], current if enabled else '1')


def fan_ceiling(path):
    speed = path.read_text().strip()
    if not speed.isdigit() or not 1500 <= int(speed) <= 12000:
        raise ValueError('Apple fan ceiling is implausible')
    return speed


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
            if 'performance' not in (p / 'energy_performance_available_preferences').read_text().split():
                raise ValueError('Required EPP unavailable')
            if 'performance' not in (p / 'scaling_available_governors').read_text().split():
                raise ValueError('Required governor unavailable')
            writes.extend([
                (p / 'scaling_governor', 'performance'),
                (p / 'energy_performance_preference', 'performance'),
                (p / 'scaling_min_freq', (p / 'cpuinfo_min_freq').read_text().strip()),
                (p / 'boost', '1'),
            ])
    else:
        if product != 'Mac14,13':
            raise ValueError('Untested Apple hardware')
        for p in policies:
            if (p / 'scaling_driver').read_text().strip() != 'apple-cpufreq':
                raise ValueError('Unexpected Apple driver')
            if 'performance' not in (p / 'scaling_available_governors').read_text().split():
                raise ValueError('Required governor unavailable')
            writes.append((p / 'scaling_governor', 'performance'))
            boost = p / 'boost'
            boost_freqs = p / 'scaling_boost_frequencies'
            if boost.is_file() and boost_freqs.is_file() and boost_freqs.read_text().strip():
                writes.append((boost, '1'))
        writes.extend(apple_fans())
    # Read every target before writing anything: a missing ABI fails preflight.
    return [(path, value, path.read_text().strip()) for path, value in writes]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('profile', choices=['amd', 'apple'])
    parser.add_argument('--inspect', action='store_true')
    args = parser.parse_args()
    writes = desired(args.profile)
    drift = any(value != current for _, value, current in writes)
    if args.inspect:
        print('drift' if drift else 'converged')
        return
    for path, value, current in writes:
        if fan_actuator(path):
            continue
        if value != current:
            path.write_text(value)
    if args.profile == 'apple':
        prepare_apple_fans()
        for path, value, current in desired(args.profile):
            if fan_actuator(path) and value != current:
                path.write_text(value)
    print('drift' if drift else 'converged')


def fan_actuator(path):
    return path.name == 'fan_control' or path.name.startswith('fan')


if __name__ == '__main__':
    main()
