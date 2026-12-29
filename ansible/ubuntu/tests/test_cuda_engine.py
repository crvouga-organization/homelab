"""Offline unit tests for strict single-GPU CUDA inference adapters."""
import hashlib
import importlib.util
import os
from pathlib import Path
import tempfile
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

# Abliterated NVFP4 export: no DFlash-2 assistant is published for it, and
# vLLM only loads it with the ModelOpt quantisation method named explicitly.
ABLITERATED_CHECKPOINT = {
    "repo": "Xylolabs/Muse-Glimmer-1.5-30B-Uncensored-NVFP4",
    "revision": "2f6e1dd02e6a95d0fb15f152bfd73e93a04710be",
    "quantization": "NVFP4",
    "quantizationMethod": "modelopt",
    "license": "Apache-2.0",
    "weightsBytes": 21_447_737_597,
}

ABLITERATED_SPEC = {
    "model": "Muse-Glimmer-1.5-30B-Abliterated",
    "device": "CUDA0",
    "context": 524288,
    "slots": 4,
    "tools": True,
    "kvCacheDtype": "fp8",
    "gpuMemoryUtilization": 0.92,
    "prefixCaching": True,
    "reasoningParser": "muse_glimmer",
    "toolCallParser": "muse_glimmer",
}


class DamagedCheckpoint(unittest.TestCase):
    """A cache as the Hugging Face library fills it: links under the names the
    repository gives, to files named by their hash. Its version 2 keeps large
    files once for all repositories, and links from there to them."""

    def setUp(self):
        self.cache = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.shared = False

    def download(self, pin, name, content):
        repository = self.cache / "hub" / ("models--" + pin["repo"].replace("/", "--"))
        large = name.endswith(".safetensors")
        digest = hashlib.sha256(content) if large else hashlib.sha1(b"blob %d\0" % len(content) + content)
        blob = repository / "blobs" / digest.hexdigest()
        link = repository / "snapshots" / pin["revision"] / name
        other = hashlib.sha256(b"another hash" + content).hexdigest()
        file = self.cache / "hub/blobs" / other[:2] / other if self.shared and large else blob
        for path in (blob, link, file):
            path.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(content)
        for source, target in ((blob, file), (link, blob)):
            if source != target:
                source.symlink_to(os.path.relpath(target, source.parent))
        return link

    def damage(self, link, content):
        link.resolve().write_bytes(content)

    def test_only_files_that_do_not_hold_what_they_should_are_deleted(self):
        self.check_each_file()

    def test_large_files_shared_by_all_repositories_are_checked_too(self):
        self.shared = True
        self.check_each_file()
        kept = [path for path in (self.cache / "hub/blobs").rglob("*") if path.is_file()]
        self.assertEqual(len(kept), 2)  # What this checkpoint and the earlier one hold.

    def check_each_file(self):
        weights = b"weights" * 1000
        files = {name: self.download(MUSE_CHECKPOINT, name, content) for name, content in {
            "config.json": b"{}", "tokenizer.json": b'{"a": 1}', "assets/notes.txt": b"notes",
            "model-1.safetensors": weights + b"1", "model-2.safetensors": weights + b"2",
            "model-3.safetensors": weights + b"3"}.items()}
        files["drafter"] = self.download(MUSE_CHECKPOINT["assistant"], "model.safetensors", weights)
        earlier = self.download(dict(MUSE_CHECKPOINT, revision="0" * 40), "model.safetensors", weights + b"0")
        under_way = files["config.json"].resolve().with_name("a" * 64 + ".incomplete")
        under_way.write_bytes(weights)

        self.damage(files["tokenizer.json"], b"")
        self.damage(files["model-2.safetensors"], weights)  # Cut short.
        self.damage(files["model-3.safetensors"], weights + b"\0")  # As long as before.
        self.damage(files["drafter"], b"")
        self.damage(earlier, b"")
        cuda_engine.discard_damaged(MUSE_CHECKPOINT, self.cache)
        self.assertEqual({name for name, link in files.items() if link.exists()},
                         {"config.json", "assets/notes.txt", "model-1.safetensors"})
        # Neither is part of this checkpoint: the engine resumes a download.
        self.assertTrue(earlier.exists() and under_way.exists())

    def test_a_checkpoint_that_was_never_downloaded_is_no_error(self):
        cuda_engine.discard_damaged(ABLITERATED_CHECKPOINT, self.cache)
        self.assertEqual(list(self.cache.iterdir()), [])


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
        self.assertNotIn("--dtype", args)
        self.assertIn("--enable-prefix-caching", args)
        self.assertIn("--speculative-config", args)
        self.assertEqual(args[args.index("--reasoning-parser") + 1], "muse_glimmer")
        self.assertEqual(args[args.index("--tool-call-parser") + 1], "muse_glimmer")

    def test_abliterated_vllm_args_name_modelopt_and_skip_drafter(self):
        args = cuda_engine.build_args("vllm", ABLITERATED_SPEC, ABLITERATED_CHECKPOINT, port=18000)
        self.assertEqual(cuda_engine.verify_command_residency(args), [])
        self.assertEqual(args[args.index("--quantization") + 1], "modelopt")
        self.assertEqual(args[args.index("--revision") + 1], ABLITERATED_CHECKPOINT["revision"])
        self.assertEqual(args[args.index("--served-model-name") + 1], "Muse-Glimmer-1.5-30B-Abliterated")
        self.assertEqual(args[args.index("--max-model-len") + 1], "524288")
        self.assertNotIn("--speculative-config", args)
        self.assertEqual(args[args.index("--reasoning-parser") + 1], "muse_glimmer")
        self.assertEqual(args[args.index("--tool-call-parser") + 1], "muse_glimmer")

    def test_vllm_compute_dtype_preserves_checkpoint_and_cache_precision(self):
        for dtype in ("float16", "bfloat16"):
            spec = dict(ABLITERATED_SPEC, computeDtype=dtype, kvCacheDtype="nvfp4")
            args = cuda_engine.build_args("vllm", spec, ABLITERATED_CHECKPOINT)
            self.assertEqual(args[args.index("--dtype") + 1], dtype)
            self.assertEqual(args[args.index("--kv-cache-dtype") + 1], "nvfp4")
            self.assertEqual(args[args.index("--quantization") + 1], "modelopt")
            self.assertEqual(cuda_engine.verify_command_residency(args), [])

    def test_compute_dtype_cannot_be_invalid_or_silently_ignored(self):
        for engine, dtype in (("vllm", "nvfp4"), ("sglang", "float16"), ("tensorrt-llm", "bfloat16")):
            with self.assertRaisesRegex(ValueError, "computeDtype"):
                cuda_engine.build_args(engine, dict(BASE_SPEC, computeDtype=dtype), MUSE_CHECKPOINT)

    def test_abliterated_sglang_args_pass_residency_checks(self):
        args = cuda_engine.build_args("sglang", ABLITERATED_SPEC, ABLITERATED_CHECKPOINT, port=18001)
        self.assertEqual(cuda_engine.verify_command_residency(args), [])
        self.assertIn("--fp4-gemm-backend", args)

    def test_checkpoint_validation_rejects_bad_quantization_method(self):
        with self.assertRaises(ValueError):
            cuda_engine.validate_checkpoint({**ABLITERATED_CHECKPOINT, "quantizationMethod": ""})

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
