"""Shell tool isolation, with synthetic cgroups unless explicitly opted in."""
import importlib.util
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
        self.maximum = self.root / 'memory.max'
        self.maximum.write_text(str(40960 * TOOL.MIB))

    def test_idle_caps_cannot_block_or_shrink_other_shells(self):
        # 22 GiB free in the slice. Live scopes use 1 GiB of their 24 GiB
        # combined limits. Charging the unused 23 GiB used to refuse even Git.
        (self.root / 'memory.current').write_text(str(18432 * TOOL.MIB))
        for i, (cap, used) in enumerate([(8192, 512), (8192, 256), (4096, 256), (4096, 0)]):
            group = self.root / f'homelab-tool-{i}.scope'
            group.mkdir()
            (group / 'cgroup.events').write_text('populated 1\n')
            (group / 'memory.max').write_text(str(cap * TOOL.MIB))
            (group / 'memory.current').write_text(str(used * TOOL.MIB))
        # A worker upgrading from an earlier policy can still have heavy
        # tool names without the newer thermal thresholds or helper.
        policy = dict(self.policy, heavy={'names': ['bun test']})
        with patch.object(os, 'sched_getaffinity', return_value={0}, create=True), \
             patch.object(signal, 'signal'), patch.object(subprocess, 'Popen') as start, \
             patch.object(TOOL, 'read_events') as events:
            start.return_value.wait.return_value = 23
            for command in ('git diff --check', 'wc -l README.md', 'printf "bun test"', 'pnpm build'):
                argv = ['-lc', command]
                self.assertEqual(TOOL.run_tool(policy, self.root, argv), 23)
                args = start.call_args.args[0]
                self.assertIn('--expand-environment=no', args)
                self.assertIn('--property=MemoryMax=' + str(8192 * TOOL.MIB), args)
                self.assertIn('--slice=app-t3code-agents.slice', args)
                self.assertEqual(args[-2:], argv)
                self.assertIs(start.call_args.kwargs['close_fds'], False)
                self.assertNotIn('BASH_ENV', start.call_args.kwargs['env'])
            self.assertEqual(start.call_count, 4)
            events.assert_not_called()

    def test_small_slice_limits_each_tool_to_half_and_respects_a_lower_policy_cap(self):
        self.maximum.write_text(str(2048 * TOOL.MIB))
        self.assertEqual(TOOL.memory_limit(self.policy, self.root), 1024 * TOOL.MIB)
        self.assertEqual(TOOL.memory_limit({'memoryMiB': 64}, self.root), 64 * TOOL.MIB)

    def test_an_unbounded_or_invalid_slice_cannot_launch_a_tool(self):
        for value in ('max', '0', '-1', 'unreadable'):
            self.maximum.write_text(value)
            with self.assertRaises(ValueError):
                TOOL.memory_limit(self.policy, self.root)

    def test_the_record_of_kills_does_not_grow_without_end(self):
        with patch.dict(os.environ, {'XDG_STATE_HOME': str(self.root)}), patch.object(TOOL, 'OOM_LOG_BYTES', 400):
            for cap in range(100):
                TOOL.record_oom('AGENT_TOOL_KILLED', 'tsc', cap)
        lines = (self.root / 'personal/agent-oom.ndjson').read_text().splitlines()
        self.assertLess(len(lines), 12)
        self.assertEqual(json.loads(lines[-1])['capMiB'], 99)

    def test_parallelism_counts_agents_in_nested_slices_but_skips_tool_subtrees(self):
        for parent in ('', 'thread.slice', 'homelab-tool-1.scope'):
            (self.root / parent / 't3code-agent.scope').mkdir(parents=True)
        self.assertEqual(TOOL.agent_count(self.root), 2)


@unittest.skipUnless(os.environ.get('HOMELAB_TEST_SYSTEMD') == '1', 'disposable systemd scopes only when opted in')
class ShellIsolation(unittest.TestCase):
    def fixture(self, directory, policy):
        root = Path(directory)
        (root / 'agent-tool.py').write_text((SOURCE / 'agent-tool.py').read_text())
        (root / 'agent-tool-policy.json').write_text(policy if isinstance(policy, str) else json.dumps(policy))
        hook = root / 'agent-tool.bash'
        hook.write_text((SOURCE / 'agent-tool.bash').read_text().replace('/usr/local/lib/personal-fleet-agent-tool/agent-tool.py', str(root / 'agent-tool.py')))
        return hook

    def test_shell_arguments_exit_status_cancellation_and_runaway_containment(self):
        with tempfile.TemporaryDirectory() as directory:
            hook = self.fixture(directory, dict(memoryMiB=64, swapMiB=0))
            unit = 't3code-codex-homelab-fixture-' + uuid.uuid4().hex + '.scope'
            # The outer scope stands in for a shared provider. A tool hitting
            # its cap or being cancelled must leave it able to start another.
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
hog = shell('exec /usr/bin/python3 -c "x=bytearray(256*1024*1024)"')
assert hog.returncode == 137 and b'64 MiB' in hog.stderr and b'fewer parallel jobs' in hog.stderr, hog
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
            hook = self.fixture(directory, dict(memoryMiB=64, swapMiB=0))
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


