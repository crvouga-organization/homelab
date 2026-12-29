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
        temperature, fans = guard.cpu_temperature, guard.fans_at_rest
        for mock in (patch.object(guard.os, 'sched_getaffinity', return_value=set(range(32))),
                     patch.object(guard, 'cpu_temperature', side_effect=lambda: temperature(self.root)),
                     patch.object(guard, 'fans_at_rest', side_effect=lambda: fans(self.root)),
                     patch.object(guard, 'longevity_status', return_value={}),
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

    def levels(self, **levels):
        guard.longevity_status.return_value = {'levels': levels}

    def test_drive_heat_reduces_agent_quota_even_without_cpu_sensor(self):
        self.levels(drive=2)
        self.assertEqual(self.sample(0), '384000 100000')

    def test_a_warm_drive_takes_one_step_for_as_long_as_it_is_warm(self):
        # Measured: a drive at 57 °C kept the agents of a worker at 12% for
        # hours. It cools far slower than a CPU.
        self.levels(drive=1, dimm=1)
        self.assertEqual({self.sample(second, 60) for second in range(0, 7200, 5)}, {'800000 100000'})
        self.levels()
        self.assertEqual({self.sample(second, 60) for second in range(7265, 7300, 5)}, {'max 100000'})

    def test_beside_a_warm_drive_the_cpu_takes_and_returns_its_own_step(self):
        self.levels(drive=1)
        self.assertEqual(self.sample(0, 76), '800000 100000')
        self.assertEqual(self.sample(60, 76), '384000 100000')
        self.sample(65, 60)
        self.assertEqual(self.sample(120, 60), '384000 100000')
        self.assertEqual({self.sample(second, 60) for second in range(125, 3600, 5)}, {'800000 100000'})

    def test_a_drive_at_its_limit_takes_both_steps_until_it_is_only_warm(self):
        self.levels(drive=2)
        self.assertEqual({self.sample(second, 60) for second in range(0, 3600, 5)}, {'384000 100000'})
        self.levels(drive=1)
        self.sample(3600, 60)
        self.assertEqual(self.sample(3655, 60), '384000 100000')
        self.assertEqual({self.sample(second, 60) for second in range(3660, 7200, 5)}, {'800000 100000'})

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

    def test_a_worker_that_idles_warm_is_released_after_ten_minutes_below_the_hot_line(self):
        # Measured: a worker in a warm room idled between 69.5 and 73.9 °C and
        # kept its agents at 12% for ten hours, waiting for 65 °C.
        self.assertEqual(self.sample(0, 82), '384000 100000')
        for second in range(5, 605, 5):
            self.assertEqual(self.sample(second, 69.5 if second % 60 else 73.9), '384000 100000')
        self.assertEqual(self.sample(605, 71), '800000 100000')
        for second in range(610, 1205, 5):
            self.assertEqual(self.sample(second, 71), '800000 100000')
        self.assertEqual(self.sample(1205, 71), 'max 100000')

    def test_touching_the_hot_line_or_stalling_restarts_the_wait_of_a_warm_worker(self):
        self.sample(0, 82)
        self.sample(5, 71)
        self.assertEqual(self.sample(600, 75), '384000 100000')
        self.sample(605, 71)
        self.memory.write_text('full avg10=25')
        self.sample(1200, 71)
        self.memory.write_text('full avg10=0')
        self.sample(1205, 71)
        self.assertEqual(self.sample(1800, 71), '384000 100000')
        self.assertEqual(self.sample(1805, 71), '800000 100000')

    def test_a_warm_worker_is_neither_stuck_nor_flapping_under_steady_demand(self):
        """Six hours of a worker that idles at 70 °C, gains 25 °C at full load
        and follows its load with a time constant of two minutes."""
        for demand, released in ((0.1, True), (0.6, False)):
            with self.subTest(demand=demand):
                self.guard.cooling.__init__(POLICY['cooling'], self.root)
                self.target.unlink(missing_ok=True)
                (self.root / 'quota').unlink(missing_ok=True)
                self.limit.write_text('max 100000')
                # The heat of earlier work.
                temperature, limits, settled = 90.0, [], []
                for second in range(0, 6 * 3600, 5):
                    limit = self.sample(second, temperature)
                    if not limits or limit != limits[-1]:
                        limits.append(limit)
                    quota = limit.split()[0]
                    share = min(demand, 1 if quota == 'max' else int(quota) / 3200000)
                    temperature += (70 + 25 * share - temperature) * 5 / 120
                    if second >= 1800:
                        settled.append(temperature)
                self.assertLess(max(settled), POLICY['cooling']['criticalC'])
                self.assertEqual(limits[-1] == 'max 100000', released)
                # Two changes per ten-minute wait at most, over six hours.
                self.assertLessEqual(len(limits), 2 * 6 * 6)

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

    def fan(self, target, number=1):
        # As a Mac Studio (M2 Max) shows its two fans, and no CPU sensor.
        chip = self.root / 'hwmon1'
        chip.mkdir(exist_ok=True)
        (chip / 'name').write_text('macsmc_hwmon')
        (chip / f'fan{number}_min').write_text('1000')
        (chip / f'fan{number}_target').write_text(str(target))

    def work(self, seconds, cpus):
        """Agents keep this many of the 32 CPUs busy. The limits seen meanwhile."""
        stat, seen = self.tree / 'cpu.stat', set()
        for _ in range(0, seconds, 5):
            self.clock, self.used = getattr(self, 'clock', 0) + 5, getattr(self, 'used', 0) + cpus * 5000000
            stat.write_text(f'usage_usec {self.used}')
            seen.add(self.sample(self.clock))
        return seen

    def test_a_busy_mac_works_at_full_speed_while_its_fans_rest(self):
        self.fan(1000), self.fan(1000, 2)
        self.assertEqual(self.work(3600, cpus=30), {'max 100000'})
        # One fan speeds up: its controller sees heat, and busy work waits.
        self.fan(1400, 2)
        self.work(35, cpus=30)
        self.assertEqual(self.work(600, cpus=8), {'800000 100000'})
        # Both rest again: the limit goes although agents still use all of it.
        self.fan(1000, 2)
        self.assertEqual(self.work(55, cpus=8), {'800000 100000'})
        self.work(10, cpus=8)
        self.assertEqual(self.work(600, cpus=30), {'max 100000'})

    def test_stalls_still_slow_a_mac_with_resting_fans_and_no_longer_than_they_last(self):
        self.fan(1000)
        self.memory.write_text('full avg10=25')
        self.work(40, cpus=20)
        self.assertEqual(self.work(300, cpus=8), {'800000 100000'})
        self.memory.write_text('full avg10=0')
        self.work(65, cpus=8)
        self.assertEqual(self.work(300, cpus=20), {'max 100000'})

    def test_a_fan_that_cannot_be_read_proves_nothing(self):
        for broken in (lambda: (self.root / 'hwmon1/fan1_min').unlink(),
                       lambda: (self.root / 'hwmon1/fan1_target').write_text('none'),
                       lambda: (self.root / 'hwmon1/name').write_text('nct6775')):
            self.fan(1000)
            self.assertTrue(guard.fans_at_rest())
            broken()
            self.assertFalse(guard.fans_at_rest())
        self.work(40, cpus=30)
        self.assertEqual(self.limit.read_text(), '800000 100000')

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
