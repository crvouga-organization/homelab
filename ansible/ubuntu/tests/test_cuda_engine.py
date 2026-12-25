"""Offline unit tests for strict single-GPU CUDA inference adapters."""
import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).parents[2] / "inference" / "cuda_engine.py"
SPEC = importlib.util.spec_from_file_location("cuda_engine", SOURCE)
cuda_engine = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(cuda_engine)

MUSE_CHECKPOINT = {
    "repo": "meta-models/Muse-Glimmer-1.5-30B-NVFP4",
    "revision": "10be8b0abc62ea899ac715f7d9ad29517b203604",
    "quantization": "NVFP4",
    "license": "Apache-2.0",
    "weightsBytes": 17_401_429_896,
    "assistant": {
        "repo": "meta-models/Muse-Glimmer-1.5-30B-NVFP4-assistant",
        "revision": "29586efd3008f8df8f0c6fd573ec283e3cd85e43",
        "method": "dflash",
        "weightsBytes": 1_870_223_840,
        "numSpeculativeTokens": 15,
    },
}

BASE_SPEC = {
    "model": "Muse-Glimmer-1.5-30B",
    "device": "CUDA0",
    "context": 262144,
    "slots": 16,
    "tools": True,
    "kvCacheDtype": "nvfp4",
    "gpuMemoryUtilization": 0.92,
    "prefixCaching": True,
    "reasoningParser": "muse_glimmer",
    "toolCallParser": "muse_glimmer",
}


class CudaEngineTests(unittest.TestCase):
    def test_vllm_args_enforce_single_gpu_and_zero_offload(self):
        args = cuda_engine.build_args("vllm", BASE_SPEC, MUSE_CHECKPOINT, port=18000)
        self.assertEqual(cuda_engine.verify_command_residency(args), [])
        self.assertIn("--revision", args)
        self.assertIn(MUSE_CHECKPOINT["revision"], args)
        self.assertIn("--tensor-parallel-size", args)
        self.assertEqual(args[args.index("--tensor-parallel-size") + 1], "1")
        self.assertEqual(args[args.index("--cpu-offload-gb") + 1], "0")
        self.assertNotIn("--swap-space", args)
        self.assertIn("--enable-prefix-caching", args)
        self.assertIn("--speculative-config", args)
        self.assertEqual(args[args.index("--reasoning-parser") + 1], "muse_glimmer")
        self.assertEqual(args[args.index("--tool-call-parser") + 1], "muse_glimmer")

    def test_sglang_and_tensorrt_llm_args_pass_residency_checks(self):
        for engine in ("sglang", "tensorrt-llm"):
            args = cuda_engine.build_args(engine, BASE_SPEC, MUSE_CHECKPOINT, port=18001)
            self.assertEqual(cuda_engine.verify_command_residency(args), [])

    def test_residency_verifier_rejects_offload_and_distributed_flags(self):
        bad = [
            "vllm", "serve", "m",
            "--tensor-parallel-size", "2",
            "--cpu-offload-gb", "8",
            "--swap-space", "4",
            "--enable-hierarchical-cache",
        ]
        violations = cuda_engine.verify_command_residency(bad)
        self.assertGreaterEqual(len(violations), 4)

    def test_checkpoint_validation_rejects_unpinned_revision(self):
        with self.assertRaises(ValueError):
            cuda_engine.validate_checkpoint({**MUSE_CHECKPOINT, "revision": "main"})

    def test_verify_live_residency_checks_vram_and_swap(self):
        with patch.object(
            cuda_engine,
            "query_gpu_telemetry",
            return_value={
                "name": "NVIDIA GeForce RTX 5090",
                "vramTotalMiB": 32607.0,
                "vramUsedMiB": 28400.0,
                "vramFreeMiB": 4207.0,
                "gpuUtilizationPercent": 82.0,
                "powerWatts": 470.0,
                "temperatureC": 71.0,
            },
        ):
            ok = cuda_engine.verify_live_residency(1, "CUDA0", 16595)
            self.assertTrue(ok["verified"])

        with patch.object(
            cuda_engine,
            "query_gpu_telemetry",
            return_value={
                "name": "NVIDIA GeForce RTX 5090",
                "vramTotalMiB": 32607.0,
                "vramUsedMiB": 1024.0,
                "vramFreeMiB": 31583.0,
                "gpuUtilizationPercent": 0.0,
                "powerWatts": 35.0,
                "temperatureC": 40.0,
            },
        ):
            bad = cuda_engine.verify_live_residency(1, "CUDA0", 16595)
            self.assertFalse(bad["verified"])
            self.assertTrue(bad["reasons"])

    def test_private_vllm_is_both_discovered_and_launched(self):
        path = str(Path.home() / ".local/share/homelab/vllm/bin/vllm")
        with patch.object(cuda_engine.shutil, "which", side_effect=lambda name: path if name == path else None):
            self.assertTrue(cuda_engine.available("vllm"))
            args = cuda_engine.build_args("vllm", BASE_SPEC, MUSE_CHECKPOINT, port=18000)
            self.assertEqual(args[0], path)


if __name__ == "__main__":
    unittest.main()
