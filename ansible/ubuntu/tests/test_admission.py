"""Real foreground exec and races, with disposable capacity and runtime data."""
import importlib.util
import json
import os
from pathlib import Path
import select
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).parents[1]
SPEC = importlib.util.spec_from_file_location('admission', SOURCE / 'admission.py')
A = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(A)
POLICY = json.loads((SOURCE / 'policy.json').read_text())['resourceSafety']['admission']
DEMAND = dict(cpus=1, memoryMiB=2048, diskMiB=1)
SAMPLE = dict(hostMiB=3072, cgroupMiB=16384, cpus=4, diskMiB=8192,
              appSlice=None, hostIOAvg60=0, cgroupIOWindows=[],
              hostPSI=dict(cpu=80, memory=0, io=0), cgroupPSI=dict(cpu=4, memory=0, io=0))


@unittest.skipUnless(sys.platform == 'linux', 'Linux worker')
class Admission(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.directory = self.root / 'runtime'
        # The worker these tests run on may be warm itself.
        self.enterContext(patch.object(A, 'longevity_status', return_value={}))

    def launch(self, wait=0, sample=SAMPLE):
        # Each project has a separate cwd. Hold the winner open until released.
        cwd = Path(tempfile.mkdtemp(dir=self.root))
        script = """
import sys, json
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import admission
admission.capacity = lambda **_: json.loads(sys.argv[2])
print('ready', flush=True)
input()
sys.exit(admission.main(sys.argv[5:], json.loads(sys.argv[3]), Path(sys.argv[4])))
"""
        command = "import os; print('running', flush=True); input(); os._exit(23)"
        child = subprocess.Popen([sys.executable, '-IBc', script, str(SOURCE), json.dumps(sample),
                                  json.dumps(POLICY), str(self.directory), '--wait', str(wait),
                                  '--kind', 'test', '--', sys.executable, '-IBc', command, 'private'],
                                 cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                 stderr=subprocess.PIPE, text=True)
        self.addCleanup(child.communicate, timeout=5)
        self.assertEqual(self.line(child), 'ready')
        return child

    def line(self, child):
        self.assertTrue(select.select([child.stdout], [], [], 5)[0])
        return child.stdout.readline().strip()

    def release(self, child):
        child.stdin.write('\n')
        child.stdin.flush()

    def test_two_projects_race_then_a_waiter_recovers_after_abrupt_exit(self):
        contenders = [self.launch(), self.launch()]
        for child in contenders:
            self.release(child)
        outcomes = [self.line(child) for child in contenders]
        self.assertCountEqual(outcomes, ['running', ''])
        winner = contenders[outcomes.index('running')]
        loser = contenders[outcomes.index('')]
        self.assertEqual(loser.wait(timeout=5), 75)
        self.assertNotIn('private', loser.stderr.read())
        waiter = self.launch(wait=4)
        self.release(waiter)
        until = time.monotonic() + 3
        while time.monotonic() < until:
            jobs = A.live(self.directory / 'jobs')
            if len(jobs) == 2:
                break
            time.sleep(0.02)
        self.assertEqual([(j['pid'], j['waiting']) for j in jobs],
                         [(winner.pid, False), (waiter.pid, True)])
        self.assertNotIn('private', (self.directory / 'jobs').read_text())
        self.release(winner)
        self.assertEqual(winner.wait(timeout=5), 23)
        self.assertEqual(self.line(waiter), 'running')
        self.release(waiter)
        self.assertEqual(waiter.wait(timeout=5), 23)
        self.assertEqual(A.live(self.directory / 'jobs'), [])

    def test_automatic_jobs_share_explicit_reservations_and_bound_large_workers(self):
        policy = dict(POLICY, automatic=dict(POLICY['automatic'], waitSeconds=0))
        sample = dict(SAMPLE, cpus=32, hostMiB=16384)
        with patch.object(A, 'runtime_directory', return_value=self.directory), \
                patch.object(A, 'capacity', return_value=sample):
            first, second = self.launch(sample=sample), self.launch(sample=sample)
            for child, slots in ((first, 1), (second, 0)):
                self.release(child)
                self.assertEqual(self.line(child), 'running')
                status = A.attempt(self.directory, policy, DEMAND, 'test', True, 0)
                self.assertEqual(status['automaticSlots'], slots)
            self.assertEqual(A.admit_tool(policy, 'test'), 75)
            self.release(second)
            self.assertEqual(second.wait(timeout=5), 23)
            sample['cpus'] = 3
            self.assertEqual(A.admit_tool(policy, 'test'), 75)
            self.release(first)
            self.assertEqual(first.wait(timeout=5), 23)
            self.assertIsNone(A.admit_tool(policy, 'test'))
            job, = A.live(self.directory / 'jobs')
            self.assertEqual((job['pid'], job['kind'], job['cpus'], job['memoryMiB']),
                             (os.getpid(), 'test', 3, 4096))
            self.assertIn('cpus', A.attempt(self.directory, policy, DEMAND, 'build', True, 0)['reasons'])

    def test_only_valid_cpu_temperatures_block_work(self):
        chip = self.root / 'hwmon0'
        chip.mkdir()
        (chip / 'name').write_text('nvme')
        (chip / 'temp1_input').write_text('99000')
        self.assertIsNone(A.cpu_temperature(self.root))
        (chip / 'name').write_text('k10temp')
        for i, value in enumerate(('invalid', '35000', '75000', '255000')):
            (chip / f'temp{i}_input').write_text(value)
        sample = dict(SAMPLE, cpuMaxC=A.cpu_temperature(self.root))
        self.assertEqual(sample['cpuMaxC'], 75)
        self.assertEqual(A.report(POLICY, sample, [], DEMAND)['reasons'], ['cpuMaxC'])
        self.assertEqual(A.report(POLICY, dict(sample, cpuMaxC=74.9), [], DEMAND)['reasons'], [])

    def test_reused_pid_and_partial_update_do_not_consume_capacity(self):
        self.directory.mkdir(mode=0o700)
        pid = os.getpid()
        row = dict(pid=pid, start=A.process(pid)['start'] - 1, kind='build', waiting=False, **DEMAND)
        path = self.directory / 'jobs'
        path.write_text(json.dumps([row]))
        (self.directory / 'pending').write_text('[')
        with patch.object(A, 'capacity', return_value=SAMPLE):
            self.assertEqual(A.attempt(self.directory, POLICY, DEMAND, 'test', True, 0)['jobs'], [])
            self.assertEqual(json.loads(path.read_text()), [row])
            self.assertEqual(A.attempt(self.directory, POLICY, DEMAND, 'test', False, 0)['reasons'], [])
        self.assertEqual([job['kind'] for job in A.live(path)], ['test'])

    def test_pressure_queue_limit_and_timeout(self):
        hot = dict(SAMPLE, cgroupPSI=dict(cpu=20, memory=23, io=30))
        with patch.object(A, 'capacity', return_value=hot):
            result = A.attempt(self.directory, POLICY, DEMAND, 'build', True, 0)
            self.assertFalse(self.directory.exists())
            self.assertEqual(result['reasons'], ['cgroupPSI.memory', 'cgroupPSI.io'])
            full = A.attempt(self.directory, dict(POLICY, maxWaiting=0), DEMAND, 'test', False, 1)
            self.assertEqual(full['reasons'], ['queueFull'])
            with patch.object(A.time, 'monotonic', side_effect=[0, 0, 1]), \
                    patch.object(A.time, 'sleep') as sleep, patch.object(A.os, 'execvp') as launch:
                self.assertEqual(A.main(['--wait', '1', '--', 'private'], POLICY, self.directory), 75)
                sleep.assert_called_once()
                launch.assert_not_called()

    def test_parallel_jobs_share_cpu_and_scratch_even_with_memory_to_spare(self):
        sample = dict(SAMPLE, hostMiB=16384, cpus=2)
        running = dict(DEMAND, waiting=False, diskMiB=4096)
        self.assertEqual(A.report(POLICY, sample, [running], dict(DEMAND, diskMiB=0))['reasons'], [])
        self.assertEqual(A.report(POLICY, sample, [running], dict(DEMAND, cpus=2))['reasons'],
                         ['cpus', 'diskMiB'])
        sample['diskMiB'] = 4095
        self.assertEqual(A.report(POLICY, sample, [], dict(DEMAND, diskMiB=0))['reasons'], ['diskMiB'])

    def test_parent_reclaim_quota_and_pressure_bound_an_unlimited_leaf(self):
        root = self.root / 'groups'
        (root / 'parent/job').mkdir(parents=True)
        (self.root / 'self').mkdir()
        (self.root / 'self/cgroup').write_text('0::/parent/job')
        (self.root / 'meminfo').write_text('MemAvailable: 8388608 kB')
        (self.root / 'pressure').mkdir()
        for key in ('cpu', 'memory', 'io'):
            (self.root / 'pressure' / key).write_text('some avg10=1.00 avg60=0')
        for unit in (root / 'parent', root / 'parent/job'):
            (unit / 'memory.high').write_text('max')
            (unit / 'memory.max').write_text('max')
            (unit / 'memory.current').write_text(str(1024 * A.MIB))
            (unit / 'memory.stat').write_text('active_file 0\ninactive_file 0\nslab_reclaimable 0')
            (unit / 'cpu.max').write_text('max 100000')
            for key in ('cpu', 'memory', 'io'):
                (unit / (key + '.pressure')).write_text('some avg10=7 avg60=0\nfull avg10=2')
        (root / 'parent/memory.high').write_text(str(3072 * A.MIB))
        (root / 'parent/memory.max').write_text(str(4096 * A.MIB))
        (root / 'parent/cpu.max').write_text('100000 100000')
        (root / 'parent/io.pressure').write_text('some avg10=32 avg60=0')
        sample = A.capacity(self.root, root, self.root / 'hwmon')
        self.assertEqual((sample['cpus'], sample['cgroupMiB']), (1, 2048))
        self.assertEqual(sample['cgroupPSI'], dict(cpu=2, memory=7, io=32))
        self.assertEqual(A.report(POLICY, sample, [], DEMAND)['reasons'], ['memoryMiB', 'cgroupPSI.io'])
        (root / 'parent/io.pressure').write_text('some avg10=nan avg60=0')
        with self.assertRaises(ValueError):
            A.capacity(self.root, root, self.root / 'hwmon')

    def test_slowed_agents_hold_back_only_jobs_under_their_limit_and_never_the_only_one(self):
        # Read on a worker with 32 CPUs on 2026-12-28. It kept its agents at 8
        # while it was warm, and they stalled 53% of the time. So did every
        # cgroup above them, up to the one they share with a login over SSH.
        root = self.root / 'groups'
        for unit, limit, stall in (('user.slice', 'max', 53), ('user.slice/session-1.scope', 'max', 0),
                                   ('user.slice/agents.slice', '800000', 53),
                                   ('user.slice/agents.slice/tool.scope', 'max', 35)):
            (root / unit).mkdir(parents=True)
            for name, text in (('memory.high', 'max'), ('memory.max', 'max'), ('memory.current', '0'),
                               ('memory.stat', 'active_file 0\ninactive_file 0\nslab_reclaimable 0'),
                               ('cpu.max', limit + ' 100000'), ('cpu.pressure', f'some avg10=90\nfull avg10={stall}'),
                               ('memory.pressure', 'some avg10=0'), ('io.pressure', 'some avg10=0 avg60=0')):
                (root / unit / name).write_text(text)
        (self.root / 'meminfo').write_text('MemAvailable: 8388608 kB')
        (self.root / 'self').mkdir()
        (self.root / 'pressure').mkdir()
        for key in ('cpu', 'memory', 'io'):
            (self.root / 'pressure' / key).write_text('some avg10=1 avg60=1')

        def reasons(place, running):
            (self.root / 'self/cgroup').write_text('0::/user.slice/' + place)
            sample = dict(A.capacity(self.root, root, self.root / 'hwmon'), diskMiB=8192)
            jobs = [dict(waiting=False, cpus=0, memoryMiB=0, diskMiB=0)] * running
            return A.report(POLICY, sample, jobs, DEMAND)['reasons']

        self.assertEqual(reasons('session-1.scope', running=1), [])
        self.assertEqual(reasons('agents.slice/tool.scope', running=1), ['cgroupPSI.cpu'])
        self.assertEqual(reasons('agents.slice/tool.scope', running=0), [])

    def test_ssh_job_protects_sibling_app_slice_and_recovers_despite_old_events(self):
        uid = os.getuid()
        root = self.root / 'groups'
        app = root / 'user.slice' / f'user-{uid}.slice' / f'user@{uid}.service' / 'app.slice'
        app.mkdir(parents=True)
        (self.root / 'self').mkdir()
        (self.root / 'self/cgroup').write_text('0::/')
        (self.root / 'meminfo').write_text('MemAvailable: 8388608 kB')
        (self.root / 'pressure').mkdir()
        for key in ('cpu', 'memory', 'io'):
            (self.root / 'pressure' / key).write_text('some avg10=1 avg60=1')
        (app / 'memory.current').write_text(str(4096 * A.MIB))
        (app / 'memory.high').write_text(str(4096 * A.MIB))
        (app / 'memory.events.local').write_text('high 123')
        (app / 'memory.stat').write_text(
            'active_file 0\ninactive_file 0\nslab_reclaimable 0\nworkingset_refault_file 456')
        (app / 'memory.pressure').write_text('some avg10=0')
        (app / 'io.pressure').write_text('some avg10=2 avg60=90')

        def reasons():
            sample = dict(A.capacity(self.root, root, self.root / 'hwmon'), diskMiB=8192)
            return A.report(POLICY, sample, [], DEMAND)['reasons']

        self.assertEqual(reasons(), ['appSlice.memoryHigh'])
        # At its limit with cache alone: the kernel frees that for the next job.
        (app / 'memory.stat').write_text(f'active_file {512 * A.MIB}\ninactive_file {1024 * A.MIB}\n'
                                         f'slab_reclaimable {256 * A.MIB}\nworkingset_refault_file 456')
        self.assertEqual(reasons(), [])
        (app / 'memory.high').write_text('max')
        (app / 'memory.pressure').write_text('some avg10=20')
        (app / 'io.pressure').write_text('some avg10=10 avg60=20')
        self.assertEqual(reasons(), ['appSlice.memory', 'appSlice.io'])
        (app / 'memory.pressure').write_text('some avg10=0')
        (app / 'io.pressure').write_text('some avg10=9 avg60=50')
        self.assertEqual(reasons(), [])
        status = A.app_slice(root)
        self.assertEqual((status['highEvents'], status['refaultFilePages']), (123, 456))
        (app / 'io.pressure').write_text('some avg10=0 avg60=nan')
        with self.assertRaises(ValueError):
            A.capacity(self.root, root, self.root / 'hwmon')

    def test_file_cache_is_free_memory_for_the_next_job(self):
        # Read on a worker of 31 GiB on 2026-12-28: memory.current said 16.0 of
        # 24.9 GiB, of which programs held 2.2 GiB. The rest was cache.
        unit = self.root / 'app.slice'
        unit.mkdir()
        gib = 1024 * A.MIB
        (unit / 'memory.current').write_text(str(16 * gib))
        (unit / 'memory.high').write_text(str(25 * gib))
        (unit / 'memory.max').write_text('max')

        def headroom(**stat):
            stat = dict(active_file=0, inactive_file=0, slab_reclaimable=0) | stat
            (unit / 'memory.stat').write_text('\n'.join(f'{key} {value}' for key, value in stat.items()))
            return A.headroom(unit)

        cache = dict(active_file=1 * gib, inactive_file=12 * gib, slab_reclaimable=1 * gib)
        self.assertEqual(headroom(anon=2 * gib, **cache), 23 * 1024)
        # Programs that hold the memory themselves still leave only the rest.
        self.assertEqual(headroom(anon=16 * gib), 9 * 1024)
        # Shared memory counts as a file in memory.stat's "file", yet nothing
        # can be dropped from it: it must not be taken for cache.
        self.assertEqual(headroom(anon=2 * gib, file=14 * gib, shmem=14 * gib), 9 * 1024)
        # A counter read a moment later than the total never yields less than 0 used.
        self.assertEqual(headroom(inactive_file=17 * gib), 25 * 1024)

    def test_a_job_takes_room_only_from_the_limits_it_runs_under(self):
        # Read on a worker of 31 GiB on 2026-12-28: a job of 6272 MiB in another
        # session left every agent 573 MiB of its own limit. 20 GiB were available.
        gib = 1024 * A.MIB
        root, mine = self.root / 'groups', '/agents.slice/mine.scope'
        for unit, high in (('agents.slice', 22 * gib), (mine[1:], 8 * gib)):
            (root / unit).mkdir(parents=True)
            for name, text in (('memory.high', str(high)), ('memory.max', 'max'), ('memory.current', '0'),
                               ('memory.stat', 'active_file 0\ninactive_file 0\nslab_reclaimable 0'),
                               ('cpu.max', 'max 100000')):
                (root / unit / name).write_text(text)
            for key in ('cpu', 'memory', 'io'):
                (root / unit / (key + '.pressure')).write_text('some avg10=0 avg60=0\nfull avg10=0')
        (self.root / 'meminfo').write_text(f'MemAvailable: {20 * 1024 * 1024} kB')
        (self.root / 'pressure').mkdir()
        for key in ('cpu', 'memory', 'io'):
            (self.root / 'pressure' / key).write_text('some avg10=0 avg60=0')
        for pid, place in dict(self=mine, session='/session-1.scope', sibling='/agents.slice/other.scope',
                               inside=mine, namesake=mine + 'b', gone=None).items():
            (self.root / pid).mkdir()
            if place:
                (self.root / pid / 'cgroup').write_text('0::' + place)

        def left(*pids, waiting=False):
            jobs = [dict(pid=pid, waiting=waiting, cpus=1, memoryMiB=6272, diskMiB=0) for pid in pids]
            sample = dict(A.capacity(self.root, root, self.root / 'hwmon', jobs), diskMiB=8192)
            return sample['cgroupMiB'], A.report(POLICY, sample, jobs, DEMAND)['available']['memoryMiB']

        reserve = POLICY['reserveMiB']
        self.assertEqual(left(), (8192, 8192 - reserve))
        # Jobs elsewhere leave my own limit alone, and the host stays guarded.
        self.assertEqual(left('session'), (8192, 8192 - reserve))
        self.assertEqual(left('session', 'sibling'), (8192, 20 * 1024 - 2 * 6272 - reserve))
        self.assertEqual(left('namesake'), (8192, 8192 - reserve))
        # Siblings share the slice above us; a job in my own scope shares both.
        self.assertEqual(left('sibling', 'sibling', 'sibling'), (22 * 1024 - 3 * 6272, 20 * 1024 - 3 * 6272 - reserve))
        self.assertEqual(left('inside'), (8192 - 6272, 8192 - 6272 - reserve))
        self.assertEqual(left('inside', waiting=True), (8192, 8192 - reserve))
        # Better one refusal too many than a job counted nowhere.
        self.assertEqual(left('gone')[0], 8192 - 6272)

    def test_sustained_io_requires_both_windows_on_one_scope(self):
        sample = dict(SAMPLE, hostPSI=dict(SAMPLE['hostPSI'], io=15), hostIOAvg60=20,
                      cgroupIOWindows=[(12, 1), (0, 80)], cgroupPSI=dict(SAMPLE['cgroupPSI'], io=12))
        self.assertEqual(A.report(POLICY, sample, [], DEMAND)['reasons'], ['hostPSI.io'])
        sample['hostIOAvg60'] = 19
        sample['cgroupIOWindows'].append((10, 20))
        self.assertEqual(A.report(POLICY, sample, [], DEMAND)['reasons'], ['cgroupPSI.io'])
