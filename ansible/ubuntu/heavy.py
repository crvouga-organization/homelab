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
percent, so a worker that is already struggling does not admit more. No wait
is longer than `heavy.maxWaitSeconds`: after it the tool is refused.

A slot is a lock held by this process only, never by the tool or the daemons it
starts, so it is released when the tool ends however it ends.

Usage: homelab-heavy COMMAND [ARGUMENT ...]
"""
import fcntl
import json
import os
import re
import shlex
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import time


def slot_count(policy, cpus):
    return max(1, cpus // max(1, policy['coresPerSlot']))


def workload(argv, names):
    for index, flag in enumerate(argv[:-1]):
        if re.fullmatch('-[a-zA-Z]*c[a-zA-Z]*', flag):
            return shell_workload(argv[index + 1], names)
    return 'ordinary'


def command_words(script):
    """Mark only unquoted shell separators before shlex removes the quotes."""
    tokens = r'''[^'"\\;&|()\n]+|'[^']*'|"(?:[^"\\]|\\.)*"|\\.|([;&|()\n]+)'''
    marked = re.sub(tokens, lambda match: '\n\0 ' if match[1] else match[0], script)
    commands = [[]]
    for token in shlex.split(marked, comments=True):
        if token == '\0':
            commands.append([])
        else:
            commands[-1].append(token)
    return commands


def shell_workload(script, names, depth=0):
    if depth > 4:
        return 'ordinary'
    try:
        commands = command_words(script)
    except ValueError:
        return 'ordinary'
    for words in commands:
        while words and (words[0] in ('exec', 'command', 'env', 'time', 'nice') or
                         re.match(r'^[A-Za-z_]\w*=', words[0])):
            words.pop(0)
        if not words:
            continue
        tool = os.path.basename(words[0])
        args = words[1:]
        if tool in ('bash', 'sh', 'zsh') and len(args) >= 2 and args[0] in ('-c', '-lc'):
            if shell_workload(args[1], names, depth + 1) == 'heavy':
                return 'heavy'
        if tool in names or tool == 'homelab-heavy' or (args and tool + ' ' + args[0] in names):
            return 'heavy'
        if tool in ('node', 'pnpm', 'pnpx', 'npm', 'npx', 'yarn', 'bun', 'bunx', 'corepack', 'deno'):
            while args:
                arg = args.pop(0)
                if arg == '--test' and tool == 'node':
                    return 'heavy'
                if arg in ('--filter', '-F', '-C', '--dir', '--cwd', '--workspace', '--import', '--require') or (arg == '-r' and tool == 'node'):
                    args = args[1:]
                elif arg in ('-e', '--eval', '-p', '--print'):
                    break
                elif arg in ('node', 'pnpm', 'bun', 'npx'):
                    tool = arg
                elif arg.startswith('-') or arg in ('run', 'exec', 'dlx'):
                    continue
                else:
                    if re.search(r'(^|[./:_-])(e2e|build|test|type-?check|tsc|expo|gradlew?|vite|vitest|next|jest|playwright|turbo|webpack|browser|lint)([./:_@-]|$)', arg, re.I):
                        return 'heavy'
                    break
    if len(commands) == 1 and commands[0]:
        tool = os.path.basename(commands[0][0])
        if tool in ('ls', 'cat', 'head', 'tail', 'pwd', 'ps', 'free', 'df', 'uptime', 'whoami', 'echo', 'printf', 'true', 'stat', 'uname') or (
                tool == 'git' and commands[0][1:2] in (['status'], ['log'], ['diff'], ['show'], ['rev-parse'])):
            return 'inspection'
    return 'ordinary'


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


def queue(policy, directory, proc, cpus, name, say, clock=time.monotonic, sleep=time.sleep,
          hwmon=Path('/sys/class/hwmon')):
    """Wait for a free slot while the worker is not under pressure. Returns the
    lock to hold, or None after the longest wait."""
    normal = slot_count(policy, cpus)
    started = clock()
    announced = None
    reported_hot = False
    while True:
        waited = clock() - started
        directory.mkdir(parents=True, exist_ok=True)
        with (directory / 'admission').open('a') as gate:
            fcntl.flock(gate, fcntl.LOCK_EX)
            thermal = 'hotC' in policy and hot(policy, directory, hwmon)
            count = 1 if thermal else normal
            calm = pressure(proc) <= policy['pressureThreshold']
            occupied = busy(directory)
            handle = take(directory, count) if calm and occupied < count else None
        if thermal and not reported_hot:
            say('HEAVY_HOT: limiting new jobs; workloads outside tool scopes present: ' + outside(proc))
            reported_hot = True
        if handle:
            return handle, waited
        if waited >= policy['maxWaitSeconds']:
            say('HEAVY_QUEUE_TIMEOUT: %s waited %d seconds for one of %d slots; retry later.'
                % (name, waited, count))
            return None, waited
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
    if not argv:
        sys.stderr.write('Usage: homelab-heavy COMMAND [ARGUMENT ...]\n')
        return 64
    policy = json.loads(Path(__file__).with_name('agent-tool-policy.json').read_text())['heavy']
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
    if 'homelab-tool-' in Path('/proc/self/cgroup').read_text():
        policy['maxWaitSeconds'] = 0
    handle, waited = queue(policy, runtime / 'homelab-heavy', Path('/proc'), cpus, os.path.basename(argv[0]), say)
    if not handle:
        return 75
    os.environ['HOMELAB_HEAVY_ACTIVE'] = '1'
    if waited >= 1:
        say('HEAVY_ADMITTED: %s waited %d seconds in the queue.' % (os.path.basename(argv[0]), waited))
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
