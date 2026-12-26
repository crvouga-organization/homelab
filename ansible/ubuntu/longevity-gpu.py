#!/usr/bin/python3
"""Cap controllable NVIDIA and discrete AMD GPU power for hardware longevity.

Reads percentages from the fleet longevity policy JSON. Leaves fan curves,
clocks and GPUs without exposed power-limit defaults untouched.
"""
import argparse
import json
from pathlib import Path
import shutil
import subprocess

DEFAULT_POLICY = '/usr/local/lib/homelab-longevity-policy.json'
DEFAULT_NVIDIA_PERCENT = 75
DEFAULT_AMD_PERCENT = 75
MICRO_WATTS_TOLERANCE = 1_000_000


def load_gpu_policy(policy_path=DEFAULT_POLICY):
    defaults = {
        'nvidiaPowerLimitPercent': DEFAULT_NVIDIA_PERCENT,
        'amdPowerCapPercent': DEFAULT_AMD_PERCENT,
    }
    path = Path(policy_path)
    if not path.is_file():
        return defaults
    loaded = json.loads(path.read_text()).get('gpu', {})
    if isinstance(loaded, dict):
        defaults.update(loaded)
    return defaults


def _parse_positive_float(raw):
    try:
        value = float(raw.strip())
    except ValueError:
        return None
    return value if value > 0 else None


def _parse_int(raw):
    try:
        return int(raw.strip())
    except ValueError:
        return None


def _writable(path):
    return path.is_file() and bool(path.stat().st_mode & 0o222)


def _nvidia_binary():
    found = shutil.which('nvidia-smi')
    if found:
        return found
    fallback = Path('/usr/bin/nvidia-smi')
    return str(fallback) if fallback.is_file() else None


def inspect_nvidia(percent, rollback=False):
    binary = _nvidia_binary()
    if not binary:
        return []
    try:
        result = subprocess.run(
            [
                binary,
                '--query-gpu=index,persistence_mode,power.limit,power.default_limit,power.min_limit,power.max_limit',
                '--format=csv,noheader,nounits',
            ],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    if result.returncode != 0:
        return []
    items = []
    for line in result.stdout.splitlines():
        parts = [part.strip() for part in line.split(',')]
        if len(parts) < 6 or not parts[0].isdigit():
            continue
        current = _parse_positive_float(parts[2])
        default = _parse_positive_float(parts[3])
        minimum = _parse_positive_float(parts[4])
        if current is None or default is None or minimum is None:
            continue
        persistence = parts[1]
        target = round(default, 1) if rollback else round(max(minimum, min(default, default * percent / 100.0)), 1)
        need_pm = not rollback and persistence != 'Enabled'
        need_pl = abs(current - target) > 1.0
        items.append({
            'kind': 'nvidia',
            'binary': binary,
            'index': parts[0],
            'target': target,
            'need_pm': need_pm,
            'need_pl': need_pl,
            'drift': need_pm or need_pl,
        })
    return items


def inspect_amd(percent, rollback=False):
    items = []
    seen = set()
    for hwmon in sorted(Path('/sys/class/drm').glob('card*/device/hwmon/hwmon*')):
        resolved = hwmon.resolve()
        if resolved in seen:
            continue
        seen.add(resolved)
        name_path = hwmon / 'name'
        cap_path = hwmon / 'power1_cap'
        default_path = hwmon / 'power1_cap_default'
        min_path = hwmon / 'power1_cap_min'
        if not (name_path.is_file() and _writable(cap_path) and default_path.is_file() and min_path.is_file()):
            continue
        if name_path.read_text().strip() != 'amdgpu':
            continue
        current = _parse_int(cap_path.read_text())
        default = _parse_int(default_path.read_text())
        minimum = _parse_int(min_path.read_text())
        if current is None or default is None or minimum is None or default <= 0 or minimum <= 0:
            continue
        target = default if rollback else max(minimum, min(default, int(default * percent // 100)))
        items.append({
            'kind': 'amd',
            'path': cap_path,
            'target': target,
            'drift': abs(current - target) > MICRO_WATTS_TOLERANCE,
        })
    return items


def apply_items(items, rollback=False):
    for item in items:
        if item['kind'] == 'nvidia':
            if not rollback and item['need_pm']:
                subprocess.run(
                    [item['binary'], '-i', item['index'], '-pm', '1'],
                    capture_output=True,
                    text=True,
                    timeout=5,
                    check=True,
                )
            if item['need_pl']:
                subprocess.run(
                    [item['binary'], '-i', item['index'], '-pl', f"{item['target']:.1f}"],
                    capture_output=True,
                    text=True,
                    timeout=5,
                    check=True,
                )
        elif item['drift']:
            item['path'].write_text(str(item['target']))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--inspect', action='store_true')
    mode.add_argument('--rollback', action='store_true')
    parser.add_argument('--policy', default=DEFAULT_POLICY)
    args = parser.parse_args()
    cfg = load_gpu_policy(args.policy)
    nvidia_pct = int(cfg['nvidiaPowerLimitPercent'])
    amd_pct = int(cfg['amdPowerCapPercent'])
    if not (1 <= nvidia_pct <= 100 and 1 <= amd_pct <= 100):
        raise ValueError('GPU power limit percentage outside valid range')
    items = inspect_nvidia(nvidia_pct, rollback=args.rollback) + inspect_amd(amd_pct, rollback=args.rollback)
    if not items:
        print('not-applicable')
        return
    drift = any(item['drift'] for item in items)
    if not args.inspect:
        apply_items(items, rollback=args.rollback)
    print('drift' if drift else 'converged')


if __name__ == '__main__':
    main()
