"""Offline fixtures for cooling, drive replacement and admission."""
import json
import os
from pathlib import Path
import random
import runpy
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = Path(__file__).parents[1]
G = runpy.run_path(str(ROOT / 'longevity.py'))
A = runpy.run_path(str(ROOT / 'admission.py'))
POLICY = json.loads((ROOT / 'policy.json').read_text())


class Longevity(unittest.TestCase):
    def test_heat_latches_until_five_degrees_cooler(self):
        for name, warn, pause in [('drive', 60, 70), ('cpu', 80, 85), ('gpu', 80, 85), ('dimm', 65, 75)]:
            state = {}
            for value, level in [(warn, 1), (pause, 2), (None, 2), (pause-1, 2), (pause-5, 1), (warn-5, 0)]:
                state = G['heat']({name + 'MaxC': value}, POLICY['longevity']['thermal'], state)
                self.assertEqual(state.get(name, 0), level)

    def test_replacement_and_rolling_window(self):
        def sample(rows, day, units, used, unsafe):
            return G['trend'](rows, day * 86400, dict(data_units_written=units,
                              percentage_used=used, unsafe_shutdowns=unsafe))
        rows, _ = sample([], 0, 1000000, 10, 2)
        rows, report = sample(rows, 10, 2000000, 12, 3)
        self.assertEqual(report['daysLeft'], 440)
        self.assertEqual(report['gbPerDay'], 51.2)
        self.assertEqual(report['unsafeDelta'], 1)
        rows, report = sample(rows, 32, 2000001, 12, 3)
        self.assertEqual(report['days'], 22)
        rows, report = sample(rows, 33, 200, 0, 0)
        self.assertEqual(len(rows), 1)
        self.assertNotIn('gbPerDay', report)

    def test_heat_and_write_budget_reduce_new_jobs_only(self):
        sample = dict(hostMiB=9000, cpus=8, diskMiB=9000, cgroupMiB=None, hostPSI={'io': 0},
                      hostIOAvg60=0, cgroupPSI={}, cgroupIOWindows=[], appSlice=None)
        for status, slots, reasons in [({}, 2, []), (dict(overBudget=True), 1, []),
                                       (dict(levels={'drive': 1}), 1, []),
                                       (dict(levels={'gpu': 2}), 1, ['thermal.gpu'])]:
            result = A['report'](POLICY['resourceSafety']['admission'], dict(sample, longevity=status),
                                 [], dict(cpus=1, diskMiB=1, memoryMiB=10))
            self.assertEqual(result['automaticSlots'], slots)
            self.assertEqual(result['reasons'], reasons)

    def test_fresh_report_reserves_disk_memory_and_cpu(self):
        sample = dict(hostMiB=9000, totalMiB=40000, cpus=8, diskMiB=9000, diskSizeMiB=50000,
                      cgroupMiB=None, hostPSI={'io': 0}, hostIOAvg60=0, cgroupPSI={},
                      cgroupIOWindows=[], appSlice=None, longevity={'levels': {}})
        result = A['report'](POLICY['resourceSafety']['admission'], sample, [],
                             dict(cpus=7, diskMiB=1, memoryMiB=1024))
        self.assertEqual(result['available'], dict(cpus=6, diskMiB=0, memoryMiB=1000))
        self.assertEqual(set(result['reasons']), {'cpus', 'memoryMiB', 'diskMiB'})


