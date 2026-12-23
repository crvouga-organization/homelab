"""Run the dashboard shell probe against proc fixtures with no inventory tools."""
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


PROBE = Path(__file__).resolve().parents[2] / 'net/remote-probe.sh'


class DashboardProbe(unittest.TestCase):
    def test_only_pressure_load_and_memory_are_needed(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'uname').write_text('#!/bin/sh\necho Linux\n')
            (root / 'uname').chmod(0o700)
            (root / 'awk').symlink_to(shutil.which('awk'))
            (root / 'pressure').mkdir()
            (root / 'pressure/cpu').write_text('some avg10=4.50 avg60=2.00\n')
            (root / 'pressure/io').write_text('some avg10=30.00\nfull avg10=7.50\n')
            (root / 'pressure/memory').write_text('some avg10=0.00\n')
            (root / 'loadavg').write_text('1.50 0.75 1.00\n')
            (root / 'meminfo').write_text('MemTotal: 1000 kB\nMemAvailable: 750 kB\n')
            result = subprocess.run(
                ['/bin/sh', '-s', '--', 'dashboard'], env={'PATH': directory},
                input=PROBE.read_text().replace('/proc/', directory + '/'),
                capture_output=True, text=True, check=True,
            )
            self.assertEqual(result.stderr, '')
            self.assertCountEqual(result.stdout.splitlines(), [
                'cpupressure=4.50', 'memorypressure=0.00', 'iopressure=30.00',
                'iofull=7.50', 'load=1.50', 'memfree=75',
            ])
