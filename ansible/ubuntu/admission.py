"""Cooperative foreground jobs share a worker account's volatile budget."""
import argparse
import fcntl
import json
import os
from pathlib import Path
import random
import sys
import time

MIB = 1024 ** 2
KINDS = ('build', 'test', 'analysis', 'dev', 'other')


def psi(path, kind='some', windows=('avg10',)):
    for line in path.read_text().splitlines():
        key, *fields = line.split()
        if key == kind:
            values = dict(field.split('=') for field in fields)
            readings = tuple(float(values[key]) for key in windows)
            if all(0 <= value <= 100 for value in readings):
                return readings
    raise ValueError('missing pressure')


def memory_use(unit):
    """A cgroup's memory.current and how much of it is cache. The kernel takes
    file cache and reclaimable slab back when memory runs short. A worker that
    has run for a while fills its limit with them, and MemAvailable counts them
    as free for the whole host."""
    current = int((unit / 'memory.current').read_text())
    stats = dict(line.split() for line in (unit / 'memory.stat').read_text().splitlines())
    # "file" would also count shared memory, which nothing can drop.
    cache = sum(int(stats[key]) for key in ('active_file', 'inactive_file', 'slab_reclaimable'))
    return current, min(current, cache), stats


def headroom(unit):
    """MiB this cgroup can still use before a limit of its own, or None."""
    current, cache, _ = memory_use(unit)
    limits = [(unit / name).read_text().strip() for name in ('memory.high', 'memory.max')]
    free = [max(0, int(limit) - current + cache) // MIB for limit in limits if limit != 'max']
    return min(free, default=None)


def cgroup(process):
    """The cgroup a process runs in, such as /user.slice/session-1.scope."""
    return next(line[3:] for line in (process / 'cgroup').read_text().splitlines()
                if line.startswith('0::/'))


def reserved(jobs, path, proc):
    """MiB that running jobs inside this cgroup asked for. A job elsewhere can't
    use up its limit. A job whose own cgroup can't be read counts."""
    total = 0
    for job in jobs:
        try:
            where = cgroup(proc / str(job['pid']))
        except (OSError, StopIteration):
            where = path
        if not job['waiting'] and (where + '/').startswith(path + '/'):
            total += job['memoryMiB']
    return total


def app_slice(root):
    uid = os.getuid()
    app = root / 'user.slice' / f'user-{uid}.slice' / f'user@{uid}.service' / 'app.slice'
    try:
        app.stat()
    except FileNotFoundError:
        return None
    high = (app / 'memory.high').read_text().strip()
    # Counters are cumulative. Expose them for comparing status snapshots,
    # never use historical events as a reason to defer.
    events = dict(line.split() for line in (app / 'memory.events.local').read_text().splitlines())
    current, cache, stats = memory_use(app)
    return dict(currentBytes=current, cacheBytes=cache,
                highBytes=None if high == 'max' else int(high),
                highEvents=int(events['high']), refaultFilePages=int(stats['workingset_refault_file']),
                pageBytes=os.sysconf('SC_PAGE_SIZE'), memory=psi(app / 'memory.pressure')[0],
                io=psi(app / 'io.pressure', windows=('avg10', 'avg60')))


def cpu_temperature(hwmon):
    hottest = None
    for chip in hwmon.glob('hwmon*'):
        try:
            name = (chip / 'name').read_text().strip()
        except OSError:
            continue
        if name not in ('coretemp', 'k10temp', 'zenpower', 'cpu_thermal', 'soc_thermal'):
            continue
        for sensor in chip.glob('temp*_input'):
            try:
                value = int(sensor.read_text()) / 1000
            except (ValueError, OSError):
                continue
            if 0 < value < 150 and (hottest is None or value > hottest):
                hottest = value
    return hottest


def longevity_status():
    try:
        with open('/run/homelab-longevity/status.json', encoding='utf-8') as stream:
            data = json.load(stream)
        if 0 <= time.time() - data['sampledAt'] <= 90:
            return data
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return {}


def capacity(proc=Path('/proc'), root=Path('/sys/fs/cgroup'), hwmon=Path('/sys/class/hwmon'), jobs=()):
    info = (proc / 'meminfo').read_text().splitlines()
    memory = next(int(line.split()[1]) // 1024 for line in info if line.startswith('MemAvailable:'))
    total = next((int(line.split()[1]) // 1024 for line in info if line.startswith('MemTotal:')), 0)
    cpus = len(os.sched_getaffinity(0))
    disk = os.statvfs('.')
    pressure = proc / 'pressure'
    host = {key: psi(pressure / key)[0] for key in ('cpu', 'memory')}
    host['io'], host60 = psi(pressure / 'io', windows=('avg10', 'avg60'))
    group_io = []
    group = dict(cpu=0, memory=0, io=0)
    path = cgroup(proc / 'self')
    if '..' in Path(path).parts:
        raise ValueError('unreachable cgroup')
    unit = root / path.lstrip('/')
    rooms = []
    while unit != root:
        room = headroom(unit)
        if room is not None:
            rooms.append(max(0, room - reserved(jobs, '/' + str(unit.relative_to(root)), proc)))
        quota, period = (unit / 'cpu.max').read_text().split()
        if quota != 'max':
            cpus = min(cpus, int(quota) // int(period))
            # Everything stops together at a limit. Without one of its own, a
            # cgroup only repeats the stall of a neighbour of this job that
            # has one, such as the agents while the worker cools them. Its
            # "some" is no reason: in a busy build a thread always waits.
            group['cpu'] = max(group['cpu'], psi(unit / 'cpu.pressure', 'full')[0])
        io = psi(unit / 'io.pressure', windows=('avg10', 'avg60'))
        group_io.append(io)
        group['io'] = max(group['io'], io[0])
        group['memory'] = max(group['memory'], psi(unit / 'memory.pressure')[0])
        unit = unit.parent
    return dict(longevity=longevity_status(), totalMiB=total,
                diskSizeMiB=disk.f_blocks * disk.f_frsize // MIB, cpuMaxC=cpu_temperature(hwmon), hostMiB=memory, cpus=cpus,
                cgroupMiB=min(rooms, default=None),
                diskMiB=disk.f_bavail * disk.f_frsize // MIB, hostPSI=host, cgroupPSI=group,
                hostIOAvg60=host60, cgroupIOWindows=group_io, appSlice=app_slice(root))


def process(pid):
    try:
        # comm can contain spaces, newlines and closing parentheses.
        fields = Path('/proc', str(pid), 'stat').read_bytes().rsplit(b') ', 1)[1].split()
    except (FileNotFoundError, ProcessLookupError):
        return None
    if fields[0] in (b'Z', b'X'):
        return None
    return dict(start=int(fields[19]), rssMiB=int(fields[21]) * os.sysconf('SC_PAGE_SIZE') // MIB,
                cpuSeconds=round((int(fields[11]) + int(fields[12])) / os.sysconf('SC_CLK_TCK'), 2))


def live(path):
    try:
        rows = json.loads(path.read_text())
    except FileNotFoundError:
        return []
    jobs = []
    for row in rows:
        pid = int(row['pid'])
        info = process(pid)
        if not info or info['start'] != row['start']:
            continue
        if row['kind'] not in KINDS or type(row['waiting']) is not bool:
            raise ValueError('invalid reservation')
        demand = {k: int(row[k]) for k in ('memoryMiB', 'cpus', 'diskMiB')}
        if min(demand.values()) < 0:
            raise ValueError('invalid demand')
        jobs.append(dict(pid=pid, kind=row['kind'], waiting=row['waiting'], **demand, **info))
    return jobs


def report(policy, sample, jobs, demand):
    running = [job for job in jobs if not job['waiting']]
    guard = sample.get('longevity', {})
    cpu = sample['cpus']
    disk_floor = policy['reserveDiskMiB']
    ram_floor = policy['reserveMiB']
    if guard:
        cpu = min(cpu, max(1, cpu * 3 // 4))
        disk_floor = max(disk_floor, sample.get('diskSizeMiB', 0) // 5)
        ram_floor = max(ram_floor, sample.get('totalMiB', 0) // 5)
    free = dict(cpus=cpu, memoryMiB=sample['hostMiB'] - ram_floor,
                diskMiB=sample['diskMiB'] - disk_floor)
    for key in free:
        free[key] -= sum(job[key] for job in running)
    if sample['cgroupMiB'] is not None:
        free['memoryMiB'] = min(free['memoryMiB'], sample['cgroupMiB'] - policy['reserveMiB'])
    reasons = []
    for key in free:
        if free[key] < demand[key]:
            reasons.append(key)
        free[key] = max(0, free[key])
    if sample.get('cpuMaxC') is not None and sample['cpuMaxC'] >= policy.get('cpuLimitC', 75):
        reasons.append('cpuMaxC')
    for source in ('hostPSI', 'cgroupPSI'):
        for key, value in sample[source].items():
            limit = 'hostCpuPercent' if (source, key) == ('hostPSI', 'cpu') else 'pressurePercent'
            # A warm worker can hold its agents at their CPU limit for hours.
            # A single job still gets its turn there.
            if value >= policy[limit] and ((source, key) != ('cgroupPSI', 'cpu') or running):
                reasons.append(source + '.' + key)
    # Keep both windows from the same scope. A stale minute average alone
    # must not block an idle worker after a burst.
    def sustained(pair):
        recent, minute = pair
        return policy['pressurePercent'] / 2 <= recent < policy['pressurePercent'] <= minute

    if sustained((sample['hostPSI']['io'], sample['hostIOAvg60'])):
        reasons.append('hostPSI.io')
    if 'cgroupPSI.io' not in reasons and any(map(sustained, sample['cgroupIOWindows'])):
        reasons.append('cgroupPSI.io')
    app = sample['appSlice']
    if app:
        if app['highBytes'] is not None and app['currentBytes'] - app['cacheBytes'] >= app['highBytes']:
            reasons.append('appSlice.memoryHigh')
        if app['memory'] >= policy['pressurePercent']:
            reasons.append('appSlice.memory')
        if app['io'][0] >= policy['pressurePercent'] or sustained(app['io']):
            reasons.append('appSlice.io')
    levels = guard.get('levels', {})
    for sensor, level in levels.items():
        if level >= 2:
            reasons.append('thermal.' + sensor)
    limit = policy.get('automatic', {}).get('maxRunning', 0)
    if levels or guard.get('overBudget'):
        limit = min(limit, 1)
    slots = max(0, limit - len(running))
    return dict(sample=sample, available=free, jobs=jobs, reasons=reasons, automaticSlots=slots)


def attempt(directory, policy, demand, kind, status, wait, automatic=False):
    # A stable directory inode serializes the read, measurement and publication.
    # The status path never creates or repairs files.
    if not status:
        directory.mkdir(mode=0o700, exist_ok=True)
    try:
        fd = os.open(directory, os.O_DIRECTORY | os.O_NOFOLLOW)
    except FileNotFoundError:
        if status:
            return report(policy, capacity(), [], demand)
        raise
    try:
        info = os.fstat(fd)
        if info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError('unsafe runtime directory')
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return dict(reasons=['busy'])
        path = directory / 'jobs'
        jobs = live(path)
        sample = capacity(jobs=jobs)
        if automatic:
            # Small workers can run a single job using their entire CPU budget.
            budget = sample['cpus'] * 3 // 4 if sample.get('longevity') else sample['cpus']
            demand = dict(demand, cpus=min(demand['cpus'], max(1, budget)))
        result = report(policy, sample, jobs, demand)
        if automatic and not result['automaticSlots']:
            result['reasons'].append('maxRunning')
        if status:
            return result
        pid = os.getpid()
        own = next((job for job in jobs if job['pid'] == pid), None)
        if own and not own['waiting']:
            return dict(reasons=['nested'])
        waiting = bool(result['reasons'])
        if waiting:
            if not wait or own:
                return result
            if sum(job['waiting'] for job in jobs) >= policy['maxWaiting']:
                return dict(reasons=['queueFull'])
        rows = [job for job in jobs if job != own]
        rows.append(dict(pid=pid, start=process(pid)['start'], kind=kind, waiting=waiting, **demand))
        temporary = directory / 'pending'
        temporary.unlink(missing_ok=True)
        with temporary.open('x') as output:
            json.dump(rows, output)
        os.replace(temporary, path)
        return result
    finally:
        os.close(fd)


def main(argv, policy, directory):
    parser = argparse.ArgumentParser(prog='homelab-admit')
    parser.add_argument('--status', action='store_true')
    parser.add_argument('--kind', choices=KINDS, default='other')
    parser.add_argument('--memory-mib', type=int, default=2048)
    parser.add_argument('--disk-mib', type=int, default=0)
    parser.add_argument('--cpus', type=int, default=1)
    parser.add_argument('--wait', type=int, default=0)
    args, command = argv, []
    if '--' in argv:
        at = argv.index('--')
        args, command = argv[:at], argv[at + 1:]
    args = parser.parse_args(args)
    if (args.status == bool(command) or min(args.memory_mib, args.cpus) < 1 or
            args.disk_mib < 0 or not 0 <= args.wait <= policy['maxWaitSeconds']):
        parser.error('provide --status or -- COMMAND and valid resource and wait bounds')
    demand = dict(memoryMiB=args.memory_mib, diskMiB=args.disk_mib, cpus=args.cpus)
    result = reserve(directory, policy, demand, args.kind, args.status, args.wait)
    if result is not None:
        return result
    # exec preserves PID and kernel start time even if the job closes every extra descriptor.
    try:
        os.execvp(command[0], command)
    except OSError as error:
        return 127 if isinstance(error, FileNotFoundError) else 126


def runtime_directory():
    return Path('/run/user', str(os.getuid()), 'homelab-admit')


def admit_tool(policy, kind):
    auto = policy['automatic']
    demand = dict(cpus=auto['cpus'], memoryMiB=auto['memoryMiB'], diskMiB=0)
    if min(demand['cpus'], demand['memoryMiB']) < 1 or not 0 <= auto['waitSeconds'] <= policy['maxWaitSeconds']:
        raise ValueError('invalid automatic admission bounds')
    return reserve(runtime_directory(), policy, demand, kind, False, auto['waitSeconds'], automatic=True)


def reserve(directory, policy, demand, kind, status, wait, automatic=False):
    """Return None only after publishing the caller's foreground reservation."""
    deadline = time.monotonic() + wait
    delay = 0.1
    while True:
        result = attempt(directory, policy, demand, kind, status, wait, automatic)
        reasons = result['reasons']
        if status and 'sample' in result:
            print(json.dumps(result))
            return 0
        if not reasons:
            return None
        remaining = deadline - time.monotonic()
        if remaining <= 0 or reasons in (['queueFull'], ['nested']):
            break
        time.sleep(min(remaining, random.uniform(delay / 2, delay)))
        if time.monotonic() >= deadline:
            break
        delay = min(5, delay * 2)
    print(json.dumps(dict(event='ADMISSION_DEFERRED', reasons=reasons)), file=sys.stderr)
    return 75


if __name__ == '__main__':
    try:
        settings = json.loads(Path(__file__).with_name('agent-tool-policy.json').read_text())
        sys.exit(main(sys.argv[1:], settings['admission'], runtime_directory()))
    except (OSError, ValueError, KeyError, IndexError, TypeError, StopIteration, ArithmeticError):
        print('{"event":"ADMISSION_UNAVAILABLE"}', file=sys.stderr)
        sys.exit(75)
