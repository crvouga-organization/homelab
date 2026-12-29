#!/usr/bin/python3
"""Slow a hot worker, rank jobs for the kernel, report sustained stalls and request settled worktree cleanup."""
import argparse
import json
import os
import re
from pathlib import Path
import runpy
import subprocess
import sys
import time


def pressure(path):
    for line in path.read_text().splitlines():
        kind, *fields = line.split()
        if kind == 'full':
            value = float(dict(field.split('=') for field in fields)['avg10'])
            if 0 <= value <= 100:
                return value
    raise ValueError('full pressure unavailable')


def read_pressure(path):
    try:
        return pressure(path)
    except (OSError, ValueError, KeyError):
        return None


def largest_consumer(args):
    """Find the largest application unit, excluding T3 server services."""
    tree = args.app_tree or args.agent_tree
    sizes = []
    for path in tree.rglob('memory.current'):
        unit = path.parent
        if unit.suffix not in ('.service', '.scope') or re.fullmatch(r't3code-[\w-]+\.service', unit.name):
            continue
        # A unit's own subtree is counted in the unit.
        if any(parent.suffix in ('.service', '.scope') for parent in unit.relative_to(tree).parents):
            continue
        try:
            sizes.append((int(path.read_text()), unit))
        except (OSError, ValueError):
            continue
    if not sizes:
        return None
    size, unit = max(sizes, key=lambda item: (item[0], item[1]))
    return dict(scope=unit.name, bytes=size, budgeted=args.agent_tree in unit.parents)


def rank_jobs(args):
    """Let the kernel end jobs from SSH and Docker before T3, like agents.

    It never ends sshd, tailscaled or the Docker engine, and what they start
    inherits that: out of memory, T3 and the agents would go first.
    """
    for folder, _, files in os.walk(args.user_tree):
        if 'cgroup.procs' not in files or folder.endswith('/docker.service'):
            continue
        contained = '/user-docker.slice/' in folder
        try:
            processes = Path(folder, 'cgroup.procs').read_text().split()
        except OSError:
            continue
        for process in processes:
            adjustment = args.proc / process / 'oom_score_adj'
            try:
                value = int(adjustment.read_text())
                # Outside Docker any other value was chosen for the process.
                if value == -1000 or contained and value < args.job_oom_score_adjust:
                    adjustment.write_text(str(args.job_oom_score_adjust))
            except (OSError, ValueError):
                continue


RUNTIME = Path('/run/personal-fleet-pressure-guard')


def longevity_status():
    try:
        with open('/run/homelab-longevity/status.json', encoding='utf-8') as stream:
            data = json.load(stream)
        if 0 <= time.time() - data['sampledAt'] <= 90:
            return data
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return {}


def cpu_temperature(hwmon=Path('/sys/class/hwmon')):
    hottest = None
    for chip in hwmon.glob('hwmon*'):
        try:
            name = (chip / 'name').read_text().strip()
        except (OSError, ValueError):
            continue
        if name not in {'coretemp', 'k10temp', 'zenpower', 'cpu_thermal', 'soc_thermal'}:
            continue
        for path in chip.glob('temp*_input'):
            try:
                value = int(path.read_text())
            except (OSError, ValueError):
                continue
            if 0 < value < 150000:
                hottest = max(hottest or 0, value / 1000)
    return hottest


def fan_effort(hwmon=Path('/sys/class/hwmon')):
    """How far a Mac's own controller asks its fans to go above their lowest
    speed: 0 at rest, 1 at their highest. It reads the CPU sensors Linux does
    not get. None when a fan cannot be read, and on other machines."""
    effort = None
    for chip in hwmon.glob('hwmon*'):
        try:
            if (chip / 'name').read_text().strip() not in {'macsmc_hwmon', 'macsmc-hwmon'}:
                continue
            for path in chip.glob('fan*_target'):
                target, lowest, highest = (
                    int(path.with_name(path.name.replace('_target', field)).read_text())
                    for field in ('_target', '_min', '_max'))
                effort = max(effort or 0, min(1, max(0, (target - lowest) / (highest - lowest))))
        except (OSError, ValueError, ZeroDivisionError):
            return None
    return effort


