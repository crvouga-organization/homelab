#!/usr/bin/python3
"""Cap controllable NVIDIA and discrete AMD GPU power for hardware longevity.

Reads percentages from the fleet longevity policy JSON. Leaves fan curves,
clocks and GPUs without exposed power-limit defaults untouched.

On a worker with NVIDIA's tools, a GPU that is gone from the PCI bus is
`missing`, one whose driver does not answer is `unresponsive`, and one whose
driver asks for a reset is `needs-reset`. A reboot often brings each of them
back: after a power cut, an external GPU can get its power later than the
worker does. So this leaves a request for the idle reboot
(ansible/ubuntu/idle-reboot.py), once: the next one takes a GPU that worked in
the meantime, and a day.

It also remembers the most PCIe lanes each GPU was connected with. The kernel
cannot tell how many to expect: an OCuLink cable has 4, while the card says 16
and its port 8.

Usage: longevity-gpu.py --inspect    says what it would do, and changes nothing
       longevity-gpu.py --health     what the GPUs report of themselves, as JSON
       longevity-gpu.py --rollback   restores the default limits
       longevity-gpu.py [--reboot-request PATH --reboots PATH]
"""
import argparse
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import time

DEFAULT_POLICY = '/usr/local/lib/homelab-longevity-policy.json'
LINKS = '/var/lib/homelab-longevity-gpu/links.json'
DEFAULT_NVIDIA_PERCENT = 75
DEFAULT_AMD_PERCENT = 75
MICRO_WATTS_TOLERANCE = 1_000_000
# A check has 15 seconds. Applying has the two minutes of its unit: the wait
# for the driver, one more answer and two changes.
ANSWER_SECONDS = 10
APPLY_SECONDS = 20
DRIVER_START_SECONDS = 45
REBOOT_EVERY_SECONDS = 24 * 3600
RECOVERY = 'gpu_recovery_action'
MEMORY_ERRORS = 'ecc.errors.uncorrected.volatile.total'
MEMORY_FAILING = 'remapped_rows.failure'
TOO_HOT = (
    'clocks_event_reasons_counters.sw_thermal_slowdown',
    'clocks_event_reasons_counters.hw_thermal_slowdown',
)
POWER_BRAKE = 'clocks_event_reasons_counters.hw_power_brake_slowdown'
# A link has one of these. A GPU that fell off the bus reads as 63 lanes.
LANES = {1, 2, 4, 8, 12, 16, 32}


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


def driver_hangs():
    """True while an nvidia-smi has not taken its SIGKILL: it is stuck in the
    driver. The next would be too, and each adds to the load until a reboot."""
    for status in Path('/proc').glob('[0-9]*/status'):
        try:
            fields = dict(line.split(':', 1) for line in status.read_text().splitlines())
            if fields['Name'].strip() == 'nvidia-smi' and int(fields['SigPnd'], 16) >> (signal.SIGKILL - 1) & 1:
                return True
        except (OSError, ValueError, KeyError):
            continue
    return False


def own_scope():
    """The start of a command line that runs the rest in a scope of its own.

    systemd waits minutes for a stuck process that is still in the service or
    login it was started from, and then calls that failed. The checks run as
    the development user, whose systemd makes the scope then.
    """
    user = os.getuid()
    if user and not Path(f'/run/user/{user}/systemd/private').exists():
        return []
    return [
        '/usr/bin/systemd-run',
        *(['--user'] if user else []),
        '--scope',
        '--quiet',
        '--collect',
        '--property=TimeoutStopSec=5s',
        '--',
    ]


def nvidia_smi(*arguments, seconds=ANSWER_SECONDS):
    """What nvidia-smi prints, or None when it fails or does not come back.

    One that is stuck in the driver outlives SIGKILL. subprocess.run() waits
    for it without end once its timeout is over, so nothing here waits again.
    """
    if driver_hangs():
        return None
    try:
        process = subprocess.Popen(
            [*own_scope(), _nvidia_binary(), *arguments],
            env={**os.environ, 'XDG_RUNTIME_DIR': f'/run/user/{os.getuid()}'},
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
        )
    except OSError:
        return None
    try:
        failed = process.wait(seconds)
    except subprocess.TimeoutExpired:
        process.kill()
        return None
    return None if failed else process.stdout.read()


