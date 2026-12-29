"""Safety boundaries for the CPU policy adapter, against an isolated fake sysfs."""
import contextlib
import importlib.util
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


REPO_ROOT = Path(__file__).resolve().parents[3]
SCRIPT = Path(__file__).resolve().parents[1] / 'quiet-cpu.py'
POLICY = json.loads((REPO_ROOT / 'ansible/ubuntu/policy.json').read_text())['longevity']['cpu']
spec = importlib.util.spec_from_file_location('quiet_cpu', SCRIPT)
quiet = importlib.util.module_from_spec(spec)
spec.loader.exec_module(quiet)


class QuietPolicySafety(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.patch = patch.object(quiet, 'Path', self.inside)
        self.patch.start()
        self.addCleanup(self.patch.stop)
        self.put('/sys/class/dmi/id/product_name', 'MS-A2')
        self.put('/proc/cpuinfo', 'AMD Ryzen 9 9955HX')
        self.inside(quiet.HELD).parent.mkdir(parents=True)
        self.domain(0)

    def inside(self, name):
        path = Path(name)
        return path if path.is_relative_to(self.root) else self.root / str(name).lstrip('/')

    def put(self, name, value, mode=None):
        p = self.root / name.lstrip('/')
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(value)
        if mode is not None:
            p.chmod(mode)
        return p

    def domain(self, index, driver='amd-pstate-epp', epp='performance balance_performance balance_power power'):
        base = f'/sys/devices/system/cpu/cpufreq/policy{index}/'
        for name, value in {
            'scaling_driver': driver,
            'energy_performance_available_preferences': epp,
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

    def test_defaults_match_ubuntu_policy(self):
        self.assertEqual(quiet.AMD_GOVERNOR, POLICY['msA2']['governor'])
        self.assertEqual(quiet.AMD_EPP, POLICY['msA2']['epp'])
        self.assertEqual(quiet.AMD_MAX_KHZ, POLICY['msA2']['maxFreqKHz'])
        self.assertEqual(quiet.AMD_GENERIC_MAX_PERCENT, POLICY['amdEpp']['maxFreqPercent'])
        self.assertEqual(quiet.INTEL_MAX_PERF_PERCENT, POLICY['intelPstate']['maxPerfPercent'])
        self.assertEqual(quiet.APPLE_BOOST, POLICY['apple']['boost'])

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

    def test_amd_generic_falls_back_to_balance_power_and_respects_nonlinear_floor(self):
        self.put('/sys/class/dmi/id/product_name', 'OtherBox')
        self.domain(0, epp='performance balance_performance balance_power')
        self.put('/sys/devices/system/cpu/cpufreq/policy0/cpuinfo_max_freq', '4000000')
        self.put('/sys/devices/system/cpu/cpufreq/policy0/scaling_max_freq', '4000000')
        self.put('/sys/devices/system/cpu/cpufreq/policy0/amd_pstate_lowest_nonlinear_freq', '3100000')
        writes = dict((p.name, v) for p, v, _ in quiet.desired('amd-generic'))
        self.assertEqual(writes['energy_performance_preference'], 'balance_power')
        self.assertEqual(writes['scaling_max_freq'], '3100000')
        self.assertEqual(writes['boost'], '1')

    def test_amd_generic_uses_power_epp_and_percentage_ceiling(self):
        self.put('/sys/class/dmi/id/product_name', 'OtherBox')
        self.put('/sys/devices/system/cpu/cpufreq/policy0/cpuinfo_max_freq', '4000000')
        self.put('/sys/devices/system/cpu/cpufreq/policy0/scaling_max_freq', '4000000')
        self.put('/sys/devices/system/cpu/cpufreq/policy0/amd_pstate_lowest_nonlinear_freq', '1500000')
        writes = dict((p.name, v) for p, v, _ in quiet.desired('amd-generic'))
        self.assertEqual(writes['energy_performance_preference'], 'power')
        self.assertEqual(writes['scaling_max_freq'], '2800000')

    def intel_domain(self, status='active', min_perf='20', epp='performance balance_performance balance_power power'):
        self.domain(0, driver='intel_pstate', epp=epp)
        self.put('/sys/devices/system/cpu/intel_pstate/status', status)
        self.put('/sys/devices/system/cpu/intel_pstate/min_perf_pct', min_perf)
        self.put('/sys/devices/system/cpu/intel_pstate/max_perf_pct', '100')

    def test_intel_passive_is_refused_without_writes(self):
        self.intel_domain(status='passive')
        before = self.tree()
        with self.assertRaisesRegex(ValueError, 'not active'):
            quiet.desired('intel')
        self.assertEqual(self.tree(), before)

    def test_intel_clamps_max_perf_above_min_perf_and_sets_epp(self):
        self.intel_domain(min_perf='80')
        writes = dict((p.name, v) for p, v, _ in quiet.desired('intel'))
        self.assertEqual(writes['scaling_governor'], 'powersave')
        self.assertEqual(writes['energy_performance_preference'], 'power')
        self.assertEqual(writes['max_perf_pct'], '80')

    def test_intel_applies_policy_max_perf_pct(self):
        self.intel_domain(min_perf='20')
        writes = dict((p.name, v) for p, v, _ in quiet.desired('intel'))
        self.assertEqual(writes['max_perf_pct'], str(quiet.INTEL_MAX_PERF_PERCENT))

    def test_intel_without_hwp_epp_still_applies_governor_and_max_perf(self):
        self.intel_domain(min_perf='20')
        base = self.root / 'sys/devices/system/cpu/cpufreq/policy0'
        (base / 'energy_performance_available_preferences').unlink()
        (base / 'energy_performance_preference').unlink()
        writes = dict((p.name, v) for p, v, _ in quiet.desired('intel'))
        self.assertEqual(writes, {
            'scaling_governor': 'powersave',
            'scaling_min_freq': '1219513',
            'max_perf_pct': str(quiet.INTEL_MAX_PERF_PERCENT),
        })

    def apple_domain(self, boost='1'):
        self.put('/sys/class/dmi/id/product_name', 'Mac14,13')
        base = '/sys/devices/system/cpu/cpufreq/policy0/'
        self.put(base + 'scaling_driver', 'apple-cpufreq')
        self.put(base + 'scaling_available_governors', 'ondemand schedutil performance')
        self.put(base + 'scaling_governor', 'ondemand')
        self.put(base + 'boost', boost, mode=0o644)
        self.put(base + 'scaling_boost_frequencies', '3504000')
        # The performance cores of an M2 Max.
        self.put(base + 'scaling_available_frequencies', '702000 1788000 2184000 2388000 2592000 2988000 3264000 ')
        self.put(base + 'cpuinfo_min_freq', '702000')
        self.put(base + 'scaling_max_freq', '3264000')

    def test_apple_uses_schedutil_disables_boost_and_leaves_fans_to_firmware(self):
        self.apple_domain(boost='1')
        self.put('/sys/module/macsmc_hwmon/parameters/fan_control', 'N')
        self.put('/sys/class/hwmon/hwmon2/fan1_target', '994')
        self.put('/sys/class/hwmon/hwmon2/fan1_max', '3500')
        writes = quiet.desired('apple')
        self.assertEqual([(path.name, value) for path, value, _ in writes],
                         [('scaling_governor', 'schedutil'), ('boost', '0'), ('scaling_max_freq', '3264000')])

    def main(self, *arguments):
        with patch.object(sys, 'argv', ['quiet-cpu.py', *arguments]), \
                contextlib.redirect_stdout(io.StringIO()) as out:
            quiet.main()
        return out.getvalue().strip()

    def clock(self, index=0):
        return int((self.root / f'sys/devices/system/cpu/cpufreq/policy{index}/scaling_max_freq').read_text())

    def test_apple_main_inspect_detects_drift_and_convergence(self):
        self.apple_domain(boost='1')
        self.assertEqual(self.main('apple', '--inspect'), 'drift')
        self.main('apple')
        self.assertEqual(self.main('apple', '--inspect'), 'converged')
        self.assertEqual((self.root / 'sys/devices/system/cpu/cpufreq/policy0/boost').read_text(), '0')

    def test_a_hot_worker_is_held_below_its_ceiling_and_gets_all_of_it_back(self):
        self.domain(1)
        self.main('amd')
        for percent, clock in ((90, 2340000), (75, 1950000), (100, 2600000)):
            self.assertTrue(quiet.hold(percent))
            self.assertEqual((self.clock(), self.clock(1)), (clock, clock))
        self.assertFalse(self.inside(quiet.HELD).exists())

    def test_the_ceiling_of_a_hold_is_the_declared_one_however_often_it_is_set(self):
        # Measured from the present clock, each restart of the guard would
        # lower it further, and a crash would leave it there for good.
        self.main('amd')
        for _ in range(3):
            quiet.hold(80)
            self.main('amd')
            self.assertEqual(self.clock(), 2080000)
        quiet.hold(100)
        self.assertEqual(self.clock(), 2600000)

    def test_a_held_clock_is_no_drift_but_any_other_setting_is(self):
        self.main('amd')
        quiet.hold(80)
        self.assertEqual(self.main('amd', '--inspect'), 'converged')
        # The guard is just moving it.
        clock = self.put('/sys/devices/system/cpu/cpufreq/policy0/scaling_max_freq', '2132000')
        self.assertEqual(self.main('amd', '--inspect'), 'converged')
        clock.write_text('3000000')
        self.assertEqual(self.main('amd', '--inspect'), 'drift')
        clock.write_text('2080000')
        self.put('/sys/devices/system/cpu/cpufreq/policy0/energy_performance_preference', 'performance')
        self.assertEqual(self.main('amd', '--inspect'), 'drift')
        self.main('amd')
        quiet.hold(100)
        clock.write_text('2080000')
        self.assertEqual(self.main('amd', '--inspect'), 'drift')

    def test_a_hold_stops_at_the_lowest_clock_of_the_hardware(self):
        self.main('amd')
        quiet.hold(5)
        self.assertEqual(self.clock(), 1219513)

    def test_a_hold_takes_the_steps_of_the_hardware(self):
        self.apple_domain(boost='0')
        self.main('apple')
        # 75% is 2448 MHz. The driver would take the step below by itself, and
        # the check would then see a clock nobody asked for.
        for percent, clock in ((75, 2388000), (5, 702000), (100, 3264000)):
            quiet.hold(percent)
            self.assertEqual(self.clock(), clock)

    def test_intel_is_held_by_its_share_of_the_highest_performance(self):
        self.intel_domain(min_perf='20')
        self.main('intel')
        share = self.root / 'sys/devices/system/cpu/intel_pstate/max_perf_pct'
        for percent, expected in ((80, '60'), (10, '20'), (100, '75')):
            quiet.hold(percent)
            self.assertEqual(share.read_text(), expected)

    def test_without_a_declared_ceiling_nothing_is_held(self):
        # A virtual machine, or a worker after quiet-rollback.yml.
        before = self.tree()
        self.assertFalse(quiet.hold(80))
        self.assertEqual(self.tree(), before)
        # Nor does an old hold wait for the next ceiling.
        self.put(quiet.HELD, '80')
        self.assertFalse(quiet.hold(100))
        self.assertFalse(self.inside(quiet.HELD).exists())

    def test_the_guard_may_write_where_the_hold_is_recorded(self):
        # Its unit leaves it this folder and no other one under /run.
        guard = (SCRIPT.parent / 'pressure-guard.py').read_text()
        self.assertIn(f"RUNTIME = Path('{Path(quiet.HELD).parent}')", guard)


if __name__ == '__main__':
    unittest.main()
