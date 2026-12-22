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


def psi(path, kind='some'):
    for line in path.read_text().splitlines():
        key, *fields = line.split()
        if key == kind:
            value = float(dict(field.split('=') for field in fields)['avg10'])
            if 0 <= value <= 100:
                return value
    raise ValueError('missing pressure')


def capacity(proc=Path('/proc'), root=Path('/sys/fs/cgroup')):
    memory = next(int(line.split()[1]) // 1024 for line in
                  (proc / 'meminfo').read_text().splitlines() if line.startswith('MemAvailable:'))
    cpus = len(os.sched_getaffinity(0))
    disk = os.statvfs('.')
    pressure = proc / 'pressure'
    host = {key: psi(pressure / key) for key in ('cpu', 'memory', 'io')}
    group = dict(cpu=0, memory=0, io=0)
    path = next(line[3:] for line in (proc / 'self/cgroup').read_text().splitlines()
                if line.startswith('0::/'))
    if '..' in Path(path).parts:
        raise ValueError('unreachable cgroup')
    unit = root / path.lstrip('/')
    headroom = None
    while unit != root:
        current = int((unit / 'memory.current').read_text())
        for name in ('memory.high', 'memory.max'):
            limit = (unit / name).read_text().strip()
            if limit != 'max':
                free = max(0, int(limit) - current) // MIB
                headroom = free if headroom is None else min(headroom, free)
        quota, period = (unit / 'cpu.max').read_text().split()
        if quota != 'max':
            cpus = min(cpus, int(quota) // int(period))
        for key in group:
            # Busy builds routinely have a runnable thread waiting for CPU.
            kind = 'full' if key == 'cpu' else 'some'
            group[key] = max(group[key], psi(unit / (key + '.pressure'), kind))
        unit = unit.parent
    return dict(hostMiB=memory, cgroupMiB=headroom, cpus=cpus,
                diskMiB=disk.f_bavail * disk.f_frsize // MIB, hostPSI=host, cgroupPSI=group)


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
    free = dict(cpus=sample['cpus'], memoryMiB=sample['hostMiB'],
                diskMiB=sample['diskMiB'] - policy['reserveDiskMiB'])
    if sample['cgroupMiB'] is not None:
        free['memoryMiB'] = min(free['memoryMiB'], sample['cgroupMiB'])
    free['memoryMiB'] -= policy['reserveMiB']
    reasons = []
    for key in free:
        free[key] -= sum(job[key] for job in running)
        if free[key] < demand[key]:
            reasons.append(key)
        free[key] = max(0, free[key])
    for source in ('hostPSI', 'cgroupPSI'):
        for key, value in sample[source].items():
            limit = 'hostCpuPercent' if (source, key) == ('hostPSI', 'cpu') else 'pressurePercent'
            if value >= policy[limit]:
                reasons.append(source + '.' + key)
    return dict(sample=sample, available=free, jobs=jobs, reasons=reasons)


def attempt(directory, policy, demand, kind, status, wait):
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
        result = report(policy, capacity(), jobs, demand)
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
    deadline = time.monotonic() + args.wait
    delay = 0.1
    while True:
        result = attempt(directory, policy, demand, args.kind, args.status, args.wait)
        reasons = result['reasons']
        if args.status and 'sample' in result:
            print(json.dumps(result))
            return 0
        if not reasons:
            # exec preserves PID and kernel start time, even if the job closes
            # every extra descriptor. No supervisor or expiry of live jobs.
            try:
                os.execvp(command[0], command)
            except OSError as error:
                return 127 if isinstance(error, FileNotFoundError) else 126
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
        sys.exit(main(sys.argv[1:], settings['admission'], Path('/run/user', str(os.getuid()), 'homelab-admit')))
    except (OSError, ValueError, KeyError, IndexError, TypeError, StopIteration, ArithmeticError):
        print('{"event":"ADMISSION_UNAVAILABLE"}', file=sys.stderr)
        sys.exit(75)