def nvidia_on_bus():
    """The NVIDIA display controllers (PCI class 03) the kernel lists."""
    found = []
    for device in sorted(Path('/sys/bus/pci/devices').glob('*')):
        try:
            if (
                (device / 'vendor').read_text().strip() == '0x10de'
                and (device / 'class').read_text().startswith('0x03')
            ):
                found.append(device)
        except OSError:
            continue
    return found


def query_nvidia(fields, seconds):
    fields = ('index', *fields)
    answer = nvidia_smi('--query-gpu=' + ','.join(fields), '--format=csv,noheader,nounits', seconds=seconds)
    rows = [[part.strip() for part in line.split(',')] for line in (answer or '').splitlines()]
    return [dict(zip(fields, row)) for row in rows if len(row) == len(fields) and row[0].isdigit()]


def needs_reset(gpu):
    """True when its driver says that only a reset or a reboot brings a GPU
    back. The driver concludes that from every error it logs (Xid), so nothing
    here reads the log. Brackets stand around what is no value."""
    action = gpu.get(RECOVERY, 'None')
    return (
        not (action in ('None', 'N/A') or action.startswith('['))
        or not {'[GPU requires reset]', '[GPU is lost]'}.isdisjoint(gpu.values())
    )


def ask_nvidia(*fields, newer=(), seconds=ANSWER_SECONDS):
    """(fault, gpus): the fields of each GPU, or why there are none.

    A driver refuses the whole question when it does not know one of the
    fields. So the newer ones are left out of a second question then.
    """
    if not _nvidia_binary():
        return None, []
    end = time.monotonic() + seconds
    gpus = query_nvidia((*fields, *newer), seconds)
    left = end - time.monotonic()
    if not gpus and newer and left > 1:
        gpus = query_nvidia(fields, left)
    if gpus:
        return 'needs-reset' if any(map(needs_reset, gpus)) else None, gpus
    return 'unresponsive' if nvidia_on_bus() else 'missing', []


def inspect_nvidia(percent, rollback=False, seconds=ANSWER_SECONDS):
    limits = ('power.limit', 'power.default_limit', 'power.min_limit')
    fault, gpus = ask_nvidia('persistence_mode', *limits, newer=(RECOVERY,), seconds=seconds)
    items = []
    for gpu in gpus:
        current, default, minimum = (_parse_positive_float(gpu[limit]) for limit in limits)
        if current is None or default is None or minimum is None:
            continue
        target = round(default, 1) if rollback else round(max(minimum, min(default, default * percent / 100.0)), 1)
        need_pm = not rollback and gpu['persistence_mode'] != 'Enabled'
        need_pl = abs(current - target) > 1.0
        items.append({
            'kind': 'nvidia',
            'index': gpu['index'],
            'target': target,
            'need_pm': need_pm,
            'need_pl': need_pl,
            'drift': need_pm or need_pl,
        })
    return fault, items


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


def apply_items(items):
    """True when every GPU took its limit. One that refuses keeps its own, and
    the others still get theirs."""
    taken = True
    for item in items:
        if item['kind'] == 'nvidia':
            changes = [
                *([['-pm', '1']] if item['need_pm'] else []),
                *([['-pl', f"{item['target']:.1f}"]] if item['need_pl'] else []),
            ]
            for change in changes:
                if nvidia_smi('-i', item['index'], *change, seconds=APPLY_SECONDS) is None:
                    taken = False
        elif item['drift']:
            try:
                item['path'].write_text(str(item['target']))
            except OSError:
                taken = False
    return taken


def write_record(path, record):
    """Replaces a file whole, also when the power goes in between."""
    new = Path(f'{path}.new')
    with new.open('w') as handle:
        json.dump(record, handle)
        handle.flush()
        os.fsync(handle.fileno())
    new.replace(Path(path))


def link_widths():
    """The lanes each NVIDIA GPU is connected with now, by its place and model."""
    widths = {}
    for device in nvidia_on_bus():
        try:
            lanes = int((device / 'current_link_width').read_text())
            if lanes in LANES:
                widths[f"{device.name} {(device / 'device').read_text().strip()}"] = lanes
        except (OSError, ValueError):
            continue
    return widths


def widest_links():
    """The most lanes each was seen with. A GPU that is not in it is not judged."""
    try:
        return {gpu: int(lanes) for gpu, lanes in json.loads(Path(LINKS).read_text()).items()}
    except (OSError, ValueError, AttributeError, TypeError):
        return {}


def note_links():
    before = widest_links()
    widest = {**before, **{gpu: lanes for gpu, lanes in link_widths().items() if lanes > before.get(gpu, 0)}}
    if widest != before:
        try:
            write_record(LINKS, widest)
        except OSError:
            pass


