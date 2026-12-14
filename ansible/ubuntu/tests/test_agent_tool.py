"""Memory admission accounting: deterministic synthetic cgroups, no live jobs."""
from contextlib import redirect_stderr
import importlib.util
import io
import json
from unittest.mock import patch
from pathlib import Path
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location('agent_tool', Path(__file__).parents[1] / 'agent-tool.py')
TOOL = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(TOOL)


class Admission(unittest.TestCase):
    def test_working_sets_refuse_instead_of_shrinking_below_the_floor(self):
        policy = json.loads((Path(__file__).parents[1] / 'policy.json').read_text())['resourceSafety']['agentTool']
        for kind, capacity, minimum, maximum in [('inspection', 16384, 256, 1024), ('ordinary', 16384, 2048, 4096),
                                                 ('heavy', 16384, 4096, 6144), ('heavy', 49152, 4096, 8192),
                                                 ('heavy', 2048, 4096, 1024)]:
            unit = TOOL.MIB
            settings = TOOL.envelope(policy, capacity * unit, kind)
            requested, reserve = TOOL.limits(settings, capacity * unit)
            self.assertEqual(requested, maximum * unit)
            self.cap(self.group, capacity * unit, 0)
            for available in (minimum - 1, minimum, maximum):
                (self.proc / 'meminfo').write_text(f'MemAvailable: {(available + reserve // unit) * 1024} kB\n')
                with redirect_stderr(io.StringIO()):
                    granted = TOOL.admit(self.group, self.proc, settings, requested, reserve)
                self.assertEqual(granted, available * unit if minimum <= available <= maximum else 0)

    def test_large_caches_do_not_make_reclaim_unbounded(self):
        self.cap(self.group, 65536 * TOOL.MIB, 65536 * TOOL.MIB)
        self.stats(self.group, 48000)
        self.assertEqual(TOOL.available(self.group, self.proc, 0)[1].credit, 8192 * TOOL.MIB)

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.group = self.root / 'parent' / 'agents'
        self.group.mkdir(parents=True)
        self.proc = self.root / 'proc'
        self.proc.mkdir()
        (self.proc / 'meminfo').write_text('MemAvailable: 1000 kB\n')

    def cap(self, group, maximum, current):
        (group / 'memory.max').write_text(str(maximum))
        (group / 'memory.current').write_text(str(current))

    def test_smallest_ancestor_headroom_wins(self):
        self.cap(self.group, 900000, 100000)
        self.cap(self.group.parent, 500000, 400000)
        self.assertEqual(TOOL.available(self.group, self.proc, 0)[1].headroom, 100000)

    def test_unlimited_scope_retains_host_limit(self):
        self.cap(self.group, 'max', 900000)
        self.assertEqual(TOOL.available(self.group, self.proc, 0), (1024000, None))

    def test_exhausted_ancestor_cannot_grant_memory(self):
        self.cap(self.group, 100, 101)
        self.assertEqual(TOOL.available(self.group, self.proc, 0)[1].headroom, -1)

    def stats(self, group, inactive, dirty=0, writing=0):
        (group / 'memory.stat').write_text(
            f'inactive_file {inactive * TOOL.MIB}\nfile_dirty {dirty * TOOL.MIB}\n'
            f'file_writeback {writing * TOOL.MIB}\n')

    def decision(self, host, requested=4096):
        (self.proc / 'meminfo').write_text(f'MemAvailable: {host * 1024} kB\n')
        stderr = io.StringIO()
        reads = []
        read = Path.read_text

        def once(path):
            self.assertNotIn(path, reads)
            reads.append(path)
            return read(path)

        with redirect_stderr(stderr), patch.object(Path, 'read_text', once):
            result = TOOL.admit(self.group, self.proc, {}, requested * TOOL.MIB, 2048 * TOOL.MIB)
        return result // TOOL.MIB, stderr.getvalue()

    def test_credit_is_bounded_per_ancestor_and_never_added_to_host(self):
        m = TOOL.MIB
        self.cap(self.group, 16384*m, 15360*m)
        self.stats(self.group, 14000)
        self.cap(self.group.parent, 49152*m, 44032*m)
        self.stats(self.group.parent, 23552)
        self.assertEqual(self.decision(40960)[0], 3072)
        self.assertEqual(self.decision(40960, 2500), (2500, ''))
        self.assertEqual(self.decision(2200)[0], 0)
        self.cap(self.group.parent, 49152*m, 47104*m)
        self.stats(self.group.parent, 14000, 10000, 2000)
        self.assertEqual(self.decision(40960)[0], 1000)

    def test_missing_or_unusable_statistics_give_no_credit(self):
        self.cap(self.group, 8192*TOOL.MIB, 6144*TOOL.MIB)
        for data in (None, 'inactive_file 999999999', 'broken', 'inactive_file 999999999\n'
                     'file_dirty -1\nfile_writeback 0'):
            if data:
                (self.group / 'memory.stat').write_text(data)
            self.assertEqual(self.decision(8192)[0], 0)

    def test_live_cache_cannot_fund_another_grant_and_reports_use_one_snapshot(self):
        m = TOOL.MIB
        self.cap(self.group, 16384*m, 14336*m)
        self.stats(self.group, 4096)
        scope = self.group / 'homelab-tool-private.scope'
        scope.mkdir()
        self.cap(scope, 4096*m, 3072*m)
        (scope / 'cgroup.events').write_text('populated 1')
        self.stats(scope, 1024)
        detail = ('MiB: host_available=8192 ancestor_raw=2048 inactive_file=4096 credit=1536 '
                  'ancestor_headroom=3584 live_unused=1024 reserve=2048 minimum=256 grant=')
        self.assertEqual(self.decision(8192), (512, 'AGENT_TOOL_BUDGET: reduced memory cap to '
                         '512 MiB. Reduce build workers or retry later. ' + detail + '512\n'))
        self.stats(scope, 3072)
        refused = detail.replace('credit=1536', 'credit=512').replace('headroom=3584', 'headroom=2560')
        self.assertEqual(self.decision(8192), (0, 'AGENT_TOOL_REFUSED: insufficient unreserved memory. '
                         'Finish jobs or move work to another worker. ' + refused + '0\n'))
        (scope / 'memory.stat').unlink()
        self.assertEqual(self.decision(8192)[0], 0)

    def test_small_worker_scales_the_envelope(self):
        policy = dict(memoryMiB=4096, reserveMiB=2048, providerReserveMiB=1024)
        self.assertEqual(TOOL.limits(policy, 2048 * 1024 * 1024),
                         (1024 * 1024 * 1024, 512 * 1024 * 1024))

    def test_live_jobs_reserve_unused_hard_cap(self):
        for name, current, populated in [('a', 100, 1), ('b', 300, 1), ('c', 0, 0)]:
            group = self.group / ('homelab-tool-' + name + '.scope')
            group.mkdir()
            (group / 'memory.current').write_text(str(current))
            (group / 'memory.max').write_text('1000')
            (group / 'cgroup.events').write_text('populated ' + str(populated))
        self.assertEqual(TOOL.reserved(self.group, 1000), (1600, 400))

    def test_unrelated_provider_and_jobs_do_not_create_tool_reservations(self):
        (self.group / 't3code-codex-fixture.scope').mkdir()
        self.assertEqual(TOOL.reserved(self.group, 1000), (0, 0))

    def test_small_shell_can_run_when_full_build_reservation_does_not_fit(self):
        mib = 1024 * 1024
        self.assertEqual(TOOL.grant(256*mib, 4096*mib, 2048*mib, 3072*mib, 512*mib), 512*mib)

    def test_grant_preserves_full_cap_when_capacity_is_available(self):
        mib = 1024 * 1024
        self.assertEqual(TOOL.grant(256*mib, 4096*mib, 2048*mib, 8192*mib, 1024*mib), 4096*mib)

    def test_grant_refuses_when_minimum_cannot_fit_after_live_reservations(self):
        mib = 1024 * 1024
        self.assertEqual(TOOL.grant(256*mib, 4096*mib, 2048*mib, 3072*mib, 800*mib), 0)

    def test_smaller_configured_cap_remains_supported(self):
        mib = 1024 * 1024
        self.assertEqual(TOOL.grant(64*mib, 64*mib, 64*mib, 128*mib, 0), 64*mib)

    def test_admitted_jobs_cannot_spend_the_same_headroom_twice(self):
        mib = 1024 * 1024
        first = TOOL.grant(256*mib, 4096*mib, 2048*mib, 3072*mib, 0)
        self.assertEqual(first, 1024*mib)
        self.assertEqual(TOOL.grant(256*mib, 4096*mib, 2048*mib, 3072*mib, first), 0)


