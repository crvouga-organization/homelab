#!/usr/bin/python3
"""Run one heavy tool behind a worker-wide queue of slots.

Managed by personal converge (tasks/resources.yml): installed beside
agent-tool.py and reached as `homelab-heavy`. Several agents on one worker may
each start a build, a type check or an Ansible run at the same time; together
they drove the load average of a 32-core worker to 208. Each heavy tool
takes a slot first, and the number of slots follows the cores of the worker
(`heavy.coresPerSlot` in the Ubuntu policy). A tool that finds no slot waits in
a queue instead of failing, and says so: `HEAVY_QUEUED`, then
`HEAVY_WAITING` with how long it has waited. New heavy jobs are also held
while the CPU or I/O pressure of the worker is above `heavy.pressureThreshold`
percent, so a worker that is already struggling does not admit more. Work that
does not queue can keep the pressure up for hours, so that hold ends after
`heavy.maxPressureWaitSeconds`: the job then takes the next free slot, and only
the slots and the temperature limit it. Jobs are admitted in the order they
came. No wait is longer than `heavy.maxWaitSeconds`: after it the tool is
refused, and the same command run again soon keeps its place in the queue.

A dev server or a watch mode (`heavy.watches`) runs until someone stops it, so
it takes no slot: it would keep every other tool waiting for its whole life.

A slot is a lock held by this process only, never by the tool or the daemons it
starts, so it is released when the tool ends however it ends.

`--memory NAME` raises the memory cap of the tool scope this runs in to the
size `heavy.namedMemoryMiB` gives that name, once the job is admitted. It is
raised only when the worker and every slice above the scope have that much left.

Usage: homelab-heavy [--memory NAME] COMMAND [ARGUMENT ...]
"""
import fcntl
import hashlib
import json
import os
import re
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import time


