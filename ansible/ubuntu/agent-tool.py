#!/usr/bin/python3
"""Run each shell tool in a bounded scope under the shared agent slice."""
import json
import os
import signal
from pathlib import Path
import subprocess
import sys
import time


MIB = 1024 * 1024


def memory_limit(policy, root):
    # Leave room for the provider even on a small worker. Only actual use
    # counts towards the slice's aggregate limit, including during reclaim.
    capacity = int((root / 'memory.max').read_text())
    budget = min(policy['memoryMiB'] * MIB, capacity // 2)
    if budget <= 0:
        raise ValueError('invalid memory limit')
    return budget


def agent_count(root):
    # Only descend into slices. A tool scope and its children are not agents.
    count = 0
    for _, groups, _ in os.walk(root):
        count += sum(name.startswith('t3code-') and name.endswith('.scope') for name in groups)
        groups[:] = [name for name in groups if name.endswith('.slice')]
    return count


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


def oom_message(events, cap_mib, tool):
    """Report a kernel OOM only when the scope has evidence for it."""
    if events.get('oom_kill', 0) > 0:
        return ('AGENT_TOOL_OOM_KILLED: the kernel killed %s under memory pressure (scope cap %d MiB). '
                'Start fewer parallel jobs (TURBO_CONCURRENCY, gradle --max-workers, bun test --concurrency) '
                'or move the work to a larger worker.'
                % (tool, cap_mib))
    return ('AGENT_TOOL_KILLED: %s exited with status 137 (possible SIGKILL). Its cap was %d MiB. '
            'If memory was the cause, start fewer parallel jobs and run it again.'
            % (tool, cap_mib))


def tool_name(argv):
    """The program a shell command line starts, for a message and a record:
    the first word of the `-c` string, as a name and never with its arguments."""
    for at, argument in enumerate(argv[:-1]):
        if argument.startswith('-') and not argument.startswith('--') and 'c' in argument:
            words = argv[at + 1].split(None, 1)
            if words and '=' not in words[0]:
                return os.path.basename(words[0])
            break
    return 'the tool'


OOM_LOG_BYTES = 256 * 1024


def record_oom(kind, tool, cap_mib):
    """Leave a line the user and `worker:agent-oom` can read: when, what, how
    big. The command's arguments are never recorded."""
    state = Path(os.environ.get('XDG_STATE_HOME') or Path.home() / '.local/state') / 'personal'
    try:
        state.mkdir(parents=True, exist_ok=True)
        path = state / 'agent-oom.ndjson'
        if path.exists() and path.stat().st_size > OOM_LOG_BYTES:
            # Keep the newer half; the check reads one day.
            kept = path.read_text().splitlines(keepends=True)
            path.write_text(''.join(kept[len(kept) // 2:]))
        with path.open('a') as log:
            log.write(json.dumps(dict(t=int(time.time()), kind=kind, tool=tool, capMiB=cap_mib)) + '\n')
    except OSError:
        pass


def read_events(path):
    try:
        return {key: int(value) for key, value in
                (line.split() for line in path.read_text().splitlines() if line)}
    except (OSError, ValueError):
        return {}


def inheritable_fds():
    """Extra file descriptors inherited by the shell (such as <&3 or <&5)
    that must reach the re-executed bash process and not stay open here."""
    fds = []
    try:
        names = os.listdir('/proc/self/fd')
    except OSError:
        return fds
    for name in names:
        try:
            fd = int(name)
            if fd > 2 and os.get_inheritable(fd):
                fds.append(fd)
        except (ValueError, OSError):
            pass
    return fds


def main():
    policy = json.loads(Path(__file__).with_name('agent-tool-policy.json').read_text())
    own = Path('/proc/self/cgroup').read_text().strip().split('0::', 1)[1]
    prefix, managed, _ = own.partition('/app-t3code-agents.slice/')
    if not managed:
        raise ValueError('outside the managed agent budget')
    return run_tool(policy, Path('/sys/fs/cgroup' + prefix + managed), sys.argv[1:])


def run_tool(policy, root, argv):
    budget = memory_limit(policy, root)
    thermal = False
    # The launcher can be installed before the thermal helper and its policy.
    if 'hotC' in policy.get('heavy', {}):
        sys.path.insert(0, str(Path(__file__).parent))
        import heavy
        thermal = heavy.hot(policy['heavy'], Path(os.environ['XDG_RUNTIME_DIR']) / 'homelab-heavy',
                            Path('/sys/class/hwmon'))
    quota, jobs = cpu_limits(policy, len(os.sched_getaffinity(0)), agent_count(root), thermal)
    env = default_environment(os.environ, jobs)
    env.pop('BASH_ENV', None)
    env.pop('HOMELAB_HEAVY_ACTIVE', None)
    env.update(heavy_functions(policy.get('heavy', {}).get('names', [])))
    unit = 'homelab-tool-' + os.urandom(16).hex() + '.scope'
    inherited = inheritable_fds()
    child = subprocess.Popen([
        '/usr/bin/systemd-run', '--user', '--scope', '--quiet', '--collect',
        # Scope defaults to expanding ${VAR} in argv before exec, corrupting
        # shell parameter expansions like ${ZSH_VERSION-} or '${HOME}'.
        '--expand-environment=no',
        '--slice=app-t3code-agents.slice', '--unit=' + unit,
        # A per-tool MemoryHigh can leave a build stalled in reclaim for hours.
        '--property=MemoryMax=' + str(budget),
        '--property=CPUQuota=%d%%' % quota,
        '--property=MemorySwapMax=' + str(policy['swapMiB']) + 'M',
        '--property=OOMPolicy=stop', '--property=IOAccounting=yes',
        '--property=TimeoutStopSec=10s',
        '--', '/bin/bash', *argv], env=env, close_fds=False)
    if isinstance(child.pid, int):
        for fd in inherited:
            try:
                os.close(fd)
            except OSError:
                pass

    cancelled = None

    def cancel(signum, _frame):
        nonlocal cancelled
        cancelled = signum
        if subprocess.run(['/usr/bin/systemctl', '--user', 'stop', unit]).returncode:
            # systemd-run may still be setting up the scope.
            child.terminate()

    signal.signal(signal.SIGTERM, cancel)
    signal.signal(signal.SIGINT, cancel)
    code = child.wait()
    if cancelled:
        return 128 + cancelled
    if code in (137, -signal.SIGKILL):
        # A collected scope may already be gone. Never infer OOM from SIGKILL alone.
        events = read_events(root / unit / 'memory.events')
        tool = tool_name(argv)
        try:
            # homelab-heavy --memory may have raised it.
            budget = int((root / unit / 'memory.max').read_text())
        except (OSError, ValueError):
            pass
        message = oom_message(events, budget // MIB, tool)
        sys.stderr.write(message + '\n')
        record_oom(message.split(':', 1)[0], tool, budget // MIB)
    return 128 - code if code < 0 else code


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, ImportError, IndexError):
        print('AGENT_TOOL_REFUSED: cannot set up a bounded tool scope. Run homelab converge.', file=sys.stderr)
        sys.exit(75)
