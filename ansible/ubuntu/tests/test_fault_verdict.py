"""When the service of a fault fails, and what it says then."""
import contextlib
import io
import json
import os
from pathlib import Path
import runpy
import tempfile
import time
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).parents[1]
VERDICT = runpy.run_path(str(SOURCE / 'fault-verdict.py'))
SILENT = json.loads((SOURCE / 'policy.json').read_text())['faultUnits']['silentMinutes']
NOW = 1_798_561_626


class Verdict(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.record = Path(temp.name) / 'faults.json'

    def written(self, minutes_ago, **faults):
        self.record.write_text(json.dumps(dict(version=1, faults=faults)))
        at = NOW - minutes_ago * 60
        os.utime(self.record, (at, at))

    def verdict(self, kind, up_minutes=100_000):
        with patch('sys.argv', ['fault-verdict.py', str(self.record), str(SILENT), kind]), \
             patch.object(time, 'time', return_value=NOW), \
             patch.object(time, 'monotonic', return_value=up_minutes * 60), \
             contextlib.redirect_stdout(io.StringIO()) as said:
            return VERDICT['main'](), said.getvalue().splitlines()

    def test_says_each_fault_as_a_warning(self):
        self.written(5, drives=['worker:drive-health DRIVE_FAILING', 'worker:drive-health DRIVE_WORN'], gpu=[])
        self.assertEqual(self.verdict('drives'), (1, [
            '<4>worker:drive-health DRIVE_FAILING', '<4>worker:drive-health DRIVE_WORN']))
        self.assertEqual(self.verdict('gpu'), (0, []))
        self.assertEqual(self.verdict('services'), (0, []))

    def test_a_worker_that_never_converged_has_no_fault(self):
        self.assertEqual(self.verdict('converge'), (0, []))

    def test_pulls_that_stopped_are_a_fault_of_converge_alone(self):
        self.written(SILENT, converge=[])
        self.assertEqual(self.verdict('converge'), (0, []))
        self.written(SILENT + 1, converge=[], drives=[])
        self.assertEqual(self.verdict('converge'), (1, [f'<4>No pull has ended for {SILENT} minutes.']))
        self.assertEqual(self.verdict('drives'), (0, []))

    def test_a_worker_that_was_off_gets_the_time_to_pull(self):
        self.written(3 * 24 * 60, converge=[])
        self.assertEqual(self.verdict('converge', up_minutes=SILENT), (0, []))
        self.assertEqual(self.verdict('converge', up_minutes=SILENT + 1)[0], 1)

    def test_a_record_from_the_future_is_not_old(self):
        self.written(-600, converge=[])
        self.assertEqual(self.verdict('converge'), (0, []))


if __name__ == '__main__':
    unittest.main()