def slot_count(policy, cpus):
    return max(1, cpus // max(1, policy['coresPerSlot']))


def temperature(hwmon):
    readings = []
    for sensor in hwmon.glob('hwmon*/temp*_input'):
        try:
            if (sensor.parent / 'name').read_text().strip() in ('k10temp', 'zenpower', 'coretemp', 'cpu_thermal', 'soc_thermal'):
                value = int(sensor.read_text()) / 1000
                if 0 < value < 150:
                    readings.append(value)
        except (ValueError, OSError):
            continue
    return max(readings, default=None)


def hot(policy, directory, hwmon):
    directory.mkdir(parents=True, exist_ok=True)
    with (directory / 'thermal').open('a+') as state:
        fcntl.flock(state, fcntl.LOCK_EX)
        state.seek(0)
        previous = state.read() == 'hot'
        value = temperature(hwmon)
        if value is None:
            return previous
        current = value > policy['coolC'] if previous else value >= policy['hotC']
        if current != previous:
            state.truncate(0)
            state.write('hot' if current else 'cool')
        return current


def outside(proc):
    categories = set()
    for group in proc.glob('[0-9]*/cgroup'):
        try:
            path = group.read_text()
            if 'homelab-tool-' in path:
                continue
            if 'docker' in path or 'containerd' in path:
                categories.add('container')
            if 'terminal' in path:
                categories.add('terminal')
            if (group.parent / 'comm').read_text().startswith(('emulator', 'qemu')):
                categories.add('emulator')
        except OSError:
            continue
    return ','.join(sorted(categories)) or 'unknown'


def pressure(proc, kinds=('cpu', 'io')):
    """The highest 10-second `some` pressure of the given resources, in percent."""
    highest = 0.0
    for kind in kinds:
        try:
            for line in (proc / 'pressure' / kind).read_text().splitlines():
                if line.startswith('some '):
                    fields = dict(part.split('=') for part in line.split()[1:])
                    highest = max(highest, float(fields['avg10']))
        except (OSError, KeyError, ValueError):
            pass
    return highest


def take(directory, count):
    """The open lock file of a free slot, or None when every slot is taken."""
    directory.mkdir(parents=True, exist_ok=True)
    for number in range(count):
        handle = open(directory / ('slot-%d.lock' % number), 'a')
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return handle
        except OSError:
            handle.close()
    return None


def busy(directory):
    """How many slots are held right now."""
    held = 0
    for path in directory.iterdir():
        if not re.fullmatch(r'slot-\d+\.lock', path.name):
            continue
        with path.open('a') as handle:
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                held += 1
    return held


RETRY_SECONDS = 600


def held(path):
    """Whether a live process still holds the lock on this file."""
    try:
        with path.open('a') as handle:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return False
    except BlockingIOError:
        return True


def oldest(waiters, ticket):
    """Whether no live job came before this one. The ticket of a job that
    ended without removing it is no longer locked, and is swept here."""
    for path in sorted(waiters.iterdir(), key=lambda entry: entry.name):
        if path.name == ticket.name:
            return True
        if held(path):
            return False
        path.unlink(missing_ok=True)
    return True


def command_key(argv, directory):
    return hashlib.sha256('\0'.join([directory, *argv]).encode(errors='surrogateescape')).hexdigest()


def refusals(path, now):
    """(when it first queued, how often in a row it was refused) of a command
    that is run again soon after a timeout."""
    try:
        record = json.loads(path.read_text())
        if 0 <= now - record['last'] <= RETRY_SECONDS:
            return record['first'], record['count']
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return now, 0


def watches(policy, argv):
    """Whether this is a dev server or a watch mode: the tool of an entry of
    `watches`, with the entry's word among its arguments."""
    name = os.path.basename(argv[0])
    return any(tool == name and word in argv[1:]
               for tool, word in (entry.split(None, 1) for entry in policy.get('watches', [])))


def reclaimable(group):
    stat = dict(line.split() for line in (group / 'memory.stat').read_text().splitlines())
    return int(stat['inactive_file']) + int(stat['active_file'])


def memory_room(scope, root, proc):
    """How large the scope may grow: what is left on the worker and in every
    group above it, with what the scope itself already uses."""
    available = next(int(line.split()[1]) * 1024 for line in (proc / 'meminfo').read_text().splitlines()
                     if line.startswith('MemAvailable:'))
    rooms = [available]
    for group in scope.parents:
        if group == root or root not in group.parents:
            break
        limits = [int(value) for value in ((group / name).read_text().strip()
                                           for name in ('memory.high', 'memory.max')) if value != 'max']
        if limits:
            used = int((group / 'memory.current').read_text()) - reclaimable(group)
            rooms.append(min(limits) - used)
    return min(rooms) + int((scope / 'memory.current').read_text())


def raise_memory(policy, name, say, root=Path('/sys/fs/cgroup'), proc=Path('/proc')):
    """Give the tool scope this process runs in the memory cap of a name."""
    wanted = policy['namedMemoryMiB'][name] * 1024 * 1024
    try:
        own = root / (proc / 'self/cgroup').read_text().strip().split('0::/', 1)[1]
        scope = next(group for group in (own, *own.parents)
                     if re.fullmatch(r'homelab-tool-[0-9a-f]+\.scope', group.name))
        if int((scope / 'memory.max').read_text()) >= wanted:
            return True
        room = memory_room(scope, root, proc)
    except (OSError, ValueError, KeyError, IndexError, StopIteration):
        say('HEAVY_MEMORY_UNCHANGED: this is not a bounded tool scope, or its memory cannot be read.')
        return False
    if room < wanted:
        say('HEAVY_MEMORY_UNCHANGED: "%s" asks for %d MiB and the worker has room for %d MiB; the usual cap applies.'
            % (name, wanted // 1048576, max(0, room) // 1048576))
        return False
    done = subprocess.run(['/usr/bin/systemctl', '--user', 'set-property', '--runtime', scope.name,
                           'MemoryMax=%d' % wanted], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if done.returncode:
        say('HEAVY_MEMORY_UNCHANGED: the user manager refused the new cap.')
        return False
    say('HEAVY_MEMORY: this tool may use %d MiB.' % (wanted // 1048576))
    return True


def queue(policy, directory, proc, cpus, name, say, clock=time.monotonic, sleep=time.sleep,
          hwmon=Path('/sys/class/hwmon'), key='', now=time.time):
    """Wait in turn for a free slot while the worker is not under pressure.
    Returns the lock to hold, or None after the longest wait. `key` names the
    command, so that a retry after a refusal keeps its place."""
    waiters = directory / 'waiters'
    refused = directory / 'refused'
    for path in (waiters, refused):
        path.mkdir(parents=True, exist_ok=True)
    first, count_refused = refusals(refused / key, now()) if key else (now(), 0)
    ticket = waiters / ('%020d-%d-%s' % (int(first * 1000000), os.getpid(), os.urandom(4).hex()))
    with (directory / 'admission').open('a') as gate:
        # Under the gate, so no other job sweeps the ticket before it is locked.
        fcntl.flock(gate, fcntl.LOCK_EX)
        mark = ticket.open('a')
        fcntl.flock(mark, fcntl.LOCK_EX)
    with mark:
        try:
            handle, waited, message = wait(policy, directory, proc, cpus, name, say, clock, sleep, hwmon,
                                           ticket, max(0, now() - first))
        finally:
            ticket.unlink(missing_ok=True)
    if key:
        for path in refused.iterdir():
            if now() - path.stat().st_mtime > RETRY_SECONDS:
                path.unlink(missing_ok=True)
    if handle:
        if key:
            (refused / key).unlink(missing_ok=True)
        return handle, waited
    if key:
        count_refused += 1
        (refused / key).write_text(json.dumps(dict(first=first, last=now(), count=count_refused)))
        if count_refused > 1:
            message += ' It was refused %d times in a row: whatever holds the slots does not end.' % count_refused
    say(message)
    return None, waited


def wait(policy, directory, proc, cpus, name, say, clock, sleep, hwmon, ticket, before):
    normal = slot_count(policy, cpus)
    patience = policy.get('maxPressureWaitSeconds', float('inf'))
    started = clock()
    announced = None
    reported_hot = False
    while True:
        waited = clock() - started
        with (directory / 'admission').open('a') as gate:
            fcntl.flock(gate, fcntl.LOCK_EX)
            thermal = 'hotC' in policy and hot(policy, directory, hwmon)
            count = 1 if thermal else normal
            calm = pressure(proc) <= policy['pressureThreshold'] or before + waited >= patience
            occupied = busy(directory)
            handle = (take(directory, count)
                      if calm and occupied < count and oldest(ticket.parent, ticket) else None)
        if thermal and not reported_hot:
            say('HEAVY_HOT: limiting new jobs; workloads outside tool scopes present: ' + outside(proc))
            reported_hot = True
        if handle:
            return handle, waited, None
        if waited >= policy['maxWaitSeconds']:
            return None, waited, ('HEAVY_QUEUE_TIMEOUT: %s waited %d seconds for one of %d slots; retry later.'
                                  % (name, waited, count))
        if announced is None:
            say('HEAVY_QUEUED: %s waits for one of %d slots (%d busy)%s.'
                % (name, count, occupied,
                   '' if calm else '; the worker is under pressure'))
            announced = waited
        elif waited - announced >= policy['reportEverySeconds']:
            say('HEAVY_WAITING: %s has waited %d seconds (%d of %d slots busy).'
                % (name, waited, occupied, count))
            announced = waited
        sleep(1)


def main(argv):
    policy = json.loads(Path(__file__).with_name('agent-tool-policy.json').read_text())['heavy']
    memory = None
    if argv[:1] == ['--memory']:
        memory, argv = (argv[1] if len(argv) > 1 else ''), argv[2:]
        names = policy.get('namedMemoryMiB', {})
        if memory not in names:
            sys.stderr.write('homelab-heavy: --memory takes one of: %s\n' % ', '.join(sorted(names)))
            return 64
    if not argv:
        sys.stderr.write('Usage: homelab-heavy [--memory NAME] COMMAND [ARGUMENT ...]\n')
        return 64
    cpus = len(os.sched_getaffinity(0))
    runtime = Path(os.environ.get('XDG_RUNTIME_DIR') or f'/run/user/{os.getuid()}')
    executable = shutil.which(argv[0])
    if not executable:
        sys.stderr.write('homelab-heavy: %s: command not found\n' % argv[0])
        return 127

    def say(text):
        sys.stderr.write(text + '\n')
        sys.stderr.flush()

    if os.environ.get('HOMELAB_HEAVY_ACTIVE') == '1':
        os.execv(executable, argv)
    if watches(policy, argv):
        os.execv(executable, argv)
    handle, waited = queue(policy, runtime / 'homelab-heavy', Path('/proc'), cpus, os.path.basename(argv[0]), say,
                           key=command_key(argv, os.getcwd()))
    if not handle:
        return 75
    os.environ['HOMELAB_HEAVY_ACTIVE'] = '1'
    if waited >= 1:
        say('HEAVY_ADMITTED: %s waited %d seconds in the queue.' % (os.path.basename(argv[0]), waited))
    if memory:
        raise_memory(policy, memory, say)
    # close_fds: the tool and the daemons it starts never hold the slot.
    child = subprocess.Popen([executable, *argv[1:]], close_fds=True)

    def forward(signum, _frame):
        child.send_signal(signum)

    for number in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(number, forward)
    code = child.wait()
    if handle:
        handle.close()
    return 128 - code if code < 0 else code


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