def hold_clock(percent):
    """Have the owner of the clock's ceiling keep this percentage of it. False
    where nothing sets one, such as on a virtual machine."""
    try:
        return runpy.run_path('/usr/local/lib/homelab-quiet-cpu.py')['hold'](percent)
    except (OSError, ValueError, KeyError):
        return False


def quota_plan(tree, saved, percent):
    if not 0 <= percent < 100:
        raise ValueError('invalid CPU target')
    inode = tree.stat().st_ino
    current = (tree / 'cpu.max').read_text().strip()
    baseline = current
    if saved.exists():
        previous = json.loads(saved.read_text())
        # A recreated group or a new external quota supersedes our ownership.
        if previous['inode'] == inode and current in previous['applied']:
            baseline = previous['baseline']
    desired = baseline
    if percent:
        quota, period = baseline.split()
        if not 1000 <= int(period) <= 1000000:
            raise ValueError('invalid CPU period')
        limit = max(1000, int(period) * len(os.sched_getaffinity(0)) * percent // 100)
        if quota == 'max' or limit < int(quota):
            desired = f'{limit} {period}'
    return inode, current, baseline, desired


def adjust(tree, runtime=RUNTIME):
    """Oneshot with write access to this slice's cpu.max alone in cgroupfs."""
    target, saved = runtime / 'target', runtime / 'quota'
    try:
        percent = int(target.read_text())
    except FileNotFoundError:
        percent = 0
    try:
        inode, current, baseline, desired = quota_plan(tree, saved, percent)
    except FileNotFoundError:
        saved.unlink(missing_ok=True)
        return

    def record(applied):
        pending = saved.with_suffix('.tmp')
        pending.write_text(json.dumps(dict(inode=inode, baseline=baseline, applied=applied)))
        pending.replace(saved)

    if desired != current:
        path = tree / 'cpu.max'
        # A stop or crash between the two writes may leave either cap live.
        if desired != baseline:
            record([current, desired] if current != baseline else [desired])
        if tree.stat().st_ino != inode or path.read_text().strip() != current:
            raise OSError('agent CPU limit changed')
        path.write_text(desired)
        if desired != baseline:
            record([desired])
        print(json.dumps(dict(event='agent_cpu_limit', previous=current, applied=desired)), flush=True)
    if desired == baseline:
        saved.unlink(missing_ok=True)


class Cooling:
    """Lets a worker work only as fast as its cooling can follow.

    Each sensor allows full speed when cool, the slowest when hot and a share
    in proportion between. The lowest counts. The clock goes down first: that
    reaches every job, and none has to stop for it. It has a floor, so that SSH,
    T3 and repairs stay quick. The rest agents give up by using fewer CPUs.
    """

    def __init__(self, policy, runtime=RUNTIME):
        self.policy = policy
        self.runtime = runtime
        # Percent of full speed, now and in the last report.
        self.speed = None
        self.reported = 100
        # Percent of all CPUs that agents may use together. 0: no limit.
        self.percent = 0
        self.sensors = set()
        self.stalled = False
        self.calm_since = None
        self.previous = None
        self.busy_since = None

    def utilization(self, tree, now):
        # Include jobs started outside Bash. usage_usec is cumulative across CPUs.
        try:
            inode = tree.stat().st_ino
            fields = dict(row.split() for row in (tree / 'cpu.stat').read_text().splitlines())
            usage = int(fields['usage_usec'])
        except (OSError, ValueError, KeyError):
            self.previous = None
            return None
        last, self.previous = self.previous, (inode, now, usage)
        if last is None or inode != last[0] or now <= last[1] or usage < last[2]:
            return None
        return (usage - last[2]) / ((now - last[1]) * 10000 * len(os.sched_getaffinity(0)))

    def readings(self):
        """(heat, sensor, value) of each sensor. Heat goes from 0, where the
        sensor allows full speed, to 1, where it allows only the slowest."""
        p = self.policy
        measured = longevity_status().get('temperatures', {})
        celsius = dict(cpu=cpu_temperature(), drive=measured.get('driveMaxC'), dimm=measured.get('dimmMaxC'))
        readings = [(min(1, max(0, 0.5 + (value - p['halfSpeedC'][sensor]) / (2 * p['rangeC']))), sensor, value)
                    for sensor, value in celsius.items() if value is not None]
        effort = fan_effort() if celsius['cpu'] is None else None
        if effort is not None:
            readings.append((effort, 'fans', round(100 * effort)))
        return readings

    def sample(self, args, now, stalled, calm):
        p = self.policy
        readings = self.readings()
        heat, hottest, value = max(readings, default=(0, None, None))
        present = {sensor for _, sensor, _ in readings}
        speed = 100 - (100 - p['slowestPercent']) * heat
        if self.speed is not None:
            # A sensor lost during heat cannot certify a cool worker.
            if self.sensors - present:
                speed = min(speed, self.speed)
            speed = min(self.speed + p['fasterPercent'], max(self.speed - p['slowerPercent'], speed))
        self.speed = speed
        self.sensors |= present
        clock = round(max(speed, p['clockFloorPercent']))
        if not hold_clock(clock):
            clock = 100
        self.watch(args, now, stalled, calm, blind=not present & {'cpu', 'fans'})
        self.percent = self.agent_limit(clock)
        try:
            changed = self.reconcile(args)
        except (OSError, ValueError, KeyError):
            changed = False
        if (changed is not None or abs(speed - self.reported) >= p['agentStepPercent']
                or speed == 100 and self.reported < 100):
            self.reported = speed
            print(json.dumps(dict(event='worker_cooling', speedPercent=round(speed), clockPercent=clock,
                                  agentPercent=self.percent or 100, hottest=hottest, value=value,
                                  stalled=self.stalled, success=changed is not False)), flush=True)

    def watch(self, args, now, stalled, calm, blind):
        """Notice agents that stall the worker, or that work hard on a machine
        that does not show its heat."""
        p = self.policy
        usage = self.utilization(args.agent_tree, now)
        if blind and usage is not None and usage >= p['busyPercent']:
            if self.busy_since is None:
                self.busy_since = now
            stalled |= now - self.busy_since >= args.duration
        else:
            self.busy_since = None
        # Avoid cycling back to full speed under load.
        if blind and usage is not None and usage >= p['idlePercent']:
            calm = False
        self.stalled |= stalled
        if stalled or not calm:
            self.calm_since = None
        elif self.calm_since is None:
            self.calm_since = now
        elif now - self.calm_since >= p['recoverSeconds']:
            self.stalled = False

    def agent_limit(self, clock):
        """The CPUs left to agents once the clock alone is not slow enough."""
        p = self.policy
        share, slowest = 100 * self.speed / clock, 100 * p['slowestPercent'] / clock
        limit = 0 if share >= 100 else max(1, int(share))
        # Each change starts a service, so a small one waits. The slowest never does.
        if slowest < share < 100 and abs(share - (self.percent or 100)) < p['agentStepPercent']:
            limit = self.percent
        return min(limit or 100, p['stalledPercent']) if self.stalled else limit

    def reconcile(self, args):
        """Whether the limit for agents was changed, None if it needed no change."""
        target = self.runtime / 'target'
        saved = self.runtime / 'quota'
        if self.percent:
            if not target.exists() or target.read_text() != str(self.percent):
                pending = target.with_suffix('.tmp')
                pending.write_text(str(self.percent))
                pending.replace(target)
        else:
            target.unlink(missing_ok=True)
            if not saved.exists():
                return None
        try:
            _, current, baseline, desired = quota_plan(args.agent_tree, saved, self.percent)
            if current == desired and (current != baseline or not saved.exists()):
                return None
        except FileNotFoundError:
            if not saved.exists():
                return None
        try:
            return subprocess.run(
                ['/usr/bin/systemctl', 'start', 'personal-fleet-agent-cooling.service'],
                capture_output=True, timeout=args.interval, check=False).returncode == 0
        except (OSError, subprocess.TimeoutExpired):
            return False


class Guard:
    def __init__(self, cooling=None):
        self.cooling = cooling
        self.since = {}
        self.next_reaper_request = 0
        self.next_report = 0

    def sample(self, args, now):
        io = read_pressure(args.proc / 'pressure/io')
        memory = read_pressure(args.proc / 'pressure/memory')
        # Agent full CPU stalls include our own quota throttling. Reassess
        # them after release so the cap cannot sustain its own trigger.
        cpu = read_pressure(args.agent_tree / 'cpu.pressure')
        active = {}

        def sustained(key):
            active[key] = self.since.get(key, now)
            return now - active[key] >= args.duration

        memory_due = memory is not None and memory >= args.threshold and sustained('memory')
        io_due = io is not None and io >= args.threshold and sustained('io')
        cpu_due = (not (self.cooling and self.cooling.percent) and cpu is not None
                   and cpu >= args.cpu_threshold and sustained('cpu'))
        if self.cooling:
            limit = self.cooling.policy['stallPercent']
            clear = all(value is not None and value < limit for value in (io, memory))
            stalled = any(value is not None and value >= limit for value in (io, memory))
            self.cooling.sample(args, now, cpu_due or (stalled and sustained('stalls')), clear)
        self.since = active
        if args.marker:
            if memory_due or io_due or cpu_due:
                args.marker.touch()
            else:
                args.marker.unlink(missing_ok=True)
        if (memory_due or io_due or cpu_due) and now >= self.next_report:
            self.next_report = now + args.cooldown
            largest = largest_consumer(args)
            if largest:
                print(json.dumps(dict(event='largest_consumer', io=io, memory=memory, cpu=cpu, **largest)), flush=True)
        if (memory_due or io_due or cpu_due) and now >= self.next_reaper_request:
            # The timer and guard start the same oneshot. systemd serializes them
            # and runs the cleanup with the worker account's access to local T3.
            self.next_reaper_request = now + args.cooldown
            try:
                queued = subprocess.run(
                    ['/usr/bin/systemctl', '--no-block', 'start', 'personal-fleet-worktree-reaper.service'],
                    capture_output=True, timeout=args.interval, check=False).returncode == 0
            except (OSError, subprocess.TimeoutExpired):
                queued = False
            print(json.dumps(dict(event='worktree_reaper_request', queued=queued, memory=memory)), flush=True)


def main():
    if sys.argv[1:2] == ['--adjust']:
        adjust(Path(sys.argv[2]))
        return
    if sys.argv[1:2] == ['--full-clock']:
        hold_clock(100)
        return
    parser = argparse.ArgumentParser()
    parser.add_argument('--cooling', type=json.loads, required=True)
    parser.add_argument('--proc', type=Path, default=Path('/proc'))
    parser.add_argument('--agent-tree', type=Path, required=True)
    parser.add_argument('--app-tree', type=Path)
    parser.add_argument('--threshold', type=float, required=True)
    parser.add_argument('--cpu-threshold', type=float, required=True)
    parser.add_argument('--duration', type=int, required=True)
    parser.add_argument('--cooldown', type=int, required=True)
    parser.add_argument('--interval', type=int, required=True)
    parser.add_argument('--marker', type=Path)
    parser.add_argument('--user-tree', type=Path, default=Path('/sys/fs/cgroup/user.slice'))
    parser.add_argument('--job-oom-score-adjust', type=int, required=True)
    args = parser.parse_args()
    guard = Guard(Cooling(args.cooling))
    while True:
        rank_jobs(args)
        try:
            guard.sample(args, time.monotonic())
        except (OSError, KeyError, ValueError):
            guard.since.clear()
            if args.marker:
                args.marker.unlink(missing_ok=True)
        time.sleep(args.interval)


if __name__ == '__main__':
    main()
