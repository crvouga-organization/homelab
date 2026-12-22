#!/usr/bin/python3
"""Report sustained stalls and request cleanup of settled worktrees."""
import argparse
import json
import re
from pathlib import Path
import subprocess
import time


def pressure(path):
    for line in path.read_text().splitlines():
        kind, *fields = line.split()
        if kind == 'full':
            return float(dict(field.split('=') for field in fields)['avg10'])
    raise ValueError('full pressure unavailable')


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


class Guard:
    def __init__(self):
        self.since = {}
        self.next_reaper_request = 0
        self.next_report = 0

    def sample(self, args, now):
        io = pressure(args.proc / 'pressure/io')
        memory = pressure(args.proc / 'pressure/memory')
        try:
            # The host reports no full CPU pressure (always 0), only `some`,
            # which a worker that builds holds high in ordinary work. The
            # agents' own group has a real one: every agent waits at once.
            cpu = pressure(args.agent_tree / 'cpu.pressure')
        except (OSError, ValueError, KeyError):
            cpu = 0
        active = {}

        def sustained(key):
            active[key] = self.since.get(key, now)
            return now - active[key] >= args.duration

        memory_due = memory >= args.threshold and sustained('memory')
        io_due = io >= args.threshold and sustained('io')
        cpu_due = cpu >= args.cpu_threshold and sustained('cpu')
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
    parser = argparse.ArgumentParser()
    parser.add_argument('--proc', type=Path, default=Path('/proc'))
    parser.add_argument('--agent-tree', type=Path, required=True)
    parser.add_argument('--app-tree', type=Path)
    parser.add_argument('--threshold', type=float, required=True)
    parser.add_argument('--cpu-threshold', type=float, required=True)
    parser.add_argument('--duration', type=int, required=True)
    parser.add_argument('--cooldown', type=int, required=True)
    parser.add_argument('--interval', type=int, required=True)
    parser.add_argument('--marker', type=Path)
    args = parser.parse_args()
    guard = Guard()
    while True:
        try:
            guard.sample(args, time.monotonic())
        except (OSError, KeyError, ValueError):
            guard.since.clear()
            if args.marker:
                args.marker.unlink(missing_ok=True)
        time.sleep(args.interval)


if __name__ == '__main__':
    main()
