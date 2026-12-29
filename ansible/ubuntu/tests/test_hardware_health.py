"""Unit tests for the read-only hardware health telemetry reader."""
import importlib.util
import io
import json
import subprocess
import tempfile
import time
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / 'hardware-health.py'
spec = importlib.util.spec_from_file_location('hardware_health', SCRIPT)
hh = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hh)


class HardwareHealthTelemetry(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.patch = patch.object(hh, 'Path', lambda p: self.root / str(p).lstrip('/'))
        self.patch.start()
        self.addCleanup(self.patch.stop)
        self.adapter = patch.object(hh.subprocess, 'run', side_effect=FileNotFoundError)
        self.adapter.start()
        self.addCleanup(self.adapter.stop)

    def nvidia(self, answer):
        """What homelab-longevity-gpu.py --health prints."""
        return patch.object(hh.subprocess, 'run', return_value=SimpleNamespace(stdout=answer))

    def put(self, name, value):
        p = self.root / name.lstrip('/')
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(value)
        return p

    def test_empty_sysfs_returns_nulls(self):
        data = hh.collect()
        self.assertEqual(data, {
            'cpuMaxC': None,
            'gpuMaxC': None,
            'gpuFault': None,
            'gpuMemoryErrors': None,
            'gpuMemoryFailing': None,
            'gpuHotSeconds': None,
            'gpuPowerBrakeSeconds': None,
            'gpuNarrowLinks': None,
            'dimmMaxC': None,
            'driveMaxC': None,
            'edacCorrectable': None,
            'edacUncorrectable': None,
            'cpuThrottleCount': None,
            'pcieErrors': [],
            'pcieUnseen': False,
        })

    def test_what_the_longevity_service_saw_comes_with_it(self):
        self.put('/usr/local/lib/homelab-longevity.py', '')
        # Right after an update the service has not reported a rise yet.
        for seen, rise in [({}, None), ({'coolingRiseC': None}, None), ({'coolingRiseC': 12.5}, 12.5)]:
            self.put('/run/homelab-longevity/status.json',
                     json.dumps(dict(sampledAt=time.time(), overBudget=False, drives={}, **seen)))
            with redirect_stdout(io.StringIO()) as printed:
                hh.main()
            reading = json.loads(printed.getvalue())
            self.assertEqual((reading['coolingRiseC'], reading['guardStale']), (rise, False))

    def test_reads_hwmon_edac_throttle_and_nvidia_ignoring_nvme_hotspots(self):
        self.put('/sys/class/hwmon/hwmon0/name', 'k10temp')
        self.put('/sys/class/hwmon/hwmon0/temp1_input', '65875')
        self.put('/sys/class/hwmon/hwmon1/name', 'coretemp')
        self.put('/sys/class/hwmon/hwmon1/temp1_input', '71200')
        self.put('/sys/class/hwmon/hwmon2/name', 'amdgpu')
        self.put('/sys/class/hwmon/hwmon2/temp1_input', '64000')
        self.put('/sys/class/hwmon/hwmon3/name', 'spd5118')
        self.put('/sys/class/hwmon/hwmon3/temp1_input', '55250')
        self.put('/sys/class/hwmon/hwmon4/name', 'nvme')
        self.put('/sys/class/hwmon/hwmon4/temp1_input', '48000')
        self.put('/sys/class/hwmon/hwmon4/temp2_input', '92000')
        self.put('/sys/devices/system/edac/mc/mc0/ce_count', '2')
        self.put('/sys/devices/system/edac/mc/mc0/ue_count', '0')
        self.put('/sys/devices/system/edac/mc/mc1/ce_count', '3')
        self.put('/sys/devices/system/edac/mc/mc1/ue_count', '1')
        self.put('/sys/devices/system/cpu/cpu0/thermal_throttle/package_throttle_count', '4')
        self.put('/sys/devices/system/cpu/cpu1/thermal_throttle/core_throttle_count', '1')

        with self.nvidia(
            '{"fault": null, "temperaturesC": [0.0, 74.5], "memoryErrors": 2, "memoryFailing": true, '
            '"hotSeconds": 125, "powerBrakeSeconds": 61, "narrowLinks": [{"lanes": 1, "widest": 4}]}'
        ):
            data = hh.collect()

        self.assertEqual(data, {
            'cpuMaxC': 71.2,
            'gpuMaxC': 74.5,
            'gpuFault': None,
            'gpuMemoryErrors': 2,
            'gpuMemoryFailing': True,
            'gpuHotSeconds': 125,
            'gpuPowerBrakeSeconds': 61,
            'gpuNarrowLinks': [{'lanes': 1, 'widest': 4}],
            'dimmMaxC': 55.2,
            'driveMaxC': 48.0,
            'edacCorrectable': 5,
            'edacUncorrectable': 1,
            'cpuThrottleCount': 5,
            'pcieErrors': [],
            'pcieUnseen': False,
        })

    def device(self, address, correctable=0, nonfatal=0, fatal=0, model=None, driver=None):
        """A PCI device with its error counters, which end with their total."""
        home = f'/sys/bus/pci/devices/{address}'
        for kind, unit, count in [('correctable', 'COR', correctable), ('nonfatal', 'NONFATAL', nonfatal),
                                  ('fatal', 'FATAL', fatal)]:
            self.put(f'{home}/aer_dev_{kind}', f'First {count // 3}\nSecond {count - count // 3}\nTOTAL_ERR_{unit} {count}\n')
        if model:
            self.put(f'{home}/nvme/nvme0/model', model)
        if driver:
            self.put(f'/sys/bus/pci/drivers/{driver}/bind', '')
            (self.root / home.lstrip('/') / 'driver').symlink_to(self.root / f'sys/bus/pci/drivers/{driver}')

    def test_errors_on_a_link_are_those_of_both_its_ends(self):
        self.put('/proc/uptime', f'{3 * 86400}.12 9000.00')
        self.device('0000:00:01.2', correctable=39, driver='pcieport')
        # What hangs on a port is found below it, next to the port's own services.
        self.put('/sys/bus/pci/devices/0000:00:01.2/0000:00:01.2:pcie010/uevent', '')
        self.put('/sys/bus/pci/devices/0000:00:01.2/0000:08:00.0/nvme/nvme0/model', 'A drive   \n')
        self.device('0000:08:00.0', correctable=300, model='A drive   \n')
        self.device('0000:09:00.0', model='A sound drive')
        self.device('0000:07:00.0', nonfatal=1, fatal=1, driver='nvidia')
        self.device('0000:05:00.0', correctable=6)
        self.assertEqual(hh.collect()['pcieErrors'], [
            dict(device='A drive at 0000:08:00.0', repeatedPerDay=113, lost=0),
            dict(device='device at 0000:05:00.0', repeatedPerDay=2, lost=0),
            dict(device='nvidia at 0000:07:00.0', repeatedPerDay=0, lost=2),
        ])

    def test_a_few_errors_right_after_the_start_are_not_many_a_day(self):
        self.device('0000:08:00.0', correctable=10, model='A drive')
        for uptime in ('600.00 1.00', None):
            if uptime:
                self.put('/proc/uptime', uptime)
            self.assertEqual(hh.collect()['pcieErrors'][0]['repeatedPerDay'], 10)

    def test_a_kernel_that_was_told_to_ignore_the_errors_counts_none(self):
        for options, unseen in [('root=UUID=1 ro quiet', False), ('ro pcie_aspm=off quiet', True), ('pci=noaer', True),
                                ('ro pci=nomsi,noaer quiet', True), ('pcie_aspm=force', False), ('xpci=noaer', False)]:
            self.put('/proc/cmdline', options + '\n')
            self.assertEqual(hh.collect()['pcieUnseen'], unseen, options)

    def test_a_gpu_fault_leaves_the_other_sensors_readable(self):
        self.put('/sys/class/hwmon/hwmon0/name', 'k10temp')
        self.put('/sys/class/hwmon/hwmon0/temp1_input', '65875')
        with self.nvidia('{"fault": "unresponsive", "temperaturesC": []}'):
            data = hh.collect()
        self.assertEqual((data['gpuFault'], data['gpuMaxC'], data['cpuMaxC']), ('unresponsive', None, 65.9))
        # An adapter that fails or takes too long says nothing of the GPU.
        for failure in (subprocess.CalledProcessError(2, 'python3'), subprocess.TimeoutExpired('python3', 13)):
            with patch.object(hh.subprocess, 'run', side_effect=failure):
                data = hh.collect()
            self.assertEqual((data['gpuFault'], data['cpuMaxC']), (None, 65.9))

    def test_deduplicates_package_and_core_throttle_counters_across_smt_siblings(self):
        for cpu, core_id, core_count in (
            ('cpu0', '0', '2'),
            ('cpu1', '0', '2'),
            ('cpu2', '1', '1'),
            ('cpu3', '1', '1'),
        ):
            self.put(f'/sys/devices/system/cpu/{cpu}/topology/physical_package_id', '0')
            self.put(f'/sys/devices/system/cpu/{cpu}/topology/core_id', core_id)
            self.put(f'/sys/devices/system/cpu/{cpu}/thermal_throttle/package_throttle_count', '4')
            self.put(f'/sys/devices/system/cpu/{cpu}/thermal_throttle/core_throttle_count', core_count)

        data = hh.collect()

        self.assertEqual(data['cpuThrottleCount'], 7)

    def test_reads_apple_macsmc_hwmon_by_label_without_misclassifying_nand(self):
        sensors = [
            ('1', 'NAND CH0 temp', '42000'),
            ('2', 'CPU P-Core Die', '61500'),
            ('3', 'GPU Die', '58000'),
            ('4', 'DRAM', '49000'),
            ('5', 'Battery', '35000'),
            ('6', 'Airflow', '31000'),
        ]
        self.put('/sys/class/hwmon/hwmon0/name', 'macsmc_hwmon')
        for idx, label, value in sensors:
            self.put(f'/sys/class/hwmon/hwmon0/temp{idx}_label', label)
            self.put(f'/sys/class/hwmon/hwmon0/temp{idx}_input', value)
        self.put('/sys/class/hwmon/hwmon0/temp7_input', '95000')

        data = hh.collect()

        self.assertEqual(data['cpuMaxC'], 61.5)
        self.assertEqual(data['gpuMaxC'], 58.0)
        self.assertEqual(data['dimmMaxC'], 49.0)
        self.assertEqual(data['driveMaxC'], 42.0)

        for child in (self.root / 'sys/class/hwmon/hwmon0').iterdir():
            child.unlink()
        self.put('/sys/class/hwmon/hwmon0/name', 'macsmc-hwmon')
        self.put('/sys/class/hwmon/hwmon0/temp1_label', 'NAND')
        self.put('/sys/class/hwmon/hwmon0/temp1_input', '44000')

        nand_only = hh.collect()

        self.assertEqual(nand_only['driveMaxC'], 44.0)
        self.assertIsNone(nand_only['cpuMaxC'])


if __name__ == '__main__':
    unittest.main()
