"""The heavy tool queue: slots follow the cores, a tool waits instead of
failing, and a worker under pressure admits nothing new."""
import importlib.util
import json
import os
from unittest.mock import patch
from pathlib import Path
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location('heavy', Path(__file__).parents[1] / 'heavy.py')
HEAVY = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(HEAVY)

POLICY = dict(coresPerSlot=8, pressureThreshold=60, maxWaitSeconds=5, reportEverySeconds=2)


class Clock:
    def __init__(self):
        self.now = 0

    def __call__(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds


class Queue(unittest.TestCase):
    def test_hot_queue_counts_high_slots_and_recovers_only_after_cooling(self):
        slots = self.root / 'slots'
        first = self.wait()[0]
        second = self.wait()[0]
        self.addCleanup(second.close)
        first.close()
        chip = self.root / 'hwmon0'
        chip.mkdir()
        (chip / 'name').write_text('k10temp')
        sensor = chip / 'temp1_input'
        sensor.write_text('88000')
        policy = dict(POLICY, hotC=88, coolC=82)
        def transition(seconds):
            self.clock.sleep(seconds)
            if self.clock.now == 1:
                sensor.unlink()
            else:
                sensor.write_text('85000' if self.clock.now == 2 else '82000')
        handle, waited = HEAVY.queue(policy, slots, self.proc, 32, 'expo', self.said.append,
                                     self.clock, transition, self.root)
        self.addCleanup(handle.close)
        self.assertEqual(waited, 3)
        self.assertTrue(self.said[0].startswith('HEAVY_HOT'))

    def test_timeout_does_not_launch_and_nested_commands_do_not_wait(self):
        with patch.object(Path, 'read_text', return_value=json.dumps({'heavy': POLICY})), \
             patch.object(os, 'sched_getaffinity', return_value={0}, create=True), \
             patch.object(HEAVY, 'queue', return_value=(None, 5)) as queue, \
             patch.object(HEAVY.subprocess, 'Popen') as launch, \
             patch.object(os, 'execv', side_effect=SystemExit) as execute, patch.dict(os.environ, {}, clear=False):
            os.environ.pop('HOMELAB_HEAVY_ACTIVE', None)
            self.assertEqual(HEAVY.main(['/bin/sh']), 75)
            launch.assert_not_called()
            os.environ['HOMELAB_HEAVY_ACTIVE'] = '1'
            with self.assertRaises(SystemExit):
                HEAVY.main(['/bin/sh'])
            execute.assert_called_once()
            queue.assert_called_once()

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.proc = self.root / 'proc'
        (self.proc / 'pressure').mkdir(parents=True)
        self.set_pressure(0, 0)
        self.said = []
        self.clock = Clock()

    def set_pressure(self, cpu, io):
        for kind, value in (('cpu', cpu), ('io', io)):
            (self.proc / 'pressure' / kind).write_text(
                'some avg10=%.2f avg60=0.00 avg300=0.00 total=0\n' % value)

    def wait(self, cpus=32):
        return HEAVY.queue(POLICY, self.root / 'slots', self.proc, cpus, 'gradle',
                           self.said.append, self.clock, self.clock.sleep)

    def test_slots_follow_the_cores(self):
        self.assertEqual([HEAVY.slot_count(POLICY, cpus) for cpus in (2, 8, 12, 32, 64)], [1, 1, 1, 4, 8])

    def test_a_free_slot_is_taken_without_waiting(self):
        handle, waited = self.wait()
        self.assertIsNotNone(handle)
        self.assertEqual((waited, self.said), (0, []))
        handle.close()

    def test_a_tool_waits_for_a_slot_and_says_so(self):
        held = [self.wait()[0] for _ in range(4)]
        handle, waited = self.wait()
        self.assertIsNone(handle)
        self.assertEqual(waited, 5)
        self.addCleanup(lambda: [lock.close() for lock in held[1:]])
        self.assertTrue(self.said[0].startswith('HEAVY_QUEUED: gradle waits for one of 4 slots (4 busy)'))
        self.assertTrue(any(line.startswith('HEAVY_WAITING') for line in self.said))
        self.assertTrue(self.said[-1].startswith('HEAVY_QUEUE_TIMEOUT'))
        held[0].close()
        handle, _ = self.wait()
        self.assertIsNotNone(handle)
        for lock in held[1:] + [handle]:
            lock.close()

    def test_a_released_slot_is_taken_by_the_next_tool(self):
        first = self.wait(8)[0]
        calls = []

        def release(seconds):
            calls.append(seconds)
            first.close()
            self.clock.now += seconds

        handle, waited = HEAVY.queue(POLICY, self.root / 'slots', self.proc, 8, 'tsc',
                                     self.said.append, self.clock, release)
        self.assertIsNotNone(handle)
        self.assertEqual(waited, 1)
        handle.close()

    def test_pressure_holds_new_jobs_although_a_slot_is_free(self):
        self.set_pressure(75, 0)
        handle, _ = self.wait()
        self.assertIsNone(handle)
        self.assertIn('the worker is under pressure', self.said[0])

    def test_io_pressure_holds_new_jobs_too(self):
        self.set_pressure(0, 61)
        self.assertGreater(HEAVY.pressure(self.proc), 60)
        self.assertIsNone(self.wait()[0])

    def test_pressure_from_work_that_does_not_queue_holds_a_job_for_a_bounded_time(self):
        self.set_pressure(98, 0)
        policy = dict(POLICY, maxPressureWaitSeconds=3)
        handle, waited = HEAVY.queue(policy, self.root / 'slots', self.proc, 8, 'release',
                                     self.said.append, self.clock, self.clock.sleep)
        self.assertEqual(waited, 3)
        self.addCleanup(handle.close)
        # The slot count still holds.
        self.assertIsNone(HEAVY.queue(policy, self.root / 'slots', self.proc, 8, 'tsc',
                                      self.said.append, self.clock, self.clock.sleep)[0])

    def test_a_job_does_not_pass_one_that_came_before_it(self):
        waiters = self.root / 'slots' / 'waiters'
        waiters.mkdir(parents=True)
        earlier = waiters / '00000000000000000001-1-a'
        with earlier.open('a') as lock:
            HEAVY.fcntl.flock(lock, HEAVY.fcntl.LOCK_EX)
            self.assertIsNone(self.wait()[0])
        # Its process ended without removing the ticket.
        handle, waited = self.wait()
        self.addCleanup(handle.close)
        self.assertEqual(waited, 0)
        self.assertEqual(list(waiters.iterdir()), [])

    def test_a_refused_command_keeps_its_place_and_says_how_often_it_was_refused(self):
        holder = self.wait(8)[0]
        now = [1000.0]
        tickets = []

        def again():
            def look(seconds):
                tickets.append(next((self.root / 'slots' / 'waiters').iterdir()).name[:20])
                self.clock.sleep(seconds)
            return HEAVY.queue(POLICY, self.root / 'slots', self.proc, 8, 'release', self.said.append,
                               self.clock, look, key='abc', now=lambda: now[0])[0]

        self.assertIsNone(again())
        self.assertNotIn('in a row', self.said[-1])
        now[0] += 60
        self.assertIsNone(again())
        self.assertIn('refused 2 times in a row', self.said[-1])
        self.assertEqual(len(set(tickets)), 1)
        now[0] += HEAVY.RETRY_SECONDS + 1
        self.assertIsNone(again())
        self.assertNotIn('in a row', self.said[-1])
        holder.close()
        handle = again()
        self.addCleanup(handle.close)
        self.assertEqual(list((self.root / 'slots' / 'refused').iterdir()), [])

    def test_a_watch_mode_takes_no_slot(self):
        policy = json.loads((Path(__file__).parents[1] / 'policy.json').read_text())['resourceSafety']['heavyTools']
        for command, expected in (('tsc --watch', True), ('/x/bin/tsc -p . -w', True), ('turbo run dev', True),
                                  ('tsc --noEmit', False), ('jest -w 4', False), ('turbo run build', False)):
            self.assertEqual(HEAVY.watches(policy, command.split()), expected, command)

    def scope(self, available, used, maximum):
        """A tool scope of 8 GiB under a slice, in a synthetic cgroup tree."""
        gib = 1024 ** 3
        root = self.root / 'cgroup'
        tool = root / 'app-t3code-agents.slice/homelab-tool-0a.scope'
        tool.mkdir(parents=True)
        (self.proc / 'self').mkdir()
        (self.proc / 'self/cgroup').write_text('0::/app-t3code-agents.slice/homelab-tool-0a.scope\n')
        (self.proc / 'meminfo').write_text('MemAvailable: %d kB\n' % (available * 1024 ** 2))
        (tool / 'memory.max').write_text(str(8 * gib))
        (tool / 'memory.current').write_text('0')
        (tool.parent / 'memory.high').write_text('max')
        (tool.parent / 'memory.max').write_text(str(maximum * gib))
        (tool.parent / 'memory.current').write_text(str(used * gib))
        # Page cache is given back on demand.
        (tool.parent / 'memory.stat').write_text('inactive_file %d\nactive_file 0\n' % (4 * gib))
        return root

    def test_a_named_job_gets_its_memory_only_while_the_worker_has_it(self):
        policy = {'namedMemoryMiB': {'large': 16384}}
        for available, used, raised in ((20, 24, True), (20, 34, False), (12, 24, False)):
            with self.subTest(available=available, used=used), patch.object(HEAVY.subprocess, 'run') as run:
                run.return_value.returncode = 0
                root = self.scope(available, used, 40)
                self.assertEqual(HEAVY.raise_memory(policy, 'large', self.said.append, root, self.proc), raised)
                self.assertEqual(run.call_count, int(raised))
                if raised:
                    self.assertEqual(run.call_args.args[0][-2:],
                                     ['homelab-tool-0a.scope', 'MemoryMax=%d' % (16 * 1024 ** 3)])
            HEAVY.shutil.rmtree(root)
            HEAVY.shutil.rmtree(self.proc / 'self')

    def test_a_job_outside_a_tool_scope_is_left_as_it_is(self):
        with patch.object(HEAVY.subprocess, 'run') as run:
            self.assertFalse(HEAVY.raise_memory({'namedMemoryMiB': {'large': 1}}, 'large', self.said.append,
                                                self.root, self.proc))
            run.assert_not_called()

    def test_unreadable_pressure_does_not_hold_anything(self):
        self.assertEqual(HEAVY.pressure(self.root / 'missing'), 0.0)


if __name__ == '__main__':
    unittest.main()
