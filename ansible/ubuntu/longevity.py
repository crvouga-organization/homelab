"""Sample worker sensors and NVMe wear. Only publish bounded, local measurements."""
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import statistics
import subprocess
import time

STATE = Path('/var/lib/homelab-longevity')
REPORT = Path('/run/homelab-longevity/status.json')
# The energy the processor has used, on AMD as well. Only root may read it.
ENERGY = Path('/sys/class/powercap/intel-rapl:0')
HOUR = 3600
DAY = 86400
WEEK = 7 * DAY


def save(path, data, mode):
    tmp = path.with_suffix('.tmp')
    tmp.write_text(json.dumps(data, separators=(',', ':')))
    tmp.chmod(mode)
    tmp.replace(path)


def heat(reading, limits, previous):
    levels = {}
    for key in ('cpu', 'gpu', 'drive', 'dimm'):
        value = reading.get(key + 'MaxC')
        warn, stop = limits[key + 'WarnC'], limits[key + 'FailC']
        old = previous.get(key, 0)
        if value is None:
            level = old
        elif value >= stop or (old == 2 and value > stop - 5):
            level = 2
        elif value >= warn or (old and value > warn - 5):
            level = 1
        else:
            level = 0
        if level:
            levels[key] = level
    return levels


def trend(history, now, log):
    units, used, unsafe = (log[k] for k in ('data_units_written', 'percentage_used', 'unsafe_shutdowns'))
    if not all(type(v) is int and v >= 0 for v in (units, used, unsafe)):
        raise ValueError('invalid counters')
    rows = [row for row in history if 0 < now - row[0] <= 30 * DAY]
    if rows and any(x < y for x, y in zip((units, used, unsafe), rows[-1][1:])):
        rows = []
    row = [now, units, used, unsafe]
    if rows and rows[-1][0] // DAY == now // DAY:
        rows.pop()
    rows.append(row)
    start, initial, wear, shutdowns = rows[0]
    days = (now - start) / DAY
    summary = dict(used=used, unsafeDelta=unsafe - shutdowns, days=int(days))
    if days >= 1:
        summary['gbPerDay'] = round((units - initial) * 512000 / 1e9 / days, 2)
    # SMART wear is quantized. Avoid extrapolating a single boundary crossing.
    if days >= 7 and used - wear >= 2 and initial > 0 and used > 0:
        summary['daysLeft'] = int(max(0, 100 - used) * days / (used - wear))
    if used >= 3 and initial > 0 and units > 0:
        summary['budgetGbPerDay'] = round(units * 512000 / 1e9 * max(0, 100 - used) / used / 3653, 2)
    return rows, summary


def energy():
    """The counter of the CPU's energy in microjoules, and where it starts over."""
    try:
        return [int((ENERGY / name).read_text()) for name in ('energy_uj', 'max_energy_range_uj')]
    except (OSError, ValueError):
        return None


def measure(before, now, counter, celsius):
    """Adds the time since the last sample to its hour.

    Returns what the next sample needs, and the hour that ended with this one:
    its average watts and degrees, once it was measured for fifty minutes.
    """
    used, span = counter
    hour = {k: before.get(k, 0) for k in ('seconds', 'joules', 'degrees')}
    ended = None
    if before.get('hour') != now // HOUR:
        if hour['seconds'] >= 3000:
            ended = hour['joules'] / hour['seconds'], hour['degrees'] / hour['seconds']
        hour = dict.fromkeys(hour, 0)
    passed = now - before.get('at', 0)
    if 0 < passed <= 120:
        hour['seconds'] += passed
        hour['joules'] += (used - before['used']) % span / 1e6
        hour['degrees'] += celsius * passed
    return dict(hour, hour=now // HOUR, at=now, used=used), ended


def remember(weeks, now, watts, celsius):
    """Keeps an hour's temperature by week and by power, in steps of two watts."""
    for week in [week for week in weeks if int(week) < now // WEEK - 53]:
        del weeks[week]
    powers = weeks.setdefault(str(now // WEEK), {})
    powers.setdefault(str(round(watts / 2) * 2), []).append(round(celsius, 1))


def warmer(weeks, now, needed):
    """How much warmer than in its best week half of last week's hours were at least.

    Work makes a CPU warmer too, so an hour is only held against those at the
    same power, in the earlier week in which that was coolest for six hours.
    None when fewer than `needed` hours have something to compare with.
    """
    last = now // WEEK - 1
    rises = []
    for step, hours in weeks.get(str(last), {}).items():
        before = [statistics.median(powers[step]) for week, powers in weeks.items()
                  if int(week) < last and len(powers.get(step, [])) >= 6]
        if before:
            rises += [celsius - min(before) for celsius in hours]
    return round(statistics.median(rises), 1) if len(rises) >= needed else None


def drives(now, history):
    summaries = {}
    for device in Path('/dev').glob('nvme*'):
        if not re.fullmatch(r'nvme[0-9]+', device.name):
            continue
        try:
            result = subprocess.run(['/usr/sbin/smartctl', '-j', '-a', str(device)],
                                    capture_output=True, timeout=5, check=False)
            data = json.loads(result.stdout)
            serial = data['serial_number']
            if not serial:
                continue
            key = hashlib.sha256(serial.encode()).hexdigest()
            log = data['nvme_smart_health_information_log']
            history[key], summaries[device.name] = trend(history.get(key, []), now, log)
        except (OSError, ValueError, KeyError, TypeError, subprocess.TimeoutExpired):
            summaries[device.name] = dict(unavailable=True)
    return summaries


def read(path):
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return {}


def main():
    os.umask(0o077)
    policy = read(Path('/usr/local/lib/homelab-longevity-policy.json'))
    previous = read(REPORT)
    reading = runpy.run_path('/usr/local/lib/homelab-hardware-health.py')['collect']()
    levels = heat(reading, policy['thermal'], previous.get('levels', {}))
    now = int(time.time())
    last = previous.get('smartAt', 0)
    disks = previous.get('drives', {})
    if not 0 <= now - last < 3600:
        history = read(STATE / 'history.json')
        disks = drives(now, history)
        save(STATE / 'history.json', history, 0o600)
        last = now
    over = any(d.get('days', 0) >= 7 and d.get('gbPerDay', 0) > d.get('budgetGbPerDay', float('inf'))
               for d in disks.values())
    cooling, weeks, counter = {}, read(STATE / 'cooling.json'), energy()
    if counter and reading['cpuMaxC'] is not None:
        cooling, ended = measure(previous.get('cooling', {}), now, counter, reading['cpuMaxC'])
        if ended:
            remember(weeks, now, *ended)
            save(STATE / 'cooling.json', weeks, 0o600)
    report = dict(levels=levels, drives=disks, overBudget=over, smartAt=last,
                  cooling=cooling, coolingRiseC=warmer(weeks, now, policy['cooling']['comparedHours']),
                  sampledAt=now, temperatures={k: v for k, v in reading.items() if k.endswith('MaxC')})
    save(REPORT, report, 0o644)
    if levels != previous.get('levels', {}) or over != previous.get('overBudget', False):
        print(json.dumps(dict(levels=levels, overBudget=over)))


if __name__ == '__main__':
    main()
