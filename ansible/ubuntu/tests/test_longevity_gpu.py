"""Safety boundaries for GPU longevity power-limit controls."""
import contextlib
import importlib.util
import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


REPO_ROOT = Path(__file__).resolve().parents[3]
SCRIPT = Path(__file__).resolve().parents[1] / 'longevity-gpu.py'
POLICY = json.loads((REPO_ROOT / 'ansible/ubuntu/policy.json').read_text())['longevity']['gpu']
spec = importlib.util.spec_from_file_location('longevity_gpu', SCRIPT)
gpu = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gpu)


# An idle RTX PRO 6000 Blackwell Max-Q with ECC switched off, as driver
# 620.85.02 describes it. Only its power limits are made up.
HEALTHY = {
    'persistence_mode': 'Disabled',
    'power.limit': '400.00',
    'power.default_limit': '400.00',
    'power.min_limit': '320.00',
    'temperature.gpu': '39.45',
    'gpu_recovery_action': 'None',
    'ecc.errors.uncorrected.volatile.total': '[N/A]',
    'remapped_rows.failure': 'No',
    'clocks_event_reasons_counters.sw_thermal_slowdown': '0',
    'clocks_event_reasons_counters.hw_thermal_slowdown': '0',
    'clocks_event_reasons_counters.hw_power_brake_slowdown': '0',
}


class Driver:
    """An nvidia-smi for the adapter to start, and the driver behind it."""

    def __init__(self, pass_time):
        self.pass_time = pass_time
        self.gpus = {'0': {}}  # what differs from a healthy one
        self.unknown = ()  # fields a later driver has
        self.starts_after = 0  # questions it fails while the driver loads
        self.refuses = ()
        self.hangs = False
        self.calls = []
        self.scopes = []  # what each question was started with

    def __call__(self, argv, **_options):
        asked = argv.index('/usr/bin/nvidia-smi')
        self.scopes.append(argv[:asked])
        self.calls.append(argv[asked + 1:])
        return Asked(self, argv[asked + 1:])

    def answer(self, arguments):
        if arguments[0].startswith('--query-gpu='):
            self.starts_after -= 1
            if self.starts_after >= 0 or not self.gpus:
                return 9, ''
            fields = arguments[0].removeprefix('--query-gpu=').split(',')
            if any(field in self.unknown for field in fields):
                return 2, 'Field "gpu_recovery_action" is not a valid field to query.\n'
            return 0, ''.join(
                ', '.join({'index': index, **HEALTHY, **gpu}[field] for field in fields) + '\n'
                for index, gpu in self.gpus.items()
            )
        _, index, change, value = arguments
        if index in self.refuses:
            return 4, ''
        self.gpus[index].update({'persistence_mode': 'Enabled'} if change == '-pm' else {'power.limit': value})
        return 0, ''


class Asked:
    """One started nvidia-smi. Stuck in the driver, it outlives its kill, and
    whoever waits for it without a limit waits for ever."""

    def __init__(self, driver, arguments):
        self.driver = driver
        self.arguments = arguments
        self.killed = False

    def wait(self, timeout=None):
        if self.driver.hangs:
            if timeout is None or self.killed:
                raise AssertionError('This would wait for ever.')
            self.driver.pass_time(timeout)
            raise subprocess.TimeoutExpired('nvidia-smi', timeout)
        code, printed = self.driver.answer(self.arguments)
        self.stdout = io.StringIO(printed)
        return code

    def kill(self):
        self.killed = True