@unittest.skipUnless(__import__('os').environ.get('HOMELAB_TEST_SYSTEMD') == '1', 'disposable systemd scopes only when opted in')
class ShellIsolation(unittest.TestCase):
    def test_shell_arguments_exit_status_and_runaway_containment(self):
        import json
        import os
        import subprocess
        import uuid
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = Path(__file__).parents[1]
            (root / 'agent-tool.py').write_text((source / 'agent-tool.py').read_text())
            (root / 'agent-tool-policy.json').write_text(json.dumps(dict(memoryMiB=64, reserveMiB=64, swapMiB=0)))
            hook = root / 'agent-tool.bash'
            hook.write_text((source / 'agent-tool.bash').read_text().replace('/usr/local/lib/personal-fleet-agent-tool/agent-tool.py', str(root / 'agent-tool.py')))
            unit = 't3code-codex-homelab-fixture-' + uuid.uuid4().hex + '.scope'
            # The outer scope stands in for the provider. The inner Bash is
            # admitted exactly as a real Codex tool; its runaway must not kill
            # the outer process or the subsequent quiet command.
            script = '''
import json, os, subprocess, sys
hook = sys.argv[1]
env = dict(os.environ, BASH_ENV=hook)
first = subprocess.run(['/bin/bash', '-lc', 'cat /proc/self/cgroup; printf "%s\\n" "$1"; exit 23', 'fixture', 'space $literal'], env=env, text=True, capture_output=True)
assert first.returncode == 23, first
assert '/homelab-tool-' in first.stdout, first.stdout
assert 'space $literal' in first.stdout, first.stdout
hog = subprocess.run(['/bin/bash', '-lc', 'exec /usr/bin/python3 -c "x=bytearray(256*1024*1024)"'], env=env, capture_output=True)
assert hog.returncode != 0, hog
policy_path = __import__('pathlib').Path(hook).with_name('agent-tool-policy.json')
original = policy_path.read_text()
policy_path.write_text(json.dumps(dict(memoryMiB=1000000, minimumMemoryMiB=1000000, reserveMiB=1000000, providerReserveMiB=0, swapMiB=0)))
refused = subprocess.run(['/bin/bash', '-lc', 'printf must-not-run'], env=env, capture_output=True)
assert refused.returncode == 75 and b'AGENT_TOOL_REFUSED' in refused.stderr and b'must-not-run' not in refused.stdout, refused
policy_path.write_text(original)
quiet = subprocess.run(['/bin/bash', '-lc', 'printf survived'], env=env, capture_output=True)
assert quiet.returncode == 0 and quiet.stdout == b'survived', quiet
print(json.dumps(dict(shell_exit=first.returncode, runaway_exit=hog.returncode, admission_refused=refused.returncode, provider_survived=True)))
'''
            result = subprocess.run(['/usr/bin/systemd-run', '--user', '--scope', '--quiet', '--collect', '--unit=' + unit, '--slice=app-t3code-agents.slice', '--', '/usr/bin/python3', '-c', script, str(hook)], text=True, capture_output=True, timeout=60)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertTrue(json.loads(result.stdout)['provider_survived'])


