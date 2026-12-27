#!/usr/bin/python3
"""Run each shell tool in its own scope under the shared agent slice."""
import importlib.util
import json
import re
import shlex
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


def job_kind(words):
    """Recognize command positions only. Never evaluate or rewrite shell input."""
    at = 0
    while at < len(words):
        program = os.path.basename(words[at])
        at += 1
        if re.match(r'^[a-zA-Z_]\w*=', words[at - 1]) or program in (
                'env', 'exec', 'command', 'time', 'then', 'do', 'if', 'else', '{', '!'):
            continue
        if program == 'nice':
            if words[at:at + 1] == ['-n']:
                at += 2
            continue
        if program == 'timeout' and at < len(words):
            at += 1
            continue
        break
    else:
        return None
    args = words[at:]
    if program == 'homelab-admit' and '--' in args:
        return 'explicit'
    if any(arg in ('--version', '--help', '-h') for arg in args):
        return None
    if program in ('pytest', 'jest', 'vitest', 'ctest'):
        return 'test'
    if program in ('make', 'ninja', 'tsc') or (program == 'cmake' and '--build' in args):
        return 'build'
    if program in ('pnpm', 'npm', 'npx', 'bunx', 'yarn'):
        while args and args[0] in ('--filter', '-F', '--dir', '-C', '--workspace', '-w'):
            args = args[2:]
        if args[:1] == ['exec']:
            args = args[1:]
    if program in ('pnpm', 'npm', 'npx', 'bunx', 'yarn') and args[:1] == ['tsx']:
        program, args = 'tsx', args[1:]
    if program in ('node', 'bun', 'tsx'):
        if '--test' in args:
            return 'test'
        options = iter(args)
        for arg in options:
            if arg in ('--import', '--loader', '--require', '-r'):
                next(options, None)
            elif arg in ('-e', '-p', '--eval', '--print'):
                break
            elif not arg.startswith('-') and arg != 'run':
                if re.search(r'(^|[./_-])(contracts?|tests?|spec)\.[cm]?[jt]sx?$', arg):
                    return 'test'
                break
    if program in ('python', 'python3') and args[:2] in (['-m', 'pytest'], ['-m', 'unittest']):
        return 'test'
    if program in ('bun', 'npm', 'pnpm', 'yarn', 'cargo', 'go', 'gradle', 'gradlew', 'turbo', 'nx', 'npx', 'bunx'):
        tasks = [arg for arg in args if not arg.startswith('-') and arg not in ('run', 'exec')]
        if tasks and tasks[0] in ('turbo', 'nx'):
            tasks.pop(0)
        if tasks:
            task = tasks[0].split(':')[0]
            if task in ('test', 'check', 'vitest', 'jest') or tasks[:2] == ['playwright', 'test']:
                return 'test'
            if task in ('build', 'assemble', 'typecheck', 'tsc', 'install', 'ci'):
                return 'build'
    return None


def shell_job(argv):
    command = next((argv[i + 1] for i, flag in enumerate(argv[:-1])
                    if re.fullmatch(r'-[a-zA-Z]*c[a-zA-Z]*', flag)), None)
    if not command:
        return None
    separators = ';&|()\n'
    lexer = shlex.shlex(command, posix=True, punctuation_chars=separators)
    lexer.whitespace = ' \t\r'
    lexer.whitespace_split = True
    lexer.commenters = ''
    words = []
    kind = None
    try:
        comment = False
        for token in lexer:
            if token.startswith('#'):
                comment = True
            if comment:
                if '\n' not in token:
                    continue
                comment = False
            if token.startswith('<<'):
                # Data in a here-document is not a command list.
                break
            if token and all(char in separators for char in token):
                match = job_kind(words)
                if match == 'explicit':
                    return None
                kind = kind or match
                words = []
            else:
                words.append(token)
    except ValueError:
        # Leave unsupported syntax to Bash.
        return None
    match = job_kind(words)
    return None if match == 'explicit' else kind or match


def admit(policy, kind):
    # Python -I excludes the script directory. Load only the installed sibling.
    spec = importlib.util.spec_from_file_location('admission', Path(__file__).with_name('admission.py'))
    admission = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(admission)
    return admission.admit_tool(policy, kind)


def run_tool(policy, root, argv):
    # Older installed policies lack automatic admission during a rolling upgrade.
    if 'automatic' in policy.get('admission', {}):
        kind = shell_job(argv)
        if kind:
            try:
                result = admit(policy['admission'], kind)
            except (OSError, ValueError, KeyError, ImportError, IndexError, TypeError, StopIteration, ArithmeticError):
                print('{"event":"ADMISSION_UNAVAILABLE"}', file=sys.stderr)
                return 75
            if result is not None:
                return result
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
