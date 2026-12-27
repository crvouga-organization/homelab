"""Pressure samples stay bounded and readable across a worker upgrade."""
import gzip
import json
import runpy
import tempfile
import unittest
from pathlib import Path

store_sample = runpy.run_path(str(Path(__file__).parents[1] / 'workload-evidence.py'))['store_sample']


class WorkloadEvidence(unittest.TestCase):
    def test_compresses_and_rotates_one_slot_at_a_time(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            for slot in ('0000', '0001'):
                (directory / f'{slot}.json').write_text('{}')
            (directory / 'latest').write_text('0\n')
            sample = {'cgroups': {f'/unit-{i}': {'memory.current': str(i)} for i in range(60)}}
            store_sample(directory, 2, sample)
            self.assertEqual((directory / 'latest').read_text(), '1\n')
            self.assertTrue((directory / '0000.json').exists())
            self.assertFalse((directory / '0001.json').exists())
            data = (directory / '0001.json.gz').read_bytes()
            self.assertEqual(json.loads(gzip.decompress(data)), sample)
            self.assertLess(len(data), len(json.dumps(sample)))

            store_sample(directory, 2, {'time': 2})
            store_sample(directory, 2, {'time': 3})
            self.assertEqual(sorted(p.name for p in directory.iterdir()), ['0000.json.gz', '0001.json.gz', 'latest'])
            self.assertEqual(json.loads(gzip.decompress((directory / '0001.json.gz').read_bytes())), {'time': 3})
