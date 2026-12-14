#!/usr/bin/python3
"""Admit one shell tool into its own bounded scope; never cap the shared provider."""
from typing import NamedTuple
import fcntl
from contextlib import ExitStack
import json
import os
import signal
from pathlib import Path
import subprocess
import sys
import time
import uuid


MIB = 1024 * 1024


def cache(group, current):
    # Optional counters must never send the launcher down the unisolated path.
    try:
        stats = dict(line.split() for line in (group / 'memory.stat').read_text().splitlines())
        inactive, dirty, writing = (int(stats[key]) for key in
                                    ('inactive_file', 'file_dirty', 'file_writeback'))
        if min(inactive, dirty, writing) < 0:
            return None
        return min(current, inactive), dirty + writing
    except (OSError, ValueError, KeyError):
        return None


class Ancestor(NamedTuple):
    raw: int
    inactive: int
    credit: int

    @property
    def headroom(self):
        return self.raw + self.credit


def available(root, proc, live_cache, credit_cap=8192*MIB):
    info = dict(line.split(':', 1) for line in (proc / 'meminfo').read_text().splitlines())
    host = int(info['MemAvailable'].split()[0]) * 1024
    tightest = None
    group = root
    while group != Path('/sys/fs') and group != group.parent:
        maximum = group / 'memory.max'
        if maximum.exists():
            value = maximum.read_text().strip()
            if value != 'max':
                limit = int(value)
                current = int((group / 'memory.current').read_text())
                inactive, dirty = cache(group, current) or (0, 0)
                # Hierarchical counters overlap. Discount uncertain reclaim and
                # bound the allowance separately at each finite limit.
                clean = max(0, inactive - dirty - live_cache)
                candidate = Ancestor(limit - current, inactive, min(clean // 2, limit // 4, credit_cap))
                if tightest is None or candidate.headroom < tightest.headroom:
                    tightest = candidate
        group = group.parent
    return host, tightest


def envelope(policy, capacity, kind):
    if kind == 'inspection':
        return dict(policy, memoryMiB=policy['inspectionMiB'])
    if kind == 'heavy':
        ceiling = 'smallHeavyMiB' if capacity <= policy['smallSliceMiB'] * MIB else 'heavyMiB'
        return dict(policy, memoryMiB=policy[ceiling], minimumMemoryMiB=policy['heavyMinimumMiB'])
    return dict(policy, minimumMemoryMiB=policy['ordinaryMinimumMiB'])


def limits(policy, capacity):
    # Small supported workers need a smaller envelope, not a permanent refusal
    # because one default tool budget exceeds the whole agent slice.
    reserve = min(policy['reserveMiB'] * MIB, capacity // 4)
    provider = min(policy.get('providerReserveMiB', 1024) * MIB, capacity // 4)
    return min(policy['memoryMiB'] * MIB, capacity - reserve - provider), reserve


def reserved(root, budget):
    # Empty scopes are no longer running. Reservations are the unused part of
    # each live tool's hard cap, so simultaneous launches cannot overcommit.
    total = live_cache = 0
    for group in root.glob('homelab-tool-*.scope'):
        try:
            if 'populated 1' in (group / 'cgroup.events').read_text():
                maximum = (group / 'memory.max').read_text().strip()
                cap = int(maximum) if maximum != 'max' else budget
                current = int((group / 'memory.current').read_text())
                total += max(0, cap - current)
                # Reclaim inside a live scope creates room it can spend again.
                # Exclude that cache (all its charges if stats are unavailable).
                stats = cache(group, current)
                live_cache += stats[0] if stats else current
        except FileNotFoundError:
            pass
    return total, live_cache


def grant(minimum, budget, reserve, headroom, reservations):
    # A shell's maximum is an upper bound, not its minimum working set. Keep
    # small inspection/recovery commands usable without overcommitting memory.
    granted = min(budget, max(0, headroom - reservations - reserve))
    granted = granted // MIB * MIB
    return granted if granted >= minimum else 0


def admit(root, proc, policy, requested, reserve):
    reservations, live_cache = reserved(root, requested)
    host, ancestor = available(root, proc, live_cache, policy.get('cacheCreditMiB', 8192)*MIB)
    if ancestor is None:
        raise ValueError('agent slice is not bounded')
    minimum = policy.get('minimumMemoryMiB', 256) * MIB
    if 'ordinaryMinimumMiB' not in policy:
        minimum = min(requested, minimum)
    budget = grant(minimum, requested, reserve, min(host, ancestor.headroom), reservations)
    if budget < requested:
        reason = ('AGENT_TOOL_BUDGET: reduced memory cap to %d MiB. Reduce build workers or retry later.'
                  % (budget // MIB) if budget else
                  'AGENT_TOOL_REFUSED: insufficient unreserved memory. Finish jobs or move work to another worker.')
        sys.stderr.write(
            f'{reason} MiB: host_available={host // MIB} ancestor_raw={ancestor.raw // MIB} '
            f'inactive_file={ancestor.inactive // MIB} credit={ancestor.credit // MIB} '
            f'ancestor_headroom={ancestor.headroom // MIB} live_unused={reservations // MIB} '
            f'reserve={reserve // MIB} minimum={minimum // MIB} grant={budget // MIB}\n')
    return budget


def cpu_limits(policy, cpus, agents, hot=False):
    """The CPU quota of one tool scope, in percent of one CPU, and the number of
    parallel jobs a tool should start by default: the quota in cores shared by
    the agents that are running. Never below one CPU or one job."""
    quota = max(100, cpus * policy.get('agentCpu', {}).get('toolPercentOfCores', 25))
    if hot:
        return min(quota, policy['heavy']['hotCpus'] * 100), 1
    return quota, max(1, (quota // 100) // max(1, agents))


def default_environment(env, jobs):
    """The tool settings an agent did not choose itself, from the job count.
    A value that is already set is the agent's and is never replaced. (A JVM
    sizes its heap from the memory cap of the scope, so none is set here.)"""
    out = dict(env)
    out.setdefault('TURBO_CONCURRENCY', str(jobs))
    out.setdefault('CARGO_BUILD_JOBS', str(jobs))
    out.setdefault('CMAKE_BUILD_PARALLEL_LEVEL', str(jobs))
    out.setdefault('UV_THREADPOOL_SIZE', str(max(4, jobs)))
    if 'org.gradle.workers.max' not in out.get('GRADLE_OPTS', ''):
        out['GRADLE_OPTS'] = (out.get('GRADLE_OPTS', '') + ' -Dorg.gradle.workers.max=%d' % jobs).strip()
    return out


def heavy_functions(names):
    """Shell functions, exported through the environment, that send a known
    heavy tool through the worker-wide queue (heavy.py). Only the first word of
    a name is a function; a second word (`bun test`) limits it to that
    subcommand, several names of one tool (`cargo build`, `cargo test`) queue
    each of them, and the rest of the tool is run as it was. A name of the tool
    alone queues all of it."""
    subcommands = {}
    for name in names:
        words = name.split()
        chosen = subcommands.setdefault(words[0], [])
        if chosen is not None:
            subcommands[words[0]] = None if len(words) == 1 else chosen + [words[1]]
    functions = {}
    for tool, chosen in subcommands.items():
        queued = 'homelab-heavy %s "$@"' % tool
        if chosen is None:
            body = queued
        else:
            body = 'case "$1" in %s) %s;; *) command %s "$@";; esac' % ('|'.join(chosen), queued, tool)
        functions['BASH_FUNC_%s%%%%' % tool] = '() {  %s\n}' % body
    return functions


def oom_message(returncode, events, cap_mib, tool):
    """What the agent is told when a tool ended with SIGKILL: the cause when the
    scope's memory events say so, and what to do about it. None otherwise."""
    if returncode not in (137, -9):
        return None
    if events.get('oom_kill', 0) > 0:
        return ('AGENT_TOOL_OOM_KILLED: %s used more than its memory cap of %d MiB and the kernel killed it. '
                'Start fewer parallel jobs (TURBO_CONCURRENCY, gradle --max-workers, bun test --concurrency) '
                'and run it again; the cap is shared out by what other agents on the worker use.'
                % (tool, cap_mib))
    return ('AGENT_TOOL_KILLED: %s ended with SIGKILL. If memory was the cause, its cap was %d MiB; '
            'start fewer parallel jobs and run it again.'
            % (tool, cap_mib))


def tool_name(argv):
    """The program a shell command line starts, for a message and a record:
    the first word of the `-c` string, as a name and never with its arguments."""
    for at, argument in enumerate(argv[:-1]):
        if argument.startswith('-') and not argument.startswith('--') and 'c' in argument:
            words = argv[at + 1].split()
            return os.path.basename(words[0]) if words else 'the tool'
    return 'the tool'


def record_oom(kind, tool, cap_mib):
    """Leave a line the user and `worker:agent-oom` can read: when, what, how
    big. The command's arguments are never recorded."""
    state = Path(os.environ.get('XDG_STATE_HOME') or Path.home() / '.local/state') / 'personal'
    try:
        state.mkdir(parents=True, exist_ok=True)
        with (state / 'agent-oom.ndjson').open('a') as log:
            log.write(json.dumps(dict(t=int(time.time()), kind=kind, tool=tool, capMiB=cap_mib)) + '\n')
    except OSError:
        pass


def read_events(path):
    try:
        return {key: int(value) for key, value in
                (line.split() for line in path.read_text().splitlines() if line)}
    except (OSError, ValueError):
        return {}


def main(stack):
    policy = json.loads(Path(__file__).with_name('agent-tool-policy.json').read_text())
    runtime = Path(os.environ['XDG_RUNTIME_DIR'])
    own = (Path('/proc/self/cgroup').read_text().strip().split('0::', 1)[1])
    prefix = own.split('/app-t3code-agents.slice/', 1)
    if len(prefix) != 2:
        raise ValueError('outside the managed agent budget')
    root = Path('/sys/fs/cgroup' + prefix[0] + '/app-t3code-agents.slice')
    maximum = (root / 'memory.max').read_text().strip()
    if maximum == 'max':
        raise ValueError('agent slice is not bounded')
    cpus = len(os.sched_getaffinity(0))
    directory = runtime / 'homelab-heavy'
    queued = False
    if 'heavy' in policy:
        sys.path.insert(0, str(Path(__file__).parent))
        import heavy
        settings = policy['heavy']
        kind = heavy.workload(sys.argv[1:], settings['names'])
        policy = envelope(policy, int(maximum), kind)
        queued = kind == 'heavy'
        if queued:
            handle, waited = heavy.queue(settings, directory, Path('/proc'), cpus, 'build',
                                         lambda line: print(line, file=sys.stderr, flush=True))
            if not handle:
                return 75
            stack.enter_context(handle)
            if waited >= 1:
                print(f'HEAVY_ADMITTED: waited {int(waited)} seconds.', file=sys.stderr)
    budget, reserve = limits(policy, int(maximum))
    # Scope creation and the admission check form one worker-wide critical
    # section. Kernel hard caps enforce every granted reservation afterwards.
    with (runtime / 'homelab-tool-admission.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        budget = admit(root, Path('/proc'), policy, budget, reserve)
        if budget == 0:
            return 75
        unit = 'homelab-tool-' + uuid.uuid4().hex + '.scope'
        env = dict(os.environ)
        env.pop('BASH_ENV', None)
        # T3 may start agents in a slice of their own under the agent slice.
        agents = sum(1 for _ in root.rglob('t3code-*.scope'))
        thermal = 'heavy' in policy and heavy.hot(settings, directory, Path('/sys/class/hwmon'))
        quota, jobs = cpu_limits(policy, cpus, agents, thermal)
        env.pop('HOMELAB_HEAVY_ACTIVE', None)
        if queued:
            env['HOMELAB_HEAVY_ACTIVE'] = '1'
        env = default_environment(env, jobs)
        env.update(heavy_functions(policy.get('heavy', {}).get('names', [])))
        child = subprocess.Popen([
            '/usr/bin/systemd-run', '--user', '--scope', '--quiet', '--collect',
            '--slice=app-t3code-agents.slice', '--unit=' + unit,
            # No MemoryHigh: above it the kernel throttles a tool that cannot
            # reclaim for hours instead of killing it, a hang the agent cannot
            # tell from work. At the cap it is killed and told why at once.
            '--property=MemoryMax=' + str(budget),
            '--property=CPUQuota=%d%%' % quota,
            '--property=MemorySwapMax=' + str(policy['swapMiB']) + 'M',
            '--property=OOMPolicy=stop', '--property=IOAccounting=yes',
            '--property=TimeoutStopSec=10s',
            '--', '/bin/bash', *sys.argv[1:]], env=env)
        def cancel(signum, _frame):
            subprocess.run(['/usr/bin/systemctl', '--user', 'stop', unit], check=False)
            child.wait()
            sys.exit(128 + signum)
        signal.signal(signal.SIGTERM, cancel)
        signal.signal(signal.SIGINT, cancel)
        deadline = time.monotonic() + 10
        while child.poll() is None:
            try:
                if 'populated 1' in (root / unit / 'cgroup.events').read_text():
                    break
            except FileNotFoundError:
                pass
            if time.monotonic() >= deadline:
                # Do not release admission while an unobserved job may start.
                subprocess.run(['/usr/bin/systemctl', '--user', 'stop', unit], check=False)
                child.terminate()
                child.wait()
                sys.stderr.write('AGENT_TOOL_REFUSED: tool scope startup was not observed.\n')
                return 75
            time.sleep(0.02)
    # Keep the scope's memory events while it runs: it is gone once it ends,
    # and they say whether the kernel killed the tool for its memory. wait()
    # returns the moment the tool ends, so a short command is not delayed.
    events = {}
    while True:
        try:
            code = child.wait(timeout=0.25)
            break
        except subprocess.TimeoutExpired:
            events = read_events(root / unit / 'memory.events') or events
    tool = tool_name(sys.argv[1:])
    message = oom_message(code, events, budget // (1024 * 1024), tool)
    if message:
        sys.stderr.write(message + '\n')
        record_oom(message.split(':', 1)[0], tool, budget // (1024 * 1024))
    return code


if __name__ == '__main__':
    try:
        with ExitStack() as stack:
            sys.exit(main(stack))
    except (OSError, ValueError, KeyError, ImportError, IndexError):
        sys.stderr.write('AGENT_TOOL_REFUSED: memory admission could not be measured; run homelab converge.\n')
        sys.exit(75)
