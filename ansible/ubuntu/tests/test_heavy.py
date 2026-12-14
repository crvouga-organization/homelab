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
    def test_commands_not_quoted_arguments_determine_the_queue(self):
        names = json.loads((Path(__file__).parents[1] / 'policy.json').read_text())['resourceSafety']['heavyTools']['names']
        for script in ('cd src && pnpm --filter @scope/web run build:browser', './gradlew assemble',
                       'node --import tsx scripts/run-e2e.mjs', 'pnpm -r --filter=app typecheck',
                       'npx expo export', 'bash -c "bun test"', 'env CI=1 npm run test:e2e',
                       'pnpm --filter web exec node scripts/run-e2e.mjs', 'node --test smoke.mjs',
                       'pwd\nnode ./node_modules/typescript/bin/tsc', 'pnpm exec playwright test',
                       '# check the app\npnpm --filter web build'):
            self.assertEqual(HEAVY.workload(['-lc', script], names), 'heavy', script)
        for script in ('git status', 'printf "pnpm build; gradle test"', 'echo "node run-e2e.js"', 'echo ";" gradle test'):
            self.assertEqual(HEAVY.workload(['-c', script], names), 'inspection')
        self.assertEqual(HEAVY.workload(['-c', 'node -e "console.log(\'build\')"'], names), 'ordinary')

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

    def test_unreadable_pressure_does_not_hold_anything(self):
        self.assertEqual(HEAVY.pressure(self.root / 'missing'), 0.0)


if __name__ == '__main__':
    unittest.main()
