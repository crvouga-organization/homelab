#!/usr/bin/python3
"""Read-only CPU, GPU, DIMM, NVMe thermal, memory error, PCI Express and throttle telemetry."""
import json
from pathlib import Path
import re
import subprocess
import sys
import time

NVIDIA_ADAPTER = '/usr/local/lib/homelab-longevity-gpu.py'
CPU_CHIPS = {'k10temp', 'zenpower', 'coretemp', 'cpu_thermal', 'soc_thermal'}
GPU_CHIPS = {'amdgpu', 'nouveau'}
DIMM_CHIPS = {'spd5118', 'jc42'}
APPLE_SMC_CHIPS = {'macsmc_hwmon', 'macsmc-hwmon'}
PCI_ADDRESS = re.compile(r'[0-9a-f]+:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]')


def _read_text(path):
    try:
        return path.read_text().strip()
    except OSError:
        return None


def _read_int(path):
    raw = _read_text(path)
    if raw is None:
        return None
    try:
        return int(raw)
    except ValueError:
        return None


def _valid_temp_c(path):
    millic = _read_int(path)
    if millic is not None and 0 < millic < 150_000:
        return millic / 1000.0
    return None


def _max_c(values):
    return round(max(values), 1) if values else None


def _nvidia():
    """What the NVIDIA GPUs report of themselves. Only the adapter asks their
    driver: it comes back even from one that hangs."""
    try:
        answer = subprocess.run(
            [sys.executable, '-I', '-B', NVIDIA_ADAPTER, '--health'],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=13,
            check=True,
        )
        return json.loads(answer.stdout)
    except (OSError, ValueError, subprocess.SubprocessError):
        return {}


def _sum_nonneg(paths):
    total = 0
    seen = False
    for path in paths:
        value = _read_int(path)
        if value is not None and value >= 0:
            total += value
            seen = True
    return total if seen else None


def _read_apple_smc(chip, cpu_temps, gpu_temps, dimm_temps, drive_temps):
    for sensor in sorted(chip.glob('temp*_input')):
        stem = sensor.name[:-len('_input')]
        label = (_read_text(chip / f'{stem}_label') or '').lower()
        temp = _valid_temp_c(sensor)
        if temp is None or not label:
            continue
        if 'nand' in label or 'ssd' in label:
            drive_temps.append(temp)
        elif 'gpu' in label:
            gpu_temps.append(temp)
        elif any(tok in label for tok in ('dram', 'ddr', 'dimm', 'memory')):
            dimm_temps.append(temp)
        elif any(tok in label for tok in ('cpu', 'p-core', 'e-core', 'pcpu', 'ecpu', 'soc', 'die')):
            cpu_temps.append(temp)


def _cpu_throttle_count():
    buckets = {}
    for cpu_dir in sorted(Path('/sys/devices/system/cpu').glob('cpu*')):
        if not cpu_dir.name[3:].isdigit():
            continue
        throttle_dir = cpu_dir / 'thermal_throttle'
        if not throttle_dir.is_dir():
            continue
        pkg_id = _read_text(cpu_dir / 'topology' / 'physical_package_id')
        core_id = _read_text(cpu_dir / 'topology' / 'core_id')
        for path in sorted(throttle_dir.glob('*_throttle_count')):
            value = _read_int(path)
            if value is None or value < 0:
                continue
            name = path.name
            if name.startswith('package_') and pkg_id is not None:
                key = ('package', pkg_id, name)
            elif name.startswith('core_') and pkg_id is not None and core_id is not None:
                key = ('core', pkg_id, core_id, name)
            else:
                key = ('cpu', cpu_dir.name, name)
            buckets[key] = max(buckets.get(key, 0), value)
    return sum(buckets.values()) if buckets else None


def _called(device):
    """The model of a drive, and the driver of any other PCI device."""
    for model in device.glob('nvme/nvme*/model'):
        return _read_text(model)
    driver = device / 'driver'
    return driver.resolve().name if driver.exists() else 'device'


