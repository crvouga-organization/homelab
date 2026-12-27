"""Agent cooling against fixture hwmon, PSI and cgroup files only."""
import importlib.util
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('guard', ROOT / 'pressure-guard.py')
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)
POLICY = json.loads((ROOT / 'policy.json').read_text())['resourceSafety']['pressureGuard']


class CoolingTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.tree = self.root / 'agents'
        self.tree.mkdir()
        self.limit = self.tree / 'cpu.max'
        self.limit.write_text('max 100000')
        self.target = self.root / 'target'
        self.sensor = self.root / 'hwmon0/temp1_input'
        self.sensor.parent.mkdir()
        (self.sensor.parent / 'name').write_text('k10temp')
        (self.root / 'pressure').mkdir()
        self.memory = self.root / 'pressure/memory'
        self.memory.write_text('full avg10=0')
        (self.root / 'pressure/io').write_text('full avg10=0')
        (self.tree / 'cpu.pressure').write_text('full avg10=0')
        self.args = SimpleNamespace(proc=self.root, agent_tree=self.tree, app_tree=None,
                                    marker=self.root / 'active', threshold=POLICY['threshold'],
                                    duration=POLICY['duration'], cpu_threshold=POLICY['cpuThreshold'],
                                    cooldown=POLICY['cooldown'], interval=POLICY['interval'])
        self.guard = guard.Guard(guard.Cooling(POLICY['cooling'], self.root))
        temperature = guard.cpu_temperature
        for mock in (patch.object(guard.os, 'sched_getaffinity', return_value=set(range(32))),
                     patch.object(guard, 'cpu_temperature', side_effect=lambda: temperature(self.root)),
                     patch.object(guard.subprocess, 'run', side_effect=self.systemctl),
                     patch('builtins.print')):
            mock.start()
            self.addCleanup(mock.stop)

    def systemctl(self, argv, **kwargs):
        self.assertEqual(kwargs['timeout'], 5)
        if argv == ['/usr/bin/systemctl', 'start', 'personal-fleet-agent-cooling.service']:
            guard.adjust(self.tree, self.root)
        else:
            self.assertEqual(argv, ['/usr/bin/systemctl', '--no-block', 'start',
                                    'personal-fleet-worktree-reaper.service'])
        return SimpleNamespace(returncode=0)

    def sample(self, second, temp=None):
        if temp is None:
            self.sensor.unlink(missing_ok=True)
        else:
            self.sensor.write_text(str(round(temp * 1000)))
        self.guard.sample(self.args, second)
        return self.limit.read_text()

    def test_heat_reacts_immediately_and_recovers_one_step_per_cool_minute(self):
        self.assertEqual(self.sample(0, 74.9), 'max 100000')
        self.assertEqual(self.sample(5, 75), '800000 100000')
        self.assertEqual(self.target.read_text(), '25')
        self.assertEqual(self.sample(9, 81.9), '800000 100000')
        self.assertEqual(self.sample(10, 82), '384000 100000')
        self.assertEqual(self.target.read_text(), '12')
        self.sample(15, 65)
        self.sample(70, 65.1)
        self.sample(75, 64)
        self.assertEqual(self.sample(135), '384000 100000')
        self.sample(140, 65)
        self.assertEqual(self.sample(195, 65), '384000 100000')
        self.assertEqual(self.sample(200, 65), '800000 100000')
        self.assertEqual(self.sample(260, 65), 'max 100000')
        self.assertFalse(self.target.exists())
        self.assertFalse(self.args.marker.exists())

    def test_heat_that_persists_despite_the_first_limit_escalates(self):
        self.assertEqual(self.sample(0, 75), '800000 100000')
        self.assertEqual(self.sample(55, 75), '800000 100000')
        self.assertEqual(self.sample(60, 75), '384000 100000')

    def test_sensorless_load_is_bounded_until_work_subsides(self):
        stat = self.tree / 'cpu.stat'
        for second in range(0, 40, 5):
            stat.write_text(f'usage_usec {second * 24000000}')
            self.sample(second)
        self.assertEqual(self.limit.read_text(), '800000 100000')
        for second in range(40, 110, 5):
            stat.write_text(f'usage_usec {35 * 24000000 + (second - 35) * 8000000}')
            self.assertEqual(self.sample(second), '800000 100000')
        self.sample(110)
        self.assertEqual(self.sample(170), 'max 100000')

    def test_cooling_intervenes_before_cleanup_at_moderate_stalls(self):
        self.memory.write_text('full avg10=25')
        self.sample(0)
        self.assertEqual(self.sample(30), '800000 100000')
        self.assertFalse(self.args.marker.exists())

    def test_sensorless_pressure_and_own_cpu_stalls_do_not_lock_in_the_cap(self):
        (self.tree / 'cpu.pressure').write_text('full avg10=80')
        self.sample(0)
        self.assertEqual(self.sample(25), 'max 100000')
        self.assertEqual(self.sample(30), '800000 100000')
        self.assertTrue(self.args.marker.exists())
        self.sample(35)
        self.assertEqual(self.sample(95), 'max 100000')
        self.assertFalse(self.args.marker.exists())

    def test_missing_psi_does_not_mask_heat_or_count_as_recovery(self):
        self.memory.unlink()
        self.assertEqual(self.sample(0, 90), '384000 100000')
        self.sample(5, 50)
        self.assertEqual(self.sample(65, 50), '384000 100000')

    def test_sustained_memory_stalls_with_no_valid_cpu_sensor(self):
        (self.sensor.parent / 'name').write_text('nvme')
        self.memory.write_text('full avg10=55')
        self.assertEqual(self.sample(0, 95), 'max 100000')
        self.assertEqual(self.sample(30, 95), '800000 100000')
        self.assertEqual(self.sample(90, 95), '800000 100000')

    def test_restore_on_stop_preserves_original_period_and_lower_external_limits(self):
        self.limit.write_text('300000 50000')
        self.assertEqual(self.sample(0, 80), '300000 50000')
        self.assertEqual(self.sample(5, 90), '192000 50000')
        self.target.unlink()
        guard.adjust(self.tree, self.root)
        self.assertEqual(self.limit.read_text(), '300000 50000')
        self.sample(10, 90)
        self.limit.write_text('100000 50000')
        self.target.unlink()
        guard.adjust(self.tree, self.root)
        self.assertEqual(self.limit.read_text(), '100000 50000')

    def test_recreated_slice_never_inherits_previous_ownership(self):
        self.sample(0, 80)
        self.tree.rename(self.root / 'departed')
        self.guard.sample(self.args, 5)
        self.tree.mkdir()
        self.limit.write_text('800000 100000')
        self.target.unlink()
        guard.adjust(self.tree, self.root)
        self.assertEqual(self.limit.read_text(), '800000 100000')
        self.limit.write_text('max 100000')
        self.assertEqual(self.sample(10, 80), '800000 100000')

    def test_failed_adjustment_is_retried_and_drift_repaired(self):
        with patch.object(guard.subprocess, 'run', side_effect=subprocess.TimeoutExpired('start', 5)):
            self.assertEqual(self.sample(0, 80), 'max 100000')
        self.assertEqual(self.sample(5, 80), '800000 100000')
        self.limit.write_text('max 100000')
        self.assertEqual(self.sample(10, 80), '800000 100000')
        self.limit.write_text('unreadable')
        self.assertEqual(self.sample(15, 80), 'unreadable')
