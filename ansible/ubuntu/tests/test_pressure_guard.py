"""Worker cooling against fixture hwmon, PSI and cgroup files only."""
import importlib.util
import json
import subprocess
import sys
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

# Of 32 CPUs. The slowest is 12% of full speed: 75% of the clock and 16% of the CPUs.
FREE, HALF, SLOWEST, QUARTER = 'max 100000', '2368000 100000', '512000 100000', '800000 100000'


class CoolingTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.tree = self.root / 'agents'
        self.tree.mkdir()
        self.limit = self.tree / 'cpu.max'
        self.limit.write_text(FREE)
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
        self.guard = self.start()
        # Percent of its ceiling. None on a machine whose clock homelab does not set.
        self.clock, self.adjustments = 100, 0
        temperature, fans = guard.cpu_temperature, guard.fan_effort
        for mock in (patch.object(guard.os, 'sched_getaffinity', return_value=set(range(32))),
                     patch.object(guard, 'cpu_temperature', side_effect=lambda: temperature(self.root)),
                     patch.object(guard, 'fan_effort', side_effect=lambda: fans(self.root)),
                     patch.object(guard, 'hold_clock', side_effect=self.hold_clock),
                     patch.object(guard, 'longevity_status', return_value={}),
                     patch.object(guard.subprocess, 'run', side_effect=self.systemctl),
                     patch('builtins.print')):
            mock.start()
            self.addCleanup(mock.stop)

    def start(self):
        return guard.Guard(guard.Cooling(POLICY['cooling'], self.root))

    def hold_clock(self, percent):
        if self.clock is None:
            return False
        self.clock = percent
        return True

    def systemctl(self, argv, **kwargs):
        self.assertEqual(kwargs['timeout'], 5)
        if argv == ['/usr/bin/systemctl', 'start', 'personal-fleet-agent-cooling.service']:
            self.adjustments += 1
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

    def beside_the_cpu(self, **temperatures):
        guard.longevity_status.return_value = {'temperatures': temperatures}

    def settled(self, temp=None):
        """The limit and the clock after ten minutes in which nothing changes."""
        self.now = getattr(self, 'now', 0)
        for self.now in range(self.now + 5, self.now + 605, 5):
            self.sample(self.now, temp)
        return self.limit.read_text(), self.clock

    def at(self, temp=None):
        """The limit and the clock a guard sets that starts at this temperature."""
        self.guard = self.start()
        return self.sample(0, temp), self.clock

    def test_each_degree_slows_a_warm_worker_a_little_more(self):
        self.assertEqual({celsius: self.at(celsius) for celsius in (45, 60, 61, 62.5, 65, 67.5, 70, 95)}, {
            45: (FREE, 100),
            60: (FREE, 100),
            # At first only the clock goes down, which every job feels.
            61: (FREE, 91),
            62.5: (FREE, 78),
            # At its floor agents get fewer CPUs as well: 56% is 75% of 75%.
            65: (HALF, 75),
            67.5: ('1440000 100000', 75),
            70: (SLOWEST, 75),
            95: (SLOWEST, 75),
        })

    def test_the_hottest_part_decides(self):
        self.beside_the_cpu(driveMaxC=50, dimmMaxC=55, gpuMaxC=90)
        self.assertEqual(self.at(50), (FREE, 100))
        self.beside_the_cpu(driveMaxC=60, dimmMaxC=55)
        self.assertEqual(self.at(50), (HALF, 75))
        self.beside_the_cpu(driveMaxC=50, dimmMaxC=65)
        self.assertEqual(self.at(50), (HALF, 75))
        self.beside_the_cpu(driveMaxC=65, dimmMaxC=65)
        self.assertEqual(self.at(62), (SLOWEST, 75))

    def test_a_drive_slows_a_worker_without_a_cpu_sensor(self):
        self.beside_the_cpu(driveMaxC=60)
        self.assertEqual(self.at(), (HALF, 75))

    def test_a_worker_slows_down_in_a_minute_and_a_half_and_recovers_in_five_times_that(self):
        self.sample(0, 50)
        speeds = [self.sample(second, 80) and self.guard.cooling.speed for second in range(5, 95, 5)]
        self.assertEqual(speeds[:3], [95, 90, 85])
        self.assertEqual(speeds[-1], 12)
        self.assertEqual(speeds[-2] > 12, True)
        speeds = [self.sample(second, 50) and self.guard.cooling.speed for second in range(100, 540, 5)]
        self.assertEqual(speeds[:3], [13, 14, 15])
        self.assertEqual((speeds[-1], self.limit.read_text(), self.clock), (100, FREE, 100))
        self.assertFalse(self.target.exists())
        self.assertFalse(self.args.marker.exists())

    def test_a_guard_that_starts_on_a_hot_worker_slows_it_at_once(self):
        self.assertEqual(self.at(80), (SLOWEST, 75))
        self.assertEqual(self.target.read_text(), '16')

    def test_a_small_change_leaves_the_limit_of_agents_alone(self):
        self.assertEqual(self.at(65), (HALF, 75))
        before, self.now = self.adjustments, 0
        for second in range(self.now + 5, self.now + 3605, 5):
            self.sample(second, 65 + (second // 5 % 5 - 2) / 4)
        self.assertEqual(self.adjustments, before)

    def test_where_the_clock_cannot_be_set_agents_make_up_for_it(self):
        self.clock = None
        self.assertEqual({celsius: self.at(celsius)[0] for celsius in (60, 62.5, 65, 70)}, {
            60: FREE, 62.5: '2496000 100000', 65: '1792000 100000', 70: '384000 100000'})

    def test_a_busy_worker_settles_at_a_temperature_its_cooler_can_hold(self):
        """Measured on two workers of the same model: the package needs 10 W at
        rest and 1.6 W per busy CPU, 1.3 W at three quarters of the clock. The
        chip follows its heatsink in minutes and the case in tens of minutes.
        Between two fixed limits the same worker swung by 6 degrees, eleven times an hour."""
        power, chip, case = 0, 25.0, 25.0
        temperatures, temperature = [], 60.0
        for second in range(0, 4 * 3600, 5):
            quota = self.sample(second, temperature).split()[0]
            cpus = 28 if second % 900 < 480 else 6
            cpus = cpus if quota == 'max' else min(cpus, int(quota) / 100000)
            power = 10 + (1.6 - 0.3 * (100 - self.clock) / 25) * (cpus + 2)
            chip += (power - chip) * 5 / 100
            case += (power - case) * 5 / 1200
            temperature = 51 + 0.42 * chip + 0.18 * case
            if second >= 3600:
                temperatures.append(temperature)
        self.assertLess(max(temperatures), 70)
        self.assertLess(max(temperatures) - min(temperatures), 5)
        # An hour.
        self.assertLess(self.adjustments / 4, 30)

    def test_a_sensor_lost_during_heat_keeps_the_worker_slow(self):
        hot = self.settled(66)
        self.assertNotEqual(hot[0], FREE)
        self.assertEqual(self.settled(None), hot)
        self.assertEqual(self.settled(60), (FREE, 100))
        # Neither does a drive that stops answering count as a cool one.
        self.beside_the_cpu(driveMaxC=65)
        self.assertEqual(self.settled(60), (SLOWEST, 75))
        guard.longevity_status.return_value = {}
        self.assertEqual(self.settled(60), (SLOWEST, 75))
        self.beside_the_cpu(driveMaxC=50)
        self.assertEqual(self.settled(60), (FREE, 100))

    def test_sensorless_load_is_bounded_until_work_subsides(self):
        stat = self.tree / 'cpu.stat'
        for second in range(0, 40, 5):
            stat.write_text(f'usage_usec {second * 24000000}')
            self.sample(second)
        self.assertEqual(self.limit.read_text(), QUARTER)
        for second in range(40, 110, 5):
            stat.write_text(f'usage_usec {35 * 24000000 + (second - 35) * 8000000}')
            self.assertEqual(self.sample(second), QUARTER)
        self.sample(110)
        self.assertEqual(self.sample(170), FREE)

    def test_busy_agents_alone_do_not_limit_a_worker_that_shows_its_heat(self):
        # Measured: one at 72 °C lost three quarters of its CPUs to this rule.
        self.sensor.write_text('55000')
        self.assertEqual(self.work(1800, cpus=31, temp=55), {FREE})

    def fan(self, target, number=1):
        # As a Mac Studio (M2 Max) shows its two fans, and no CPU sensor.
        chip = self.root / 'hwmon1'
        chip.mkdir(exist_ok=True)
        (chip / 'name').write_text('macsmc_hwmon')
        (chip / f'fan{number}_min').write_text('1000')
        (chip / f'fan{number}_max').write_text('3500')
        (chip / f'fan{number}_target').write_text(str(target))

    def work(self, seconds, cpus, temp=None):
        """Agents keep this many of the 32 CPUs busy. The limits seen meanwhile."""
        stat, seen = self.tree / 'cpu.stat', set()
        for _ in range(0, seconds, 5):
            self.now, self.used = getattr(self, 'now', 0) + 5, getattr(self, 'used', 0) + cpus * 5000000
            stat.write_text(f'usage_usec {self.used}')
            seen.add(self.sample(self.now, temp))
        return seen

    def test_a_busy_mac_works_at_full_speed_while_its_fans_rest(self):
        self.fan(1000), self.fan(1000, 2)
        self.assertEqual(self.work(3600, cpus=30), {FREE})
        self.assertEqual(self.clock, 100)
        # One fan speeds up: its controller sees heat. The faster it runs, the
        # slower the Mac works.
        self.fan(1500, 2)
        self.work(600, cpus=30)
        self.assertEqual((self.limit.read_text(), self.clock), (FREE, 82))
        self.fan(2250, 2)
        self.work(600, cpus=20)
        self.assertNotEqual(self.limit.read_text(), FREE)
        self.assertEqual(self.clock, 75)
        self.fan(3500, 2)
        self.work(600, cpus=20)
        self.assertEqual((self.limit.read_text(), self.clock), (SLOWEST, 75))
        self.fan(1000, 2)
        self.work(600, cpus=5)
        self.assertEqual((self.limit.read_text(), self.clock), (FREE, 100))

    def test_stalls_still_slow_a_mac_with_resting_fans_and_no_longer_than_they_last(self):
        self.fan(1000)
        self.memory.write_text('full avg10=25')
        self.work(40, cpus=20)
        self.assertEqual(self.work(300, cpus=8), {QUARTER})
        self.memory.write_text('full avg10=0')
        self.work(65, cpus=8)
        self.assertEqual(self.work(300, cpus=20), {FREE})

    def test_a_fan_that_cannot_be_read_proves_nothing(self):
        for broken in (lambda: (self.root / 'hwmon1/fan1_min').unlink(),
                       lambda: (self.root / 'hwmon1/fan1_max').write_text('1000'),
                       lambda: (self.root / 'hwmon1/fan1_target').write_text('none'),
                       lambda: (self.root / 'hwmon1/name').write_text('nct6775')):
            self.fan(1000)
            self.assertEqual(guard.fan_effort(), 0)
            broken()
            self.assertIsNone(guard.fan_effort())
        self.work(40, cpus=30)
        self.assertEqual(self.limit.read_text(), QUARTER)

    def test_cooling_intervenes_before_cleanup_at_moderate_stalls(self):
        self.memory.write_text('full avg10=25')
        self.sample(0, 50)
        self.assertEqual(self.sample(30, 50), QUARTER)
        # A stalled job is not helped by a lower clock.
        self.assertEqual(self.clock, 100)
        self.assertFalse(self.args.marker.exists())

    def test_a_stall_on_a_hot_worker_leaves_agents_the_lower_of_both_limits(self):
        self.memory.write_text('full avg10=25')
        self.assertEqual(self.settled(65), (QUARTER, 75))
        self.assertEqual(self.settled(70), (SLOWEST, 75))
        self.assertEqual(self.settled(65), (QUARTER, 75))
        self.memory.write_text('full avg10=0')
        self.settled(65)
        self.assertEqual(self.target.read_text(), '74')

    def test_sensorless_pressure_and_own_cpu_stalls_do_not_lock_in_the_cap(self):
        (self.tree / 'cpu.pressure').write_text('full avg10=80')
        self.sample(0)
        self.assertEqual(self.sample(25), FREE)
        self.assertEqual(self.sample(30), QUARTER)
        self.assertTrue(self.args.marker.exists())
        self.sample(35)
        self.assertEqual(self.sample(95), FREE)
        self.assertFalse(self.args.marker.exists())

    def test_missing_psi_does_not_mask_heat_or_end_a_stall(self):
        self.memory.write_text('full avg10=25')
        self.sample(0, 50)
        self.assertEqual(self.sample(30, 50), QUARTER)
        self.memory.unlink()
        self.assertEqual(self.settled(50), (QUARTER, 100))
        self.assertEqual(self.settled(70), (SLOWEST, 75))

    def test_sustained_memory_stalls_with_no_valid_cpu_sensor(self):
        (self.sensor.parent / 'name').write_text('nvme')
        self.memory.write_text('full avg10=55')
        self.assertEqual(self.sample(0, 95), FREE)
        self.assertEqual(self.sample(30, 95), QUARTER)
        self.assertEqual(self.sample(90, 95), QUARTER)

    def test_restore_on_stop_preserves_original_period_and_lower_external_limits(self):
        self.limit.write_text('300000 50000')
        self.assertEqual(self.at(65)[0], '300000 50000')
        self.assertEqual(self.at(80)[0], '256000 50000')
        self.target.unlink()
        guard.adjust(self.tree, self.root)
        self.assertEqual(self.limit.read_text(), '300000 50000')
        self.at(80)
        self.limit.write_text('100000 50000')
        self.target.unlink()
        guard.adjust(self.tree, self.root)
        self.assertEqual(self.limit.read_text(), '100000 50000')

    def test_recreated_slice_never_inherits_previous_ownership(self):
        self.sample(0, 65)
        self.tree.rename(self.root / 'departed')
        self.guard.sample(self.args, 5)
        self.tree.mkdir()
        self.limit.write_text(HALF)
        self.target.unlink()
        guard.adjust(self.tree, self.root)
        self.assertEqual(self.limit.read_text(), HALF)
        self.limit.write_text(FREE)
        self.assertEqual(self.sample(10, 65), HALF)

    def test_failed_adjustment_is_retried_and_drift_repaired(self):
        with patch.object(guard.subprocess, 'run', side_effect=subprocess.TimeoutExpired('start', 5)):
            self.assertEqual(self.sample(0, 65), FREE)
        self.assertEqual(self.sample(5, 65), HALF)
        self.limit.write_text(FREE)
        self.assertEqual(self.sample(10, 65), HALF)
        self.limit.write_text('unreadable')
        self.assertEqual(self.sample(15, 65), 'unreadable')

    def test_the_journal_tells_what_slows_a_worker_and_how_much(self):
        self.at(50)
        self.assertFalse(print.called)
        self.at(65)
        self.assertEqual(json.loads(print.call_args[0][0]), dict(
            event='worker_cooling', speedPercent=56, clockPercent=75, agentPercent=74,
            hottest='cpu', value=65, stalled=False, success=True))
        self.beside_the_cpu(driveMaxC=66)
        self.settled(65)
        last = json.loads(print.call_args[0][0])
        self.assertEqual((last['speedPercent'], last['hottest'], last['value']), (12, 'drive', 66))
        self.beside_the_cpu(driveMaxC=50)
        self.settled(55)
        last = json.loads(print.call_args[0][0])
        self.assertEqual((last['speedPercent'], last['agentPercent']), (100, 100))


class ClockTests(unittest.TestCase):
    """The clock belongs to quiet-cpu.py. The guard only tells it how far to go."""

    def test_the_clock_is_held_and_released_through_its_owner(self):
        held = []
        with patch.object(guard.runpy, 'run_path', return_value={'hold': lambda percent: held.append(percent) or True}):
            self.assertTrue(guard.hold_clock(80))
            with patch.object(sys, 'argv', ['pressure-guard.py', '--full-clock']):
                guard.main()
        self.assertEqual(held, [80, 100])

    def test_a_machine_without_that_owner_has_no_clock_to_hold(self):
        for missing in (dict(side_effect=FileNotFoundError), dict(return_value={})):
            with patch.object(guard.runpy, 'run_path', **missing):
                self.assertFalse(guard.hold_clock(80))


if __name__ == '__main__':
    unittest.main()
