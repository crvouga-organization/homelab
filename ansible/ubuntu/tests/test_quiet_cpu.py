"""Safety boundaries for the CPU policy adapter, against an isolated fake sysfs."""
import contextlib
import importlib.util
import io
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / 'quiet-cpu.py'
spec = importlib.util.spec_from_file_location('quiet_cpu', SCRIPT)
quiet = importlib.util.module_from_spec(spec)
spec.loader.exec_module(quiet)


class QuietPolicySafety(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.patch = patch.object(quiet, 'Path', lambda p: self.root / str(p).lstrip('/'))
        self.patch.start()
        self.addCleanup(self.patch.stop)
        self.put('/sys/class/dmi/id/product_name', 'MS-A2')
        self.put('/proc/cpuinfo', 'AMD Ryzen 9 9955HX')
        self.domain(0)

    def put(self, name, value):
        p = self.root / name.lstrip('/')
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(value)
        return p

    def domain(self, index):
        base = f'/sys/devices/system/cpu/cpufreq/policy{index}/'
        for name, value in {
            'scaling_driver': 'amd-pstate-epp',
            'energy_performance_available_preferences': 'performance balance_performance balance_power power',
            'scaling_available_governors': 'powersave performance',
            'scaling_governor': 'powersave',
            'energy_performance_preference': 'balance_performance',
            'scaling_min_freq': '1493903',
            'cpuinfo_min_freq': '1219513',
            'cpuinfo_max_freq': '5060976',
            'scaling_max_freq': '5060976',
            'boost': '1',
        }.items():
            self.put(base + name, value)

    def tree(self):
        return {str(p): p.read_text() for p in self.root.rglob('*') if p.is_file()}

    def test_unsupported_cpu_is_refused_without_writes(self):
        self.put('/proc/cpuinfo', 'AMD Ryzen 9 7945HX')
        before = self.tree()
        with self.assertRaisesRegex(ValueError, 'Untested AMD'):
            quiet.desired('amd')
        self.assertEqual(self.tree(), before)

    def test_missing_interface_in_second_domain_prevents_all_writes(self):
        self.domain(1)
        (self.root / 'sys/devices/system/cpu/cpufreq/policy1/boost').unlink()
        before = self.tree()
        with self.assertRaises(FileNotFoundError):
            quiet.desired('amd')
        self.assertEqual(self.tree(), before)

    def test_inspection_has_no_side_effects_and_bounds_mutations(self):
        self.put('/sys/class/hwmon/hwmon0/pwm1', '255')
        before = self.tree()
        writes = quiet.desired('amd')
        self.assertEqual(self.tree(), before)
        self.assertEqual({p.name: v for p, v, _ in writes}, {
            'scaling_governor': quiet.AMD_GOVERNOR,
            'energy_performance_preference': quiet.AMD_EPP,
            'scaling_min_freq': '1219513',
            'boost': '1',
            'scaling_max_freq': str(quiet.AMD_MAX_KHZ),
        })
        for path, value, current in writes:
            if value != current:
                path.write_text(value)
        # Fans and power limits stay with the firmware.
        self.assertEqual((self.root / 'sys/class/hwmon/hwmon0/pwm1').read_text(), '255')
        self.assertTrue(all(value == current for _, value, current in quiet.desired('amd')))

    def test_ceiling_outside_the_hardware_range_is_refused_without_writes(self):
        self.put('/sys/devices/system/cpu/cpufreq/policy0/cpuinfo_max_freq', str(quiet.AMD_MAX_KHZ - 1))
        before = self.tree()
        with self.assertRaisesRegex(ValueError, 'Frequency ceiling'):
            quiet.desired('amd')
        self.assertEqual(self.tree(), before)

    def apple_domain(self):
        self.put('/sys/class/dmi/id/product_name', 'Mac14,13')
        base = '/sys/devices/system/cpu/cpufreq/policy0/'
        self.put(base + 'scaling_driver', 'apple-cpufreq')
        self.put(base + 'scaling_available_governors', 'ondemand schedutil performance')
        self.put(base + 'scaling_governor', 'ondemand')
        self.put(base + 'boost', '0')
        self.put(base + 'scaling_boost_frequencies', '3504000')

    def test_apple_uses_schedutil_and_leaves_boost_and_fans_to_firmware(self):
        self.apple_domain()
        self.put('/sys/module/macsmc_hwmon/parameters/fan_control', 'N')
        self.put('/sys/class/hwmon/hwmon2/fan1_target', '994')
        self.put('/sys/class/hwmon/hwmon2/fan1_max', '3500')
        writes = quiet.desired('apple')
        self.assertEqual([(path.name, value) for path, value, _ in writes],
                         [('scaling_governor', 'schedutil')])

    def test_apple_main_inspect_detects_drift_and_convergence(self):
        self.apple_domain()
        with patch.object(sys, 'argv', ['quiet-cpu.py', 'apple', '--inspect']), \
                contextlib.redirect_stdout(io.StringIO()) as out:
            quiet.main()
        self.assertEqual(out.getvalue().strip(), 'drift')
        with patch.object(sys, 'argv', ['quiet-cpu.py', 'apple']), \
                contextlib.redirect_stdout(io.StringIO()):
            quiet.main()
        with patch.object(sys, 'argv', ['quiet-cpu.py', 'apple', '--inspect']), \
                contextlib.redirect_stdout(io.StringIO()) as out:
            quiet.main()
        self.assertEqual(out.getvalue().strip(), 'converged')
        self.assertEqual((self.root / 'sys/devices/system/cpu/cpufreq/policy0/boost').read_text(), '0')


if __name__ == '__main__':
    unittest.main()
