"""Shell tool isolation, with synthetic cgroups unless explicitly opted in."""
import importlib.util
import io
import json
import os
from pathlib import Path
import signal
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import uuid

SOURCE = Path(__file__).parents[1]
SPEC = importlib.util.spec_from_file_location('agent_tool', SOURCE / 'agent-tool.py')
TOOL = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(TOOL)


class ToolScope(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.policy = json.loads((SOURCE / 'policy.json').read_text())['resourceSafety']['agentTool']

    def test_shell_uses_shared_memory_and_leaves_parallelism_to_the_build(self):
        # The new wrapper may run before the previous policy file is replaced.
        policy = dict(self.policy, memoryMiB=8192, heavy={'names': ['bun test']})
        for env in ({}, {'CARGO_BUILD_JOBS': '13', 'GRADLE_OPTS': '-Xmx2g'}):
            with patch.dict(os.environ, dict(env, BASH_ENV='hook'), clear=True), \
                 patch.object(TOOL, 'build_defaults'), patch.object(signal, 'signal'), patch.object(subprocess, 'Popen') as start:
                start.return_value.wait.return_value = 23
                argv = ['-lc', 'bun test']
                self.assertEqual(TOOL.run_tool(policy, self.root, argv), 23)
                args = start.call_args.args[0]
                self.assertIn('--expand-environment=no', args)
                self.assertIn('--slice=app-t3code-agents.slice', args)
                self.assertIn('--property=MemorySwapMax=%sM' % policy['swapMiB'], args)
                self.assertFalse(any(arg.startswith(('--property=MemoryMax=', '--property=MemoryHigh=')) for arg in args))
                self.assertEqual(args[-2:], argv)
                self.assertIs(start.call_args.kwargs['close_fds'], False)
                self.assertEqual(start.call_args.kwargs['env'], env)

    def test_recognizes_heavy_commands_in_shell_lists_and_pipelines(self):
        for command, expected in (
                ('bun test', 'test'),
                ('nice -n 10 pnpm --filter api exec tsx scripts/backend-contracts.ts', 'test'),
                ('pnpm exec playwright test', 'test'),
                ('pnpm install --frozen-lockfile', 'build'),
                ('cd "my project" && CI=1 /usr/bin/bun test src | tail', 'test'),
                ('env CI=1 pnpm exec tsx scripts/backend-contracts.ts', 'test'),
                ('timeout 60s node --import tsx scripts/backend-contracts.ts', 'test'),
                ('node --experimental-strip-types ./backend-contracts.ts', 'test'),
                ('node --test foo.js', 'test'),
                ('set -e\n# run tests\npython3 -m pytest', 'test'),
                ('(cargo test --lib)', 'test'),
                ('npm run build', 'build'), ('bun run typecheck', 'build'),
                ('./gradlew build', 'build'), ('go build ./...', 'build')):
            with self.subTest(command=command):
                self.assertEqual(TOOL.shell_job(['-O', 'extglob', '-lc', command, 'arg']), expected)

    def test_diagnostics_control_commands_and_explicit_reservations_stay_independent(self):
        for command in ('git status', 'ps aux | grep "bun test"', 'node -e "console.log(1)"',
                        'node control.js backend-contracts.ts', 'echo bun test', 'bun --version',
                        'cat <<EOF\nbun test\nEOF', 'homelab-admit --status', 'cargo test --help',
                        'cd repo && /usr/local/bin/homelab-admit --kind test -- bun test',
                        'homelab-admit -- bash -c "bun test"', 'systemctl --user stop build'):
            with self.subTest(command=command):
                self.assertIsNone(TOOL.shell_job(['-c', command, 'bun test']))
        self.assertIsNone(TOOL.shell_job(['script.sh']))

    def test_deferral_precedes_any_shell_side_effects_and_preserves_arguments_on_success(self):
        settings = json.loads((SOURCE / 'policy.json').read_text())['resourceSafety']['admission']
        policy = dict(self.policy, admission=settings)
        argv = ['-lc', 'touch private && bun test "$1"', '--', 'a b']
        with patch.object(TOOL, 'admit') as admit, patch.object(subprocess, 'Popen') as start, \
                patch.object(signal, 'signal'), patch('sys.stderr', new_callable=io.StringIO) as error:
            admit.return_value = 75
            self.assertEqual(TOOL.run_tool(policy, self.root, argv), 75)
            admit.assert_called_once_with(settings, 'test')
            admit.side_effect = OSError('private')
            self.assertEqual(TOOL.run_tool(policy, self.root, argv), 75)
            self.assertEqual(json.loads(error.getvalue()), {'event': 'ADMISSION_UNAVAILABLE'})
            start.assert_not_called()
            admit.side_effect = None
            admit.return_value = None
            start.return_value.wait.return_value = 23
            self.assertEqual(TOOL.run_tool(policy, self.root, argv), 23)
            self.assertEqual(start.call_args.args[0][-len(argv):], argv)
            admit.reset_mock()
            self.assertEqual(TOOL.run_tool(policy, self.root, ['-c', 'git diff']), 23)
            admit.assert_not_called()

    def test_installed_sibling_refuses_a_hot_worker_before_scope_creation(self):
        settings = json.loads((SOURCE / 'policy.json').read_text())['resourceSafety']['admission']
        settings['automatic']['waitSeconds'] = 0
        fixture = """
def runtime_directory():
    return Path(__file__).parent / 'runtime'

def capacity(**_):
    return dict(hostMiB=16384, cgroupMiB=None, cpus=8, diskMiB=8192, cpuMaxC=75,
                hostPSI=dict(io=0), cgroupPSI={}, hostIOAvg60=0, cgroupIOWindows=[], appSlice=None)
"""
        (self.root / 'admission.py').write_text((SOURCE / 'admission.py').read_text() + fixture)
        with patch.object(TOOL, '__file__', str(self.root / 'agent-tool.py')), \
                patch.object(subprocess, 'Popen') as start, patch('sys.stderr', new_callable=io.StringIO) as error:
            code = TOOL.run_tool(dict(self.policy, admission=settings), self.root, ['-c', 'bun test private'])
            self.assertEqual(code, 75)
            self.assertEqual(json.loads(error.getvalue()), dict(event='ADMISSION_DEFERRED', reasons=['cpuMaxC']))
            start.assert_not_called()

    def test_pressure_defaults_respect_explicit_parallelism_and_old_policies(self):
        marker = self.root / 'active'
        env = {'CARGO_BUILD_JOBS': '1'}
        TOOL.build_defaults(self.policy, env, marker)
        self.assertEqual(env, {'CARGO_BUILD_JOBS': '1'})
        marker.touch()
        TOOL.build_defaults({}, env, marker)
        self.assertEqual(env, {'CARGO_BUILD_JOBS': '1'})
        TOOL.build_defaults(self.policy, env, marker)
        self.assertEqual(env, dict(CARGO_BUILD_JOBS='1', CMAKE_BUILD_PARALLEL_LEVEL='2',
                                   TURBO_CONCURRENCY='2', RAYON_NUM_THREADS='2', GOMAXPROCS='2'))

    def test_the_record_of_kills_does_not_grow_without_end(self):
        with patch.dict(os.environ, {'XDG_STATE_HOME': str(self.root)}), patch.object(TOOL, 'OOM_LOG_BYTES', 400):
            for i in range(100):
                TOOL.record_oom('AGENT_TOOL_KILLED', str(i))
        lines = (self.root / 'personal/agent-oom.ndjson').read_text().splitlines()
        self.assertLess(len(lines), 12)
        self.assertEqual(json.loads(lines[-1])['tool'], '99')


@unittest.skipUnless(os.environ.get('HOMELAB_TEST_SYSTEMD') == '1', 'disposable systemd scopes only when opted in')
class ShellIsolation(unittest.TestCase):
    def fixture(self, directory, policy):
        root = Path(directory)
        (root / 'agent-tool.py').write_text((SOURCE / 'agent-tool.py').read_text())
        (root / 'agent-tool-policy.json').write_text(policy if isinstance(policy, str) else json.dumps(policy))
        hook = root / 'agent-tool.bash'
        hook.write_text((SOURCE / 'agent-tool.bash').read_text().replace('/usr/local/lib/personal-fleet-agent-tool/agent-tool.py', str(root / 'agent-tool.py')))
        return hook

    def test_shell_arguments_exit_status_cancellation_and_shared_memory(self):
        with tempfile.TemporaryDirectory() as directory:
            hook = self.fixture(directory, dict(swapMiB=0))
            unit = 't3code-codex-homelab-fixture-' + uuid.uuid4().hex + '.scope'
            # Cancelling one tool must leave the provider able to start another.
            script = r'''
import os, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
hook = Path(sys.argv[1])
env = dict(os.environ, BASH_ENV=str(hook), XDG_STATE_HOME=str(hook.parent))
def shell(command, *args):
    return subprocess.run(['/bin/bash', '-lc', command, *args], cwd=hook.parent, env=env, capture_output=True, timeout=15)

first = shell('cat /proc/self/cgroup; printf "%s\n" "$1"; exit 23', 'fixture', 'space $literal')
assert first.returncode == 23 and b'/homelab-tool-' in first.stdout and b'space $literal' in first.stdout, first
braced = shell("if [[ -z ${ZSH_VERSION-} ]]; then printf '%s|%s\\n' '${HOME}' \"${UNSET_VAR:-fallback}\"; fi")
assert braced.returncode == 0 and braced.stdout == b'${HOME}|fallback\n' and braced.stderr == b'', braced
r3, w3 = os.pipe()
r5, w5 = os.pipe()
r4, w4 = os.pipe()
os.write(w3, b'snap-ok\n')
os.close(w3)
os.write(w5, b'cmd-ok')
os.close(w5)
os.set_inheritable(r3, True)
os.set_inheritable(r5, True)
os.set_inheritable(w4, True)
fd_script = (
    f'IFS= builtin read -r -d "" c <&{r5}; exec {r5}<&-; '
    f's=$(cat <&{r3}); printf "done" >&{w4}; exec {w4}>&-; '
    'printf "%s:%s\n" "$s" "$c"'
)
proc = subprocess.Popen(['/bin/bash', '-O', 'extglob', '-c', fd_script, '--'],
                        cwd=hook.parent, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                        pass_fds=(r3, r5, w4))
os.close(r3)
os.close(r5)
os.close(w4)
with os.fdopen(r4, 'rb') as status_reader:
    status_bytes = status_reader.read()
fd_out, fd_err = proc.communicate(timeout=15)
assert proc.returncode == 0 and fd_out == b'snap-ok:cmd-ok\n' and fd_err == b'' and status_bytes == b'done', (
    proc.returncode, fd_out, fd_err, status_bytes
)
subprocess.run(['git', 'init', '-q', str(hook.parent)], check=True)
with subprocess.Popen(['/bin/bash', '-lc', 'cat /proc/self/cgroup; exec sleep 20'], env=env, stdout=subprocess.PIPE) as job:
    scope = job.stdout.readline()
    assert b'/homelab-tool-' in scope, scope
    with ThreadPoolExecutor(4) as pool:
        for result in pool.map(shell, ['git diff --check', 'pwd', 'printf ok', 'true']):
            assert result.returncode == 0, result
    assert job.poll() is None
    job.terminate()
    assert job.wait(timeout=10) == 143, job.returncode
memory = shell('cat /sys/fs/cgroup$(cut -c4- /proc/self/cgroup)/memory.max')
assert memory.returncode == 0 and memory.stdout.strip() == b'max', memory
quiet = shell('printf survived')
assert quiet.returncode == 0 and quiet.stdout == b'survived', quiet
'''
            result = subprocess.run(['/usr/bin/systemd-run', '--user', '--scope', '--quiet', '--collect',
                                     '--expand-environment=no',
                                     '--unit=' + unit, '--slice=app-t3code-agents.slice', '--',
                                     '/usr/bin/python3', '-c', script, str(hook)], text=True, capture_output=True, timeout=60)
            self.assertEqual(result.returncode, 0, result.stderr)

    def run_in(self, unit, slice_, hook, command='cat /proc/self/cgroup; printf ran'):
        env = dict(os.environ, BASH_ENV=str(hook))
        return subprocess.run(['/usr/bin/systemd-run', '--user', '--scope', '--quiet', '--collect', '--unit=' + unit,
                               '--slice=' + slice_, '--', '/bin/bash', '-lc', command],
                              env=env, text=True, capture_output=True, timeout=60)

    def test_terminals_and_shells_outside_the_agent_slice_run_unchanged(self):
        with tempfile.TemporaryDirectory() as directory:
            hook = self.fixture(directory, dict(swapMiB=0))
            for unit, slice_ in (('t3code-terminal-homelab-fixture-%s.scope', 'app-t3code-agents.slice'),
                                 ('homelab-fixture-%s.scope', 'app-homelab-fixture.slice')):
                result = self.run_in(unit % uuid.uuid4().hex, slice_, hook)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertTrue(result.stdout.endswith('ran'), result.stdout)
                self.assertNotIn('/homelab-tool-', result.stdout)
                self.assertEqual(result.stderr, '')

    def test_an_agent_command_is_refused_when_the_policy_is_invalid(self):
        with tempfile.TemporaryDirectory() as directory:
            hook = self.fixture(directory, '{not json')
            result = self.run_in('t3code-claude-homelab-fixture-%s.scope' % uuid.uuid4().hex,
                                 'app-t3code-agents.slice', hook, 'printf "%s" "$0"; exit 7')
            self.assertEqual(result.returncode, 75, result.stderr)
            self.assertNotIn('bash', result.stdout)
            self.assertIn('AGENT_TOOL_REFUSED', result.stderr)


class ReadableReason(unittest.TestCase):
    def test_the_tool_is_named_without_its_arguments(self):
        self.assertEqual(TOOL.tool_name(['-lc', '/usr/bin/tsc --noEmit -p secret-project']), 'tsc')
        self.assertEqual(TOOL.tool_name(['-lc', 'VALUE=private tsc']), 'the tool')
        self.assertEqual(TOOL.tool_name(['script.sh']), 'the tool')


    def test_a_kernel_kill_reports_what_to_do(self):
        message = TOOL.oom_message({'oom_kill': 1}, 'turbo')
        self.assertTrue(message.startswith('AGENT_TOOL_OOM_KILLED: the kernel killed turbo under memory pressure.'))
        self.assertIn('TURBO_CONCURRENCY', message)

    def test_a_kill_without_events_is_reported_without_claiming_a_cause(self):
        message = TOOL.oom_message({}, 'tsc')
        self.assertTrue(message.startswith('AGENT_TOOL_KILLED: tsc exited with status 137'))
        self.assertIn('If memory was the cause', message)

    def test_events_are_read_from_the_scope(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'memory.events'
            path.write_text('low 0\nhigh 12\nmax 3\noom 1\noom_kill 1\n')
            self.assertEqual(TOOL.read_events(path)['oom_kill'], 1)
            self.assertEqual(TOOL.read_events(Path(directory) / 'missing'), {})
