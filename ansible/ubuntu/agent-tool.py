#!/usr/bin/python3
"""Run each shell tool in its own scope under the shared agent slice."""
import json
import os
import signal
from pathlib import Path
import subprocess
import sys
import time


def oom_message(events, tool):
    """Report a kernel OOM only when the scope has evidence for it."""
    if events.get('oom_kill', 0) > 0:
        return ('AGENT_TOOL_OOM_KILLED: the kernel killed %s under memory pressure. '
                'Start fewer parallel jobs (TURBO_CONCURRENCY, gradle --max-workers, bun test --concurrency) '
                'or move the work to a larger worker.'
                % tool)
    return ('AGENT_TOOL_KILLED: %s exited with status 137 (possible SIGKILL). '
            'If memory was the cause, start fewer parallel jobs and run it again.'
            % tool)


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


def record_oom(kind, tool):
    """Record the time, outcome and program name without arguments."""
    state = Path(os.environ.get('XDG_STATE_HOME') or Path.home() / '.local/state') / 'personal'
    try:
        state.mkdir(parents=True, exist_ok=True)
        path = state / 'agent-oom.ndjson'
        if path.exists() and path.stat().st_size > OOM_LOG_BYTES:
            # Keep the newer half; the check reads one day.
            kept = path.read_text().splitlines(keepends=True)
            path.write_text(''.join(kept[len(kept) // 2:]))
        with path.open('a') as log:
            log.write(json.dumps(dict(t=int(time.time()), kind=kind, tool=tool)) + '\n')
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


def build_defaults(policy, env, marker=Path('/run/personal-fleet-pressure-guard/active')):
    # Only new commands inherit these defaults. Explicit project settings win.
    if policy.get('pressureJobs') and marker.is_file():
        for key in ('CARGO_BUILD_JOBS', 'CMAKE_BUILD_PARALLEL_LEVEL', 'TURBO_CONCURRENCY',
                    'RAYON_NUM_THREADS', 'GOMAXPROCS'):
            env.setdefault(key, str(policy['pressureJobs']))


def run_tool(policy, root, argv):
    env = os.environ.copy()
    env.pop('BASH_ENV', None)
    build_defaults(policy, env)
    unit = 'homelab-tool-' + os.urandom(16).hex() + '.scope'
    inherited = inheritable_fds()
    child = subprocess.Popen([
        '/usr/bin/systemd-run', '--user', '--scope', '--quiet', '--collect',
        # Scope defaults to expanding ${VAR} in argv before exec, corrupting
        # shell parameter expansions like ${ZSH_VERSION-} or '${HOME}'.
        '--expand-environment=no',
        '--slice=app-t3code-agents.slice', '--unit=' + unit,
        # Memory is shared within the agent slice. Only swap is limited per tool.
        '--property=MemorySwapMax=' + str(policy['swapMiB']) + 'M',
        # Its own CPU share beside the other tools and agents; not a cap.
        '--property=CPUWeight=100',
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
        message = oom_message(events, tool)
        sys.stderr.write(message + '\n')
        record_oom(message.split(':', 1)[0], tool)
    return 128 - code if code < 0 else code


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, ImportError, IndexError):
        print('AGENT_TOOL_REFUSED: cannot set up a tool scope. Run homelab converge.', file=sys.stderr)
        sys.exit(75)
