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
        sentinel = self.put('/sys/devices/system/cpu/cpufreq/policy0/scaling_max_freq', '5060976')
        self.put('/sys/class/hwmon/hwmon0/pwm1', '255')
        before = self.tree()
        writes = quiet.desired('amd')
        self.assertEqual(self.tree(), before)
        self.assertEqual({p.name for p, _, _ in writes}, {
            'scaling_governor', 'energy_performance_preference', 'scaling_min_freq', 'boost'
        })
        for path, value, current in writes:
            if value != current:
                path.write_text(value)
        self.assertEqual(sentinel.read_text(), '5060976')
        self.assertEqual((self.root / 'sys/class/hwmon/hwmon0/pwm1').read_text(), '255')
        self.assertTrue(all(value == current for _, value, current in quiet.desired('amd')))

    def apple_domain(self):
        self.put('/sys/class/dmi/id/product_name', 'Mac14,13')
        base = '/sys/devices/system/cpu/cpufreq/policy0/'
        self.put(base + 'scaling_driver', 'apple-cpufreq')
        self.put(base + 'scaling_available_governors', 'ondemand schedutil performance')
        self.put(base + 'scaling_governor', 'schedutil')

    def test_apple_performance_sets_maximum_fans(self):
        self.apple_domain()
        self.put('/sys/module/macsmc_hwmon/parameters/fan_control', 'N')
        self.put('/sys/class/hwmon/hwmon2/fan1_target', '994')
        self.put('/sys/class/hwmon/hwmon2/fan1_max', '5500')
        self.put('/sys/class/hwmon/hwmon2/fan2_target', '997')
        self.put('/sys/class/hwmon/hwmon2/fan2_max', '5400')
        writes = quiet.desired('apple')
        self.assertEqual(
            [(path.name, value) for path, value, _ in writes],
            [
                ('scaling_governor', 'performance'),
                ('fan_control', '1'),
                ('fan1_target', '5500'),
                ('fan2_target', '5400'),
            ],
        )

    def test_apple_fan_switch_already_on_is_not_rewritten(self):
        self.apple_domain()
        self.put('/sys/module/macsmc_hwmon/parameters/fan_control', 'Y')
        self.put('/sys/class/hwmon/hwmon2/fan1_target', '5500')
        self.put('/sys/class/hwmon/hwmon2/fan1_max', '5500')
        writes = quiet.desired('apple')
        switch = [item for item in writes if item[0].name == 'fan_control']
        self.assertEqual(switch, [(
            self.root / 'sys/module/macsmc_hwmon/parameters/fan_control',
            'Y',
            'Y',
        )])

    def test_missing_apple_fan_switch_refuses_without_writes(self):
        self.apple_domain()
        self.put('/sys/class/hwmon/hwmon2/fan1_target', '994')
        self.put('/sys/class/hwmon/hwmon2/fan1_max', '5500')
        before = self.tree()
        with self.assertRaisesRegex(ValueError, 'switch is missing'):
            quiet.desired('apple')
        self.assertEqual(self.tree(), before)

    def fan_topology(self, driver_name='macsmc-hwmon', mode=0o444):
        self.put('/sys/module/macsmc_hwmon/parameters/fan_control', 'N')
        hwmon = self.root / 'sys/class/hwmon/hwmon1'
        hwmon.mkdir(parents=True, exist_ok=True)
        target = self.put('/sys/class/hwmon/hwmon1/fan1_target', '1000')
        self.put('/sys/class/hwmon/hwmon1/fan1_max', '3500')
        target.chmod(mode)
        device = self.root / 'sys/devices/platform/macsmc-hwmon.0'
        device.mkdir(parents=True)
        (hwmon / 'device').symlink_to(device)
        driver = self.root / 'sys/bus/platform/drivers' / driver_name
        driver.mkdir(parents=True)
        (device / 'driver').symlink_to(driver)
        (driver / device.name).symlink_to(device)
        (driver / 'unbind').write_text('')
        (driver / 'bind').write_text('')
        return driver

    def test_prepare_enables_the_switch_without_rebinding_writable_targets(self):
        driver = self.fan_topology(mode=0o644)
        quiet.prepare_apple_fans()
        switch = self.root / 'sys/module/macsmc_hwmon/parameters/fan_control'
        self.assertEqual(switch.read_text(), '1')
        self.assertEqual((driver / 'unbind').read_text(), '')
        self.assertEqual((driver / 'bind').read_text(), '')

    def test_prepare_rebinds_read_only_targets(self):
        driver = self.fan_topology()

        def rebound(_targets):
            for path in (self.root / 'sys/class/hwmon').rglob('fan*_target'):
                path.chmod(0o644)

        with patch.object(quiet, 'rebind_hwmon', side_effect=rebound) as rebind:
            quiet.prepare_apple_fans()
        rebind.assert_called_once()
        switch = self.root / 'sys/module/macsmc_hwmon/parameters/fan_control'
        self.assertEqual(switch.read_text(), '1')
        self.assertEqual((driver / 'unbind').read_text(), '')

    def test_rebind_refuses_an_unexpected_driver_without_unbind(self):
        driver = self.fan_topology(driver_name='macsmc')
        with self.assertRaisesRegex(ValueError, 'unexpected'):
            quiet.prepare_apple_fans()
        self.assertEqual((driver / 'unbind').read_text(), '')
        switch = self.root / 'sys/module/macsmc_hwmon/parameters/fan_control'
        self.assertEqual(switch.read_text(), '1')

    def test_read_only_targets_stay_unchanged_when_rebind_does_not_open_them(self):
        driver = self.fan_topology()
        with self.assertRaisesRegex(ValueError, 'not writable'):
            quiet.prepare_apple_fans()
        self.assertEqual((driver / 'unbind').read_text(), 'macsmc-hwmon.0\n')
        self.assertEqual((driver / 'bind').read_text(), 'macsmc-hwmon.0\n')
        target = self.root / 'sys/class/hwmon/hwmon1/fan1_target'
        self.assertEqual(target.read_text(), '1000')

    def test_incomplete_apple_fan_refuses_without_writes(self):
        self.apple_domain()
        self.put('/sys/class/hwmon/hwmon2/fan1_target', '994')
        before = self.tree()
        with self.assertRaisesRegex(ValueError, 'incomplete'):
            quiet.desired('apple')
        self.assertEqual(self.tree(), before)

    def test_apple_performance_enables_boost_only_on_policies_with_boost_frequencies(self):
        self.apple_domain()
        # Policy 0 (E-cores): empty boost frequencies, boost should stay untouched.
        self.put('/sys/devices/system/cpu/cpufreq/policy0/boost', '0')
        self.put('/sys/devices/system/cpu/cpufreq/policy0/scaling_boost_frequencies', '')
        # Policy 4 (P-cores): non-empty boost frequencies, boost should become 1.
        base4 = '/sys/devices/system/cpu/cpufreq/policy4/'
        self.put(base4 + 'scaling_driver', 'apple-cpufreq')
        self.put(base4 + 'scaling_available_governors', 'ondemand schedutil performance')
        self.put(base4 + 'scaling_governor', 'schedutil')
        self.put(base4 + 'boost', '0')
        self.put(base4 + 'scaling_boost_frequencies', '3360000 3408000 3504000')

        writes = quiet.desired('apple')
        self.assertEqual(
            [(path.parent.name + '/' + path.name, value) for path, value, _ in writes],
            [
                ('policy0/scaling_governor', 'performance'),
                ('policy4/scaling_governor', 'performance'),
                ('policy4/boost', '1'),
            ],
        )

    def test_apple_main_inspect_detects_boost_drift_and_convergence(self):
        self.apple_domain()
        self.put('/sys/devices/system/cpu/cpufreq/policy0/boost', '0')
        self.put('/sys/devices/system/cpu/cpufreq/policy0/scaling_boost_frequencies', '')
        base4 = '/sys/devices/system/cpu/cpufreq/policy4/'
        self.put(base4 + 'scaling_driver', 'apple-cpufreq')
        self.put(base4 + 'scaling_available_governors', 'ondemand schedutil performance')
        self.put(base4 + 'scaling_governor', 'performance')
        self.put(base4 + 'boost', '0')
        self.put(base4 + 'scaling_boost_frequencies', '3360000 3408000 3504000')
        self.put('/sys/devices/system/cpu/cpufreq/policy0/scaling_governor', 'performance')
        self.put('/sys/module/macsmc_hwmon/parameters/fan_control', 'Y')
        self.put('/sys/class/hwmon/hwmon2/fan1_target', '3500')
        self.put('/sys/class/hwmon/hwmon2/fan1_max', '3500')

        buf = io.StringIO()
        with patch.object(sys, 'argv', ['quiet-cpu.py', 'apple', '--inspect']), contextlib.redirect_stdout(buf):
            quiet.main()
        self.assertEqual(buf.getvalue().strip(), 'drift')

        self.put(base4 + 'boost', '1')
        buf = io.StringIO()
        with patch.object(sys, 'argv', ['quiet-cpu.py', 'apple', '--inspect']), contextlib.redirect_stdout(buf):
            quiet.main()
        self.assertEqual(buf.getvalue().strip(), 'converged')


if __name__ == '__main__':
    unittest.main()