def health():
    """What the NVIDIA GPUs report of themselves: the worst over all of them.

    None stands for what none of them has, such as memory errors with ECC
    switched off. The counters start with the driver, so with the worker.
    """
    fault, gpus = ask_nvidia('temperature.gpu', newer=(RECOVERY, MEMORY_ERRORS, MEMORY_FAILING, *TOO_HOT, POWER_BRAKE))

    def numbers(parse, *fields):
        values = (parse(gpu.get(field, '')) for gpu in gpus for field in fields)
        return [value for value in values if value is not None]

    def seconds(*fields):
        longest = max(numbers(_parse_int, *fields), default=None)
        return None if longest is None else longest // 1_000_000

    errors = numbers(_parse_int, MEMORY_ERRORS)
    widest = widest_links()
    return {
        'fault': fault,
        'temperaturesC': numbers(_parse_positive_float, 'temperature.gpu'),
        'memoryErrors': sum(errors) if errors else None,
        'memoryFailing': any(gpu.get(MEMORY_FAILING) == 'Yes' for gpu in gpus),
        'hotSeconds': seconds(*TOO_HOT),
        'powerBrakeSeconds': seconds(POWER_BRAKE),
        'narrowLinks': [
            {'lanes': lanes, 'widest': widest[gpu]}
            for gpu, lanes in link_widths().items() if lanes < widest.get(gpu, 0)
        ],
    }


def read_reboots(path):
    try:
        reboots = json.loads(Path(path).read_text())
        return {'askedAt': float(reboots['askedAt']), 'worked': reboots['worked'] is True}
    except (OSError, ValueError, KeyError, TypeError):
        return None


def ask_for_reboot(request, path, now):
    """True when the idle reboot is asked for. Never without a record
    of it: a GPU that is gone for good would reboot the worker again and again."""
    last = read_reboots(path)
    if last and (not last['worked'] or 0 <= now - last['askedAt'] < REBOOT_EVERY_SECONDS):
        return False
    try:
        write_record(path, {'askedAt': now, 'worked': False})
        Path(request).write_text('gpu\n')
    except OSError:
        return False
    return True


def note_working(request, path):
    last = read_reboots(path)
    try:
        if last and not last['worked']:
            write_record(path, {**last, 'worked': True})
        Path(request).unlink(missing_ok=True)
    except OSError:
        pass


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--inspect', action='store_true')
    mode.add_argument('--health', action='store_true')
    mode.add_argument('--rollback', action='store_true')
    parser.add_argument('--policy', default=DEFAULT_POLICY)
    parser.add_argument('--reboot-request')
    parser.add_argument('--reboots')
    args = parser.parse_args()
    if args.health:
        print(json.dumps(health()))
        return 0
    cfg = load_gpu_policy(args.policy)
    nvidia_pct = int(cfg['nvidiaPowerLimitPercent'])
    amd_pct = int(cfg['amdPowerCapPercent'])
    if not (1 <= nvidia_pct <= 100 and 1 <= amd_pct <= 100):
        raise ValueError('GPU power limit percentage outside valid range')

    applying = not (args.inspect or args.rollback)
    seconds = APPLY_SECONDS if applying else ANSWER_SECONDS
    # While the worker starts, the driver can still be loading.
    end = time.monotonic() + DRIVER_START_SECONDS
    fault, items = inspect_nvidia(nvidia_pct, rollback=args.rollback, seconds=seconds)
    while applying and fault == 'unresponsive' and time.monotonic() < end and not driver_hangs():
        time.sleep(3)
        fault, items = inspect_nvidia(nvidia_pct, seconds=seconds)
    items += inspect_amd(amd_pct, rollback=args.rollback)

    drift = any(item['drift'] for item in items)
    state = fault or ('drift' if drift else 'converged' if items else 'not-applicable')
    if args.inspect:
        print(state)
        return 0
    taken = apply_items(items)
    if applying:
        note_links()
    asked = False
    if applying and args.reboot_request and args.reboots:
        if fault:
            asked = ask_for_reboot(args.reboot_request, args.reboots, time.time())
        else:
            note_working(args.reboot_request, args.reboots)
    print(state + ('' if taken else ', and the driver refused a limit') + (', asked for a reboot' if asked else ''))
    return 0 if taken and not fault else 1


if __name__ == '__main__':
    sys.exit(main())