class Limits(unittest.TestCase):
    """CPU and tool defaults scale with the worker; nothing else is assumed."""

    policy = {'agentCpu': {'toolPercentOfCores': 25}}

    def test_hot_scope_limits_cpu_and_build_parallelism(self):
        policy = dict(self.policy, heavy={'hotCpus': 2})
        self.assertEqual(TOOL.cpu_limits(policy, 32, 1, True), (200, 1))
        self.assertEqual(TOOL.cpu_limits(policy, 2, 1, True), (100, 1))

    def test_a_tool_takes_a_quarter_of_the_cores(self):
        self.assertEqual(TOOL.cpu_limits(self.policy, 32, 1), (800, 8))

    def test_jobs_are_shared_by_the_agents_that_run(self):
        self.assertEqual(TOOL.cpu_limits(self.policy, 32, 4), (800, 2))
        self.assertEqual(TOOL.cpu_limits(self.policy, 32, 100), (800, 1))

    def test_a_small_worker_keeps_one_cpu_and_one_job(self):
        self.assertEqual(TOOL.cpu_limits(self.policy, 2, 3), (100, 1))

    def test_defaults_never_replace_what_the_agent_set(self):
        env = TOOL.default_environment({'TURBO_CONCURRENCY': '9', 'GRADLE_OPTS': '-Dorg.gradle.workers.max=7'}, 2)
        self.assertEqual(env['TURBO_CONCURRENCY'], '9')
        self.assertEqual(env['GRADLE_OPTS'], '-Dorg.gradle.workers.max=7')

    def test_defaults_follow_the_job_count(self):
        env = TOOL.default_environment({'GRADLE_OPTS': '-Xmx1g'}, 3)
        self.assertEqual(env['TURBO_CONCURRENCY'], '3')
        self.assertEqual(env['GRADLE_OPTS'], '-Xmx1g -Dorg.gradle.workers.max=3')

    def test_heavy_tools_are_queued_through_exported_functions(self):
        functions = TOOL.heavy_functions(['gradle', 'bun test'])
        self.assertIn('homelab-heavy gradle "$@"', functions['BASH_FUNC_gradle%%'])
        self.assertIn('case "$1" in test) homelab-heavy bun "$@";; *) command bun "$@";; esac', functions['BASH_FUNC_bun%%'])

    def test_several_subcommands_of_one_tool_are_each_queued(self):
        functions = TOOL.heavy_functions(['cargo build', 'cargo test'])
        self.assertIn('case "$1" in build|test) homelab-heavy cargo "$@";; *) command cargo "$@";; esac', functions['BASH_FUNC_cargo%%'])

    def test_the_tool_alone_queues_all_of_it_whatever_the_order(self):
        for names in (['go test', 'go'], ['go', 'go test']):
            self.assertEqual(TOOL.heavy_functions(names)['BASH_FUNC_go%%'], '() {  homelab-heavy go "$@"\n}')

    def test_the_functions_queue_only_the_chosen_subcommands_in_bash(self):
        env = {key: value for key, value in os.environ.items() if not key.startswith('BASH_FUNC_')}
        env.pop('BASH_ENV', None)
        env.update(TOOL.heavy_functions(['cargo build', 'cargo test']))
        result = subprocess.run(['/bin/bash', '-c', 'homelab-heavy() { echo "queued $*"; }; command() { echo "direct $*"; }; cargo test -q; cargo fmt'],
                                env=env, text=True, capture_output=True)
        self.assertEqual(result.stdout, 'queued cargo test -q\ndirect cargo fmt\n', result.stderr)

    def test_the_tool_is_named_without_its_arguments(self):
        self.assertEqual(TOOL.tool_name(['-lc', '/usr/bin/tsc --noEmit -p secret-project']), 'tsc')
        self.assertEqual(TOOL.tool_name(['-lc', 'VALUE=private tsc']), 'the tool')
        self.assertEqual(TOOL.tool_name(['script.sh']), 'the tool')


class ReadableReason(unittest.TestCase):
    def test_a_kernel_kill_names_the_cap_and_what_to_do(self):
        message = TOOL.oom_message({'oom_kill': 1}, 4096, 'turbo')
        self.assertTrue(message.startswith('AGENT_TOOL_OOM_KILLED: the kernel killed turbo under memory pressure (scope cap 4096 MiB)'))
        self.assertIn('TURBO_CONCURRENCY', message)

    def test_a_kill_without_events_is_reported_without_claiming_a_cause(self):
        message = TOOL.oom_message({}, 4096, 'tsc')
        self.assertTrue(message.startswith('AGENT_TOOL_KILLED: tsc exited with status 137'))
        self.assertIn('If memory was the cause', message)

    def test_events_are_read_from_the_scope(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'memory.events'
            path.write_text('low 0\nhigh 12\nmax 3\noom 1\noom_kill 1\n')
            self.assertEqual(TOOL.read_events(path)['oom_kill'], 1)
            self.assertEqual(TOOL.read_events(Path(directory) / 'missing'), {})