@unittest.skipUnless(__import__('os').environ.get('HOMELAB_TEST_SYSTEMD') == '1', 'disposable systemd scopes only when opted in')
class HookReach(unittest.TestCase):
    """Only an agent's command is isolated; failed measurement refuses it."""

    def fixture(self, directory, policy):
        import json
        root = Path(directory)
        source = Path(__file__).parents[1]
        (root / 'agent-tool.py').write_text((source / 'agent-tool.py').read_text())
        (root / 'agent-tool-policy.json').write_text(policy if isinstance(policy, str) else json.dumps(policy))
        hook = root / 'agent-tool.bash'
        hook.write_text((source / 'agent-tool.bash').read_text().replace('/usr/local/lib/personal-fleet-agent-tool/agent-tool.py', str(root / 'agent-tool.py')))
        return hook

    def run_in(self, unit, slice_, hook, command='cat /proc/self/cgroup; printf ran'):
        import os
        import subprocess
        env = dict(os.environ, BASH_ENV=str(hook))
        return subprocess.run(['/usr/bin/systemd-run', '--user', '--scope', '--quiet', '--collect', '--unit=' + unit,
                               '--slice=' + slice_, '--', '/bin/bash', '-c', command],
                              env=env, text=True, capture_output=True, timeout=60)

    def test_terminals_and_shells_outside_the_agent_slice_run_unchanged(self):
        import uuid
        with tempfile.TemporaryDirectory() as directory:
            hook = self.fixture(directory, dict(memoryMiB=64, reserveMiB=64, swapMiB=0))
            for unit, slice_ in (('t3code-terminal-homelab-fixture-%s.scope', 'app-t3code-agents.slice'),
                                 ('homelab-fixture-%s.scope', 'app-homelab-fixture.slice')):
                result = self.run_in(unit % uuid.uuid4().hex, slice_, hook)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertTrue(result.stdout.endswith('ran'), result.stdout)
                self.assertNotIn('/homelab-tool-', result.stdout)
                self.assertEqual(result.stderr, '')

    def test_an_agent_command_is_refused_when_admission_cannot_be_measured(self):
        import uuid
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
        import os
        import subprocess
        env = {key: value for key, value in os.environ.items() if not key.startswith('BASH_FUNC_')}
        env.pop('BASH_ENV', None)
        env.update(TOOL.heavy_functions(['cargo build', 'cargo test']))
        result = subprocess.run(['/bin/bash', '-c', 'homelab-heavy() { echo "queued $*"; }; command() { echo "direct $*"; }; cargo test -q; cargo fmt'],
                                env=env, text=True, capture_output=True)
        self.assertEqual(result.stdout, 'queued cargo test -q\ndirect cargo fmt\n', result.stderr)

    def test_the_tool_is_named_without_its_arguments(self):
        self.assertEqual(TOOL.tool_name(['-lc', '/usr/bin/tsc --noEmit -p secret-project']), 'tsc')
        self.assertEqual(TOOL.tool_name(['script.sh']), 'the tool')


class ReadableReason(unittest.TestCase):
    def test_a_kernel_kill_names_the_cap_and_what_to_do(self):
        message = TOOL.oom_message(137, {'oom_kill': 1}, 4096, 'turbo')
        self.assertTrue(message.startswith('AGENT_TOOL_OOM_KILLED: turbo used more than its memory cap of 4096 MiB'))
        self.assertIn('TURBO_CONCURRENCY', message)

    def test_a_kill_without_events_is_reported_without_claiming_a_cause(self):
        message = TOOL.oom_message(-9, {}, 4096, 'tsc')
        self.assertTrue(message.startswith('AGENT_TOOL_KILLED: tsc ended with SIGKILL'))

    def test_other_exits_say_nothing(self):
        self.assertIsNone(TOOL.oom_message(1, {'oom_kill': 1}, 4096, 'tsc'))
        self.assertIsNone(TOOL.oom_message(0, {}, 4096, 'tsc'))

    def test_events_are_read_from_the_scope(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'memory.events'
            path.write_text('low 0\nhigh 12\nmax 3\noom 1\noom_kill 1\n')
            self.assertEqual(TOOL.read_events(path)['oom_kill'], 1)
            self.assertEqual(TOOL.read_events(Path(directory) / 'missing'), {})