def _pcie_errors():
    """The links of PCI Express that made errors since the start, each named
    after the device at its end: transfers repeated a day, and those lost."""
    uptime = _read_text(Path('/proc/uptime'))
    days = max(1, float(uptime.split()[0]) / 86400) if uptime else 1
    links = {}
    for device in sorted(Path('/sys/bus/pci/devices').glob('*')):
        repeated, *lost = [int((_read_text(device / f'aer_dev_{kind}') or '0').split()[-1])
                           for kind in ('correctable', 'nonfatal', 'fatal')]
        if repeated or any(lost):
            # A port counts what came in from the device behind it.
            behind = [child for child in sorted(device.glob('*')) if PCI_ADDRESS.fullmatch(child.name)]
            end = behind[0] if behind else device
            counted = links.setdefault(f'{_called(end)} at {end.name}', [0, 0])
            counted[0] += repeated
            counted[1] += sum(lost)
    return [dict(device=device, repeatedPerDay=round(repeated / days), lost=lost)
            for device, (repeated, lost) in links.items()]


def _pcie_unseen():
    """Whether the kernel was told to leave the errors of PCI Express alone."""
    options = _read_text(Path('/proc/cmdline')) or ''
    return re.search(r'(^|\s)(pcie_aspm=off|pci=(\S+,)?noaer)(,|\s|$)', options) is not None


def collect():
    cpu_temps = []
    gpu = _nvidia()
    gpu_temps = [temp for temp in gpu.get('temperaturesC', []) if 0 < temp < 150]
    dimm_temps = []
    drive_temps = []

    for chip in sorted(Path('/sys/class/hwmon').glob('hwmon*')):
        name = _read_text(chip / 'name')
        if name in CPU_CHIPS:
            for sensor in sorted(chip.glob('temp*_input')):
                temp = _valid_temp_c(sensor)
                if temp is not None:
                    cpu_temps.append(temp)
        elif name in GPU_CHIPS:
            for sensor in sorted(chip.glob('temp*_input')):
                temp = _valid_temp_c(sensor)
                if temp is not None:
                    gpu_temps.append(temp)
        elif name in DIMM_CHIPS:
            for sensor in sorted(chip.glob('temp*_input')):
                temp = _valid_temp_c(sensor)
                if temp is not None:
                    dimm_temps.append(temp)
        elif name == 'nvme':
            temp = _valid_temp_c(chip / 'temp1_input')
            if temp is not None:
                drive_temps.append(temp)
        elif name in APPLE_SMC_CHIPS:
            _read_apple_smc(chip, cpu_temps, gpu_temps, dimm_temps, drive_temps)

    mc_dirs = sorted(Path('/sys/devices/system/edac/mc').glob('mc*'))
    edac_ce = _sum_nonneg(mc / 'ce_count' for mc in mc_dirs) if mc_dirs else None
    edac_ue = _sum_nonneg(mc / 'ue_count' for mc in mc_dirs) if mc_dirs else None

    throttle_count = _cpu_throttle_count()

    return {
        'cpuMaxC': _max_c(cpu_temps),
        'gpuMaxC': _max_c(gpu_temps),
        'gpuFault': gpu.get('fault'),
        'gpuMemoryErrors': gpu.get('memoryErrors'),
        'gpuMemoryFailing': gpu.get('memoryFailing'),
        'gpuHotSeconds': gpu.get('hotSeconds'),
        'gpuPowerBrakeSeconds': gpu.get('powerBrakeSeconds'),
        'gpuNarrowLinks': gpu.get('narrowLinks'),
        'dimmMaxC': _max_c(dimm_temps),
        'driveMaxC': _max_c(drive_temps),
        'edacCorrectable': edac_ce,
        'edacUncorrectable': edac_ue,
        'cpuThrottleCount': throttle_count,
        'pcieErrors': _pcie_errors(),
        'pcieUnseen': _pcie_unseen(),
    }


def main():
    reading = collect()
    path = Path('/run/homelab-longevity/status.json')
    if Path('/usr/local/lib/homelab-longevity.py').exists():
        try:
            status = json.loads(path.read_text())
            reading['guardStale'] = not 0 <= time.time() - status['sampledAt'] <= 90
            reading['overBudget'] = status['overBudget']
            reading['coolingRiseC'] = status.get('coolingRiseC')
            disks = list(status['drives'].values())
            reading['unsafeDelta'] = sum(d.get('unsafeDelta', 0) for d in disks)
            reading['dailyGB'] = sum(d.get('gbPerDay', 0) for d in disks) if any(
                'gbPerDay' in d for d in disks) else None
            reading['wearDays'] = min((d['daysLeft'] for d in disks if 'daysLeft' in d), default=None)
        except (OSError, ValueError, KeyError, TypeError):
            reading['guardStale'] = True
    print(json.dumps(reading, separators=(',', ':')))


if __name__ == '__main__':
    main()