class LongevityGpuSafety(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.patch = patch.object(gpu, 'Path', lambda p: self.root / str(p).lstrip('/'))
        self.patch.start()
        self.addCleanup(self.patch.stop)

    def put(self, name, value, mode=0o644):
        p = self.root / name.lstrip('/')
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(value)
        p.chmod(mode)
        return p

    def amd_gpu(self, card='card0', hwmon='hwmon0', current=300_000_000, default=300_000_000, minimum=250_000_000):
        base = f'/sys/class/drm/{card}/device/hwmon/{hwmon}/'
        self.put(base + 'name', 'amdgpu')
        self.put(base + 'power1_cap', str(current))
        self.put(base + 'power1_cap_default', str(default))
        self.put(base + 'power1_cap_min', str(minimum))
        return self.root / (base + 'power1_cap').lstrip('/')

    def test_defaults_match_ubuntu_policy(self):
        self.assertEqual(gpu.DEFAULT_NVIDIA_PERCENT, POLICY['nvidiaPowerLimitPercent'])
        self.assertEqual(gpu.DEFAULT_AMD_PERCENT, POLICY['amdPowerCapPercent'])

    def test_not_applicable_without_controllable_gpu(self):
        # iGPU exposes power1_input but no power1_cap_default.
        self.put('/sys/class/drm/card1/device/hwmon/hwmon1/name', 'amdgpu')
        self.put('/sys/class/drm/card1/device/hwmon/hwmon1/power1_input', '20000')
        with patch.object(gpu, '_nvidia_binary', return_value=None), \
                patch.object(sys, 'argv', ['longevity-gpu.py', '--inspect']), \
                contextlib.redirect_stdout(io.StringIO()) as out:
            gpu.main()
        self.assertEqual(out.getvalue().strip(), 'not-applicable')

    def test_amd_clamps_to_minimum_applies_and_rolls_back(self):
        cap = self.amd_gpu(current=300_000_000, default=300_000_000, minimum=250_000_000)
        with patch.object(gpu, '_nvidia_binary', return_value=None):
            with patch.object(sys, 'argv', ['longevity-gpu.py', '--inspect']), \
                    contextlib.redirect_stdout(io.StringIO()) as out:
                gpu.main()
            self.assertEqual(out.getvalue().strip(), 'drift')
            self.assertEqual(cap.read_text(), '300000000')

            with patch.object(sys, 'argv', ['longevity-gpu.py']), \
                    contextlib.redirect_stdout(io.StringIO()) as out:
                gpu.main()
            self.assertEqual(out.getvalue().strip(), 'drift')
            # 75% of 300W is 225W, clamped up to min 250W.
            self.assertEqual(cap.read_text(), '250000000')

            with patch.object(sys, 'argv', ['longevity-gpu.py', '--inspect']), \
                    contextlib.redirect_stdout(io.StringIO()) as out:
                gpu.main()
            self.assertEqual(out.getvalue().strip(), 'converged')

            with patch.object(sys, 'argv', ['longevity-gpu.py', '--rollback']), \
                    contextlib.redirect_stdout(io.StringIO()) as out:
                gpu.main()
            self.assertEqual(out.getvalue().strip(), 'drift')
            self.assertEqual(cap.read_text(), '300000000')

    def nvidia(self, on_bus=True):
        """A worker with NVIDIA's tools, and by default with a GPU."""
        driver = Driver(self.pass_time)
        if on_bus:
            self.put('/sys/bus/pci/devices/0000:07:00.0/vendor', '0x10de\n')
            self.put('/sys/bus/pci/devices/0000:07:00.0/class', '0x030000\n')
        for target, name, value in (
            (gpu, '_nvidia_binary', lambda: '/usr/bin/nvidia-smi'),
            (gpu.subprocess, 'Popen', driver),
            (gpu.time, 'sleep', self.pass_time),
            (gpu.time, 'monotonic', lambda: self.clock),
            (gpu.time, 'time', lambda: self.clock),
        ):
            patcher = patch.object(target, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        return driver

    clock = 1_000_000.0

    def pass_time(self, seconds):
        self.clock += seconds

    def run_gpu(self, *arguments):
        with patch.object(sys, 'argv', ['longevity-gpu.py', *arguments]), \
                contextlib.redirect_stdout(io.StringIO()) as out:
            code = gpu.main()
        return code, out.getvalue().strip()

    def boot(self):
        """What the unit runs at each start of the worker, and in converge."""
        (self.root / 'run').mkdir(exist_ok=True)
        return self.run_gpu('--reboot-request', '/run/reboot', '--reboots', '/reboots.json')

    def reboot_asked(self):
        return (self.root / 'run/reboot').exists()

    def reboot(self):
        (self.root / 'run/reboot').unlink()
        self.pass_time(600)
        return self.boot()

    def test_nvidia_clamps_skips_na_enables_persistence_and_rolls_back(self):
        driver = self.nvidia()
        driver.gpus['1'] = {'power.limit': '[N/A]', 'power.default_limit': '[N/A]', 'power.min_limit': '[N/A]'}

        self.assertEqual(self.run_gpu('--inspect'), (0, 'drift'))
        self.assertEqual(len(driver.calls), 1)

        self.assertEqual(self.run_gpu(), (0, 'drift'))
        self.assertIn(['-i', '0', '-pm', '1'], driver.calls)
        self.assertIn(['-i', '0', '-pl', '320.0'], driver.calls)
        self.assertEqual(self.run_gpu('--inspect'), (0, 'converged'))

        driver.calls.clear()
        self.assertEqual(self.run_gpu('--rollback'), (0, 'drift'))
        self.assertIn(['-i', '0', '-pl', '400.0'], driver.calls)
        self.assertEqual(driver.gpus['0']['power.limit'], '400.0')

    def test_a_driver_that_hangs_is_left_alone_and_the_worker_goes_on(self):
        driver = self.nvidia()
        driver.hangs = True
        self.assertEqual(self.run_gpu('--inspect'), (0, 'unresponsive'))
        began = self.clock
        driver.calls.clear()
        self.assertEqual(self.health()['fault'], 'unresponsive')
        self.assertEqual(len(driver.calls), 1, 'it did not refuse the question')
        # hardware-health.py gives it 13 seconds.
        self.assertLessEqual(self.clock - began, 11)
        self.assertEqual(self.boot(), (1, 'unresponsive, asked for a reboot'))

    def test_no_second_nvidia_smi_joins_one_that_is_stuck(self):
        driver = self.nvidia()
        self.put('/proc/4242/status', 'Name:\tnvidia-smi\nState:\tD (disk sleep)\nSigPnd:\t0000000000000100\n')
        self.assertEqual(self.run_gpu('--inspect'), (0, 'unresponsive'))
        self.assertEqual(self.boot(), (1, 'unresponsive, asked for a reboot'))
        self.assertEqual(driver.calls, [])

        # One at work has no signal to take; one that ended took its own.
        self.put('/proc/4242/status', 'Name:\tnvidia-smi\nState:\tS (sleeping)\nSigPnd:\t0000000000000000\n')
        self.put('/proc/4243/status', 'Name:\tother\nState:\tD (disk sleep)\nSigPnd:\t0000000000000100\n')
        self.assertEqual(self.run_gpu('--inspect'), (0, 'drift'))

    def test_a_question_that_gets_stuck_holds_up_only_its_own_scope(self):
        # Inside the pull's service it made every pull end minutes later, as failed.
        driver = self.nvidia()
        for user, words in ((0, ['--scope']), (1000, ['--user', '--scope'])):
            self.put(f'/run/user/{user}/systemd/private', '')
            with patch.object(gpu.os, 'getuid', return_value=user):
                self.run_gpu('--health')
            self.assertEqual(driver.scopes[-1][:len(words) + 1], ['/usr/bin/systemd-run', *words])
            self.assertEqual(driver.scopes[-1][-1], '--')
        with patch.object(gpu.os, 'getuid', return_value=1001):
            self.assertEqual(self.health()['temperaturesC'], [39.45])
        self.assertEqual(driver.scopes[-1], [], 'a user without a systemd of their own asks without one')

    def test_a_gpu_that_refuses_its_limit_keeps_no_other_from_theirs(self):
        driver = self.nvidia()
        driver.gpus['1'] = {'persistence_mode': 'Enabled'}
        driver.refuses = ('0',)
        cap = self.amd_gpu()
        code, said = self.boot()
        self.assertEqual((code, said), (1, 'drift, and the driver refused a limit'))
        self.assertEqual(driver.gpus['1']['power.limit'], '320.0')
        self.assertEqual(cap.read_text(), '250000000')
        self.assertFalse(self.reboot_asked(), 'a reboot does not change what a GPU accepts')

    def test_a_driver_still_loading_at_boot_gets_the_limit_and_no_reboot(self):
        driver = self.nvidia()
        driver.starts_after = 5
        self.assertEqual(self.boot(), (0, 'drift'))
        self.assertEqual(driver.gpus['0']['power.limit'], '320.0')
        self.assertFalse(self.reboot_asked())

    def test_the_wait_for_the_driver_ends_before_the_unit_is_stopped(self):
        driver = self.nvidia()
        driver.starts_after = 10_000
        began = self.clock
        self.assertEqual(self.boot(), (1, 'unresponsive, asked for a reboot'))
        # One question can start as the wait ends, and two changes can follow.
        longest = self.clock - began + 3 * gpu.APPLY_SECONDS
        self.assertLessEqual(longest, 120)

    def test_a_gpu_that_is_gone_gets_one_reboot(self):
        driver = self.nvidia(on_bus=False)
        driver.gpus.clear()
        self.assertEqual(self.run_gpu('--inspect'), (0, 'missing'))
        self.assertFalse(self.reboot_asked(), 'looking asks for nothing')
        self.assertEqual(self.boot(), (1, 'missing, asked for a reboot'))
        self.assertTrue(self.reboot_asked())
        for _ in range(3):
            self.assertEqual(self.reboot(), (1, 'missing'))
            self.assertFalse(self.reboot_asked())
            self.pass_time(30 * 24 * 3600)
            (self.root / 'run/reboot').touch()

    def test_a_gpu_that_came_back_gets_another_reboot_a_day_later(self):
        driver = self.nvidia(on_bus=False)
        gpus = dict(driver.gpus)
        driver.gpus = {}
        self.boot()
        driver.gpus = gpus
        self.assertEqual(self.reboot(), (0, 'drift'))
        driver.gpus = {}
        self.assertEqual(self.boot(), (1, 'missing'))
        self.assertFalse(self.reboot_asked(), 'a loose cable must not reboot the worker all day')
        self.pass_time(24 * 3600)
        self.assertEqual(self.boot(), (1, 'missing, asked for a reboot'))

    def test_a_gpu_that_came_back_by_itself_withdraws_the_reboot(self):
        driver = self.nvidia(on_bus=False)
        gpus = dict(driver.gpus)
        driver.gpus = {}
        self.boot()
        driver.gpus = gpus
        self.assertEqual(self.boot(), (0, 'drift'))
        self.assertFalse(self.reboot_asked())

    def test_no_reboot_that_could_not_be_remembered(self):
        driver = self.nvidia(on_bus=False)
        driver.gpus = {}
        with patch.object(gpu.os, 'fsync', side_effect=OSError('read-only file system')):
            self.assertEqual(self.boot(), (1, 'missing'))
        self.assertFalse(self.reboot_asked())

    def test_a_worker_without_nvidia_tools_misses_no_gpu(self):
        self.put('/sys/bus/pci/devices/0000:07:00.0/vendor', '0x10de\n')
        self.put('/sys/bus/pci/devices/0000:07:00.0/class', '0x030000\n')
        with patch.object(gpu, '_nvidia_binary', return_value=None):
            self.assertEqual(self.run_gpu('--inspect'), (0, 'not-applicable'))
            self.assertEqual(self.boot(), (0, 'not-applicable'))
            self.assertEqual(self.health()['fault'], None)

    def health(self):
        code, said = self.run_gpu('--health')
        self.assertEqual(code, 0)
        return json.loads(said)

    def test_a_healthy_gpu_reports_nothing_wrong(self):
        self.nvidia()
        self.assertEqual(self.health(), {
            'fault': None,
            'temperaturesC': [39.45],
            'memoryErrors': None,
            'memoryFailing': False,
            'hotSeconds': 0,
            'powerBrakeSeconds': 0,
            'narrowLinks': [],
        })

    def test_health_is_the_worst_of_all_gpus(self):
        driver = self.nvidia()
        driver.gpus['1'] = {
            'temperature.gpu': '[N/A]',
            'ecc.errors.uncorrected.volatile.total': '2',
            'clocks_event_reasons_counters.sw_thermal_slowdown': '59999999',
            'clocks_event_reasons_counters.hw_power_brake_slowdown': '61000000',
        }
        driver.gpus['2'] = {
            'temperature.gpu': '74.5',
            'ecc.errors.uncorrected.volatile.total': '1',
            'remapped_rows.failure': 'Yes',
            'clocks_event_reasons_counters.hw_thermal_slowdown': '125000000',
        }
        self.assertEqual(self.health(), {
            'fault': None,
            'temperaturesC': [39.45, 74.5],
            'memoryErrors': 3,
            'memoryFailing': True,
            'hotSeconds': 125,
            'powerBrakeSeconds': 61,
            'narrowLinks': [],
        })
        del driver.gpus['2']
        self.assertEqual(self.health()['hotSeconds'], 59)

    def test_a_driver_that_does_not_know_a_field_still_answers_the_rest(self):
        driver = self.nvidia()
        driver.unknown = ('gpu_recovery_action',)
        self.assertEqual(self.health(), {
            'fault': None,
            'temperaturesC': [39.45],
            'memoryErrors': None,
            'memoryFailing': False,
            'hotSeconds': None,
            'powerBrakeSeconds': None,
            'narrowLinks': [],
        })
        self.assertEqual(self.boot(), (0, 'drift'))
        self.assertEqual(self.run_gpu('--inspect'), (0, 'converged'))

    def test_a_gpu_whose_driver_asks_for_a_reset_gets_one_reboot(self):
        driver = self.nvidia()
        for action in (
            'Reset', 'Reboot', 'Drain P2P', 'Drain and Reset', 'Bus Reset', 'System Reboot', 'Recover IMEX Domain',
        ):
            driver.gpus['0'] = {'gpu_recovery_action': action}
            self.assertEqual(self.run_gpu('--inspect'), (0, 'needs-reset'), action)
            self.assertEqual(self.health()['fault'], 'needs-reset', action)
        self.assertEqual(self.boot(), (1, 'needs-reset, asked for a reboot'))
        self.assertEqual(driver.gpus['0']['power.limit'], '320.0', 'it keeps its limit until then')
        self.assertEqual(self.reboot(), (1, 'needs-reset'))
        self.assertFalse(self.reboot_asked())

    def test_one_gpu_that_needs_a_reset_among_others_is_enough(self):
        driver = self.nvidia()
        for words in ('[GPU requires reset]', '[GPU is lost]'):
            driver.gpus['1'] = dict.fromkeys(HEALTHY, words)
            self.assertEqual(self.run_gpu('--inspect'), (0, 'needs-reset'), words)
            health = self.health()
            self.assertEqual((health['fault'], health['temperaturesC']), ('needs-reset', [39.45]), words)

    def test_a_driver_that_names_no_action_asks_for_none(self):
        driver = self.nvidia()
        for action in ('None', 'N/A', '[N/A]', '[Not Supported]', '[Unknown Error]'):
            driver.gpus['0'] = {'gpu_recovery_action': action}
            self.assertEqual(self.run_gpu('--inspect'), (0, 'drift'), action)
            self.assertEqual(self.health()['fault'], None, action)

    def link(self, lanes, model='0x2bb4'):
        self.put('/sys/bus/pci/devices/0000:07:00.0/device', f'{model}\n')
        self.put('/sys/bus/pci/devices/0000:07:00.0/current_link_width', f'{lanes}\n')
        return self.health()['narrowLinks']

    def test_a_link_with_fewer_lanes_than_before_is_reported(self):
        self.nvidia()
        (self.root / 'var/lib/homelab-longevity-gpu').mkdir(parents=True)
        self.assertEqual(self.link(2), [], 'there is nothing to compare it with yet')
        self.link(4)
        self.boot()
        self.assertEqual(self.link(4), [])
        self.assertEqual(self.link(1), [{'lanes': 1, 'widest': 4}])
        self.boot()
        self.assertEqual(self.link(1), [{'lanes': 1, 'widest': 4}], 'a start does not make it normal')
        self.assertEqual(self.link(1, model='0x2b85'), [], 'another card has a link of its own')
        self.link(8)
        self.run_gpu('--inspect')
        self.assertEqual(self.link(4), [], 'looking remembers nothing')
        self.link(8)
        self.boot()
        self.assertEqual(self.link(4), [{'lanes': 4, 'widest': 8}])

    def test_a_link_nobody_can_judge_is_not_reported(self):
        self.nvidia()
        self.link(4)
        self.assertEqual(self.boot(), (0, 'drift'), 'without its directory it remembers nothing')
        self.assertEqual(self.link(1), [])
        (self.root / 'var/lib/homelab-longevity-gpu').mkdir(parents=True)
        for unreadable in ('', '[]', '{"0000:07:00.0 0x2bb4": null}'):
            self.put('/var/lib/homelab-longevity-gpu/links.json', unreadable)
            self.assertEqual(self.link(1), [], unreadable)
        self.link(63)
        self.boot()
        self.assertEqual(self.link(4), [], 'a GPU that fell off the bus reads as 63 lanes')
        self.boot()
        self.assertEqual(self.link(0), [], 'and one without a link as none')


if __name__ == '__main__':
    unittest.main()
