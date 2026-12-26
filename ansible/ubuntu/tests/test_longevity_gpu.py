"""Safety boundaries for GPU longevity power-limit controls."""
import contextlib
import importlib.util
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch


REPO_ROOT = Path(__file__).resolve().parents[3]
SCRIPT = Path(__file__).resolve().parents[1] / 'longevity-gpu.py'
POLICY = json.loads((REPO_ROOT / 'ansible/ubuntu/policy.json').read_text())['longevity']['gpu']
spec = importlib.util.spec_from_file_location('longevity_gpu', SCRIPT)
gpu = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gpu)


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

    def test_nvidia_clamps_skips_na_enables_persistence_and_rolls_back(self):
        calls = []
        state = {'current': '400.00', 'pm': 'Disabled'}

        def fake_run(argv, **_kwargs):
            calls.append(argv)
            if '--query-gpu=' in argv[1]:
                return SimpleNamespace(
                    returncode=0,
                    stdout=(
                        f"0, {state['pm']}, {state['current']}, 400.00, 320.00, 450.00\n"
                        '1, Enabled, [N/A], [N/A], [N/A], [N/A]\n'
                    ),
                )
            if '-pm' in argv:
                state['pm'] = 'Enabled'
            if '-pl' in argv:
                state['current'] = argv[argv.index('-pl') + 1]
            return SimpleNamespace(returncode=0, stdout='')

        with patch.object(gpu, '_nvidia_binary', return_value='/usr/bin/nvidia-smi'), \
                patch.object(gpu.subprocess, 'run', side_effect=fake_run):
            with patch.object(sys, 'argv', ['longevity-gpu.py', '--inspect']), \
                    contextlib.redirect_stdout(io.StringIO()) as out:
                gpu.main()
            self.assertEqual(out.getvalue().strip(), 'drift')
            self.assertEqual(len(calls), 1)

            with patch.object(sys, 'argv', ['longevity-gpu.py']), \
                    contextlib.redirect_stdout(io.StringIO()) as out:
                gpu.main()
            self.assertEqual(out.getvalue().strip(), 'drift')
            self.assertIn(['/usr/bin/nvidia-smi', '-i', '0', '-pm', '1'], calls)
            self.assertIn(['/usr/bin/nvidia-smi', '-i', '0', '-pl', '320.0'], calls)

            with patch.object(sys, 'argv', ['longevity-gpu.py', '--inspect']), \
                    contextlib.redirect_stdout(io.StringIO()) as out:
                gpu.main()
            self.assertEqual(out.getvalue().strip(), 'converged')

            calls.clear()
            with patch.object(sys, 'argv', ['longevity-gpu.py', '--rollback']), \
                    contextlib.redirect_stdout(io.StringIO()) as out:
                gpu.main()
            self.assertEqual(out.getvalue().strip(), 'drift')
            self.assertIn(['/usr/bin/nvidia-smi', '-i', '0', '-pl', '400.0'], calls)
            self.assertEqual(state['current'], '400.0')


if __name__ == '__main__':
    unittest.main()