class Cooling(unittest.TestCase):
    """How warm a CPU gets at the same power, week by week."""
    SPAN = 65_532_610_987
    HOUR, WEEK = 3600, 7 * 86400
    NEEDED = POLICY['longevity']['cooling']['comparedHours']
    WARMER = POLICY['longevity']['cooling']['warmerC']

    def hours(self, start, minutes, work=((20, 70), (30, 80))):
        """The hours that ended in a stretch, with samples as the timer takes them.

        The machine does another work in every other hour, and its counter
        starts over within the first seconds.
        """
        state, ended, used = {}, [], self.SPAN - 1_000_000
        for now in range(start, start + minutes * 60 + 1, 15):
            watts, celsius = work[now // self.HOUR % len(work)]
            state, hour = G['measure'](state, now, (used % self.SPAN, self.SPAN), celsius)
            ended += [hour] if hour else []
            used += 15 * watts * 1_000_000
        return ended

    def test_an_hour_has_its_average_power_and_temperature(self):
        ended = self.hours(100 * self.HOUR, 125)
        self.assertEqual(len(ended), 2)
        for (watts, celsius), expected in zip(ended, [(20, 70), (30, 80)]):
            self.assertAlmostEqual(watts, expected[0], delta=0.1)
            self.assertAlmostEqual(celsius, expected[1], delta=0.1)

    def test_an_hour_that_was_not_measured_throughout_does_not_count(self):
        # Started 11 minutes into an hour, and then 9 minutes into one.
        self.assertEqual(self.hours(100 * self.HOUR + 11 * 60, 50), [])
        self.assertEqual(len(self.hours(100 * self.HOUR + 9 * 60, 52)), 1)
        # A machine that slept for an hour used power nobody can assign.
        state, _ = G['measure']({}, 100 * self.HOUR, (0, self.SPAN), 70)
        state, hour = G['measure'](state, 101 * self.HOUR, (9_000_000_000, self.SPAN), 70)
        self.assertIsNone(hour)
        self.assertEqual((state['seconds'], state['joules']), (0, 0))

    def weeks(self, *machines):
        """The record of a machine that behaved like this in one week after the other."""
        weeks, chance = {}, random.Random(1)
        for week, machine in enumerate(machines, 100):
            for hour in range(168):
                now = week * self.WEEK + hour * self.HOUR
                watts, celsius = machine(hour, chance)
                G['remember'](weeks, now, watts, celsius + chance.gauss(0, 2))
        return weeks, (100 + len(machines)) * self.WEEK + 5 * self.HOUR

    @staticmethod
    def machine(watts=(12, 26), per_watt=2.0, room=22, change=lambda hour, watts: (watts, 0)):
        def hour(hour, chance):
            used, warmer = change(hour, chance.uniform(*watts))
            return used, room + per_watt * used + warmer
        return hour

    def rise(self, *machines):
        return G['warmer'](*self.weeks(*machines), self.NEEDED)

    def test_a_clogged_cooler_shows_whatever_the_machine_does(self):
        clogged = self.machine(per_watt=2.8)
        self.assertGreater(self.rise(self.machine(), self.machine(), clogged), self.WARMER)
        # It may do less, because it is slowed down for its heat.
        slowed = self.machine(watts=(12, 18), per_watt=3.0)
        self.assertGreater(self.rise(self.machine(), slowed), self.WARMER)

    def test_dust_that_gathers_slowly_is_held_against_the_best_week(self):
        weeks = [self.machine(per_watt=2 + 0.02 * week) for week in range(40)]
        self.assertGreater(self.rise(*weeks), self.WARMER)

    def test_more_work_is_not_worse_cooling(self):
        light, heavy = self.machine(watts=(8, 22)), self.machine(watts=(12, 34))
        self.assertLess(abs(self.rise(light, light, heavy)), 3)

    def test_three_days_of_gpu_work_are_not_worse_cooling(self):
        # The heat of a GPU next to it warms a CPU that uses no more power.
        def gpu(hour, watts):
            return (watts, 30) if hour < 72 else (watts, 0)
        self.assertLess(self.rise(self.machine(), self.machine(), self.machine(change=gpu)), self.WARMER / 2)

    def test_a_warmer_season_is_not_worse_cooling(self):
        self.assertLess(self.rise(self.machine(room=20), self.machine(room=28)), self.WARMER)

    def test_a_week_after_the_cleaning_is_no_yardstick_for_the_one_before(self):
        weeks, now = self.weeks(self.machine(), self.machine(), self.machine(per_watt=1))
        self.assertLess(G['warmer'](weeks, now - self.WEEK, self.NEEDED), 3)

    def test_nothing_is_said_without_enough_hours_to_compare(self):
        self.assertIsNone(self.rise(self.machine()))
        self.assertIsNone(self.rise(self.machine(watts=(8, 12)), self.machine(watts=(20, 30))))
        weeks, now = self.weeks(self.machine(), self.machine(), self.machine(per_watt=3))
        self.assertIsNone(G['warmer'](weeks, now, 169))
        # A few stray hours are no best week.
        weeks['99'] = {step: [20] * 5 for step in weeks['100']}
        self.assertLess(G['warmer'](weeks, now - self.WEEK, self.NEEDED), 3)

    def test_a_week_is_kept_for_a_year(self):
        weeks, now = self.weeks(self.machine())
        for later, kept in [(53, True), (54, False)]:
            G['remember'](weeks, 100 * self.WEEK + later * self.WEEK, 20, 60)
            self.assertEqual('100' in weeks, kept)

    def serve(self, home, start, weeks, watts=20):
        """The report and the record after an hour in which the service ran each minute."""
        service = G['main'].__globals__
        read = service['read']
        self.addCleanup(os.umask, os.umask(0o022))
        (home / 'cooling.json').write_text(json.dumps(weeks))
        for passed in range(0, self.HOUR + 1, 60):
            if watts:
                (home / 'energy_uj').write_text(str(passed * watts * 1_000_000 % self.SPAN))
                (home / 'max_energy_range_uj').write_text(str(self.SPAN))
            with patch.dict(service, STATE=home, REPORT=home / 'status.json', ENERGY=home,
                            drives=lambda now, history: {},
                            runpy=SimpleNamespace(run_path=lambda path: {'collect': lambda: {'cpuMaxC': 70}}),
                            time=SimpleNamespace(time=lambda: start + passed),
                            read=lambda path: POLICY['longevity'] if 'policy' in path.name else read(path)):
                service['main']()
        return read(home / 'status.json'), read(home / 'cooling.json')

    def test_the_service_keeps_an_hour_that_ended_and_reports_the_rise(self):
        weeks, now = self.weeks(self.machine(), self.machine(per_watt=3))
        with tempfile.TemporaryDirectory() as home:
            report, kept = self.serve(Path(home), now, weeks)
        self.assertGreater(report['coolingRiseC'], self.WARMER)
        self.assertEqual(kept, {**weeks, str(now // self.WEEK): {'20': [70]}})

    def test_a_machine_that_does_not_count_its_energy_compares_nothing(self):
        with tempfile.TemporaryDirectory() as home:
            report, kept = self.serve(Path(home), 100 * self.WEEK, {}, watts=None)
        self.assertEqual((report['cooling'], report['coolingRiseC'], kept), ({}, None, {}))
