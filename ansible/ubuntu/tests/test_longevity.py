"""Offline fixtures for cooling, drive replacement and admission."""
import json
from pathlib import Path
import runpy
import unittest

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
