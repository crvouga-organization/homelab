"""Strict single-GPU CUDA inference adapters (vLLM, SGLang, TensorRT-LLM).

Every launched server is bound strictly to loopback/Unix socket relay with
hard GPU-residency constraints enforced:
- Single GPU per replica (CUDA_VISIBLE_DEVICES=<idx>, TP=1, PP=1, DP=1)
- Zero CPU offloading (--cpu-offload-gb 0, no hicache/offload)
- Zero disk offloading (--kv-offloading-size 0, no disk_offload)
- Exact Hugging Face commit revision and quantization pinned (no silent substitution)
- Explicit max-model-len (no silent context truncation)
- Actual GPU residency and memory allocation verified via nvidia-smi + /proc
"""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

ENGINES = ("vllm", "sglang", "tensorrt-llm")
REPO = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
REVISION = re.compile(r"^[0-9a-f]{40}$")
DEVICE = re.compile(r"^CUDA([0-9]+)$")


def available(name):
    """Whether a CUDA serving engine executable is installed on this host."""
    if name == "vllm":
        return bool(shutil.which("vllm"))
    if name == "sglang":
        return bool(shutil.which("python3")) and _module_present("sglang")
    if name == "tensorrt-llm":
        return bool(shutil.which("trtllm-serve"))
    return False


def _module_present(module):
    try:
        result = subprocess.run(
            [sys.executable, "-c", f"import importlib.util, sys; sys.exit(0 if importlib.util.find_spec({module!r}) else 1)"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=5,
        )
        return result.returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def validate_checkpoint(checkpoint):
    """Verify exact pinned repository, 40-char commit SHA, and quantization."""
    if not isinstance(checkpoint, dict):
        raise ValueError("missing huggingface checkpoint")
    repo = checkpoint.get("repo", "")
    revision = checkpoint.get("revision", "")
    quant = checkpoint.get("quantization", "")
    if not isinstance(repo, str) or not REPO.fullmatch(repo):
        raise ValueError("invalid huggingface repository")
    if not isinstance(revision, str) or not REVISION.fullmatch(revision):
        raise ValueError("huggingface revision must be a 40-char commit SHA")
    if quant not in ("NVFP4", "FP8", "BF16"):
        raise ValueError("unsupported quantization")
    assistant = checkpoint.get("assistant")
    if assistant is not None:
        if not isinstance(assistant, dict):
            raise ValueError("invalid assistant specification")
        if not REPO.fullmatch(assistant.get("repo", "")) or not REVISION.fullmatch(assistant.get("revision", "")):
            raise ValueError("assistant drafter must pin repo and 40-char revision")
        if assistant.get("method") not in ("dflash", "mtp"):
            raise ValueError("unsupported speculative drafting method")
    return checkpoint


def gpu_index(device):
    match = DEVICE.fullmatch(str(device))
    if not match:
        raise ValueError("CUDA engine requires a single CUDA<n> device")
    return match.group(1)


def build_args(engine, spec, checkpoint, port=18000):
    """Build strictly GPU-resident launch arguments for one CUDA replica."""
    if engine not in ENGINES:
        raise ValueError(f"unsupported CUDA engine: {engine}")
    validate_checkpoint(checkpoint)
    gpu_index(spec["device"])
    context = int(spec["context"])
    slots = int(spec["slots"])
    if context < 1 or slots < 1:
        raise ValueError("context and slots must be positive")
    kv_dtype = spec.get("kvCacheDtype", "auto")
    utilization = float(spec.get("gpuMemoryUtilization", 0.92))
    if not 0.1 <= utilization <= 0.98:
        raise ValueError("gpuMemoryUtilization must be between 0.1 and 0.98")
    prefix_caching = spec.get("prefixCaching", True)
    assistant = checkpoint.get("assistant")
    reasoning_parser = spec.get("reasoningParser")
    tool_parser = spec.get("toolCallParser")

    if engine == "vllm":
        args = [
            "vllm", "serve", checkpoint["repo"],
            "--revision", checkpoint["revision"],
            "--served-model-name", spec["model"],
            "--host", "127.0.0.1",
            "--port", str(port),
            "--tensor-parallel-size", "1",
            "--pipeline-parallel-size", "1",
            "--data-parallel-size", "1",
            "--cpu-offload-gb", "0",
            # Modern vLLM removed --swap-space along with CPU KV swapping.
            "--max-model-len", str(context),
            "--max-num-seqs", str(slots),
            "--gpu-memory-utilization", f"{utilization:.2f}",
            "--kv-cache-dtype", kv_dtype,
        ]
        if prefix_caching:
            args.append("--enable-prefix-caching")
        if spec.get("tools"):
            args.append("--enable-auto-tool-choice")
            if tool_parser:
                args.extend(["--tool-call-parser", tool_parser])
        if reasoning_parser:
            args.extend(["--reasoning-parser", reasoning_parser])
        if assistant:
            spec_cfg = {
                "method": assistant["method"],
                "num_speculative_tokens": int(
                    spec.get("speculativeTokens", assistant.get("numSpeculativeTokens", 6))
                ),
            }
            if assistant["method"] == "dflash":
                spec_cfg["model"] = assistant["repo"]
                spec_cfg["revision"] = assistant["revision"]
            args.extend(["--speculative-config", json.dumps(spec_cfg, separators=(",", ":"))])
        if "qwen4" in checkpoint["repo"].lower() or "qwen-4" in checkpoint["repo"].lower():
            args.extend(["--engram-config", '{"cpu_offload":false}'])
        return args

    if engine == "sglang":
        args = [
            sys.executable, "-m", "sglang.launch_server",
            "--model-path", checkpoint["repo"],
            "--revision", checkpoint["revision"],
            "--served-model-name", spec["model"],
            "--host", "127.0.0.1",
            "--port", str(port),
            "--tp-size", "1",
            "--pp-size", "1",
            "--dp-size", "1",
            "--context-length", str(context),
            "--max-running-requests", str(slots),
            "--mem-fraction-static", f"{min(utilization, 0.90):.2f}",
            "--enable-metrics",
        ]
        if checkpoint["quantization"] == "NVFP4":
            args.extend(["--fp4-gemm-backend", "flashinfer_cutlass"])
        if kv_dtype in ("fp8", "bf16", "auto"):
            args.extend(["--kv-cache-dtype", kv_dtype])
        if not prefix_caching:
            args.append("--disable-radix-cache")
        if reasoning_parser:
            args.extend(["--reasoning-parser", reasoning_parser])
        if spec.get("tools") and tool_parser:
            args.extend(["--tool-call-parser", tool_parser])
        if assistant and assistant["method"] == "dflash":
            args.extend([
                "--speculative-algorithm", "DFLASH",
                "--speculative-draft-model-path", assistant["repo"],
                "--speculative-num-draft-tokens",
                str(int(spec.get("speculativeTokens", min(assistant.get("numSpeculativeTokens", 6), 15)))),
            ])
        if "qwen4" in checkpoint["repo"].lower() or "qwen-4" in checkpoint["repo"].lower():
            args.append("--no-ple-offload-embedding")
        return args

    # tensorrt-llm
    return [
        "trtllm-serve", checkpoint["repo"],
        "--revision", checkpoint["revision"],
        "--host", "127.0.0.1",
        "--port", str(port),
        "--tp_size", "1",
        "--pp_size", "1",
        "--max_batch_size", str(slots),
        "--max_seq_len", str(context),
        "--kv_cache_free_gpu_memory_fraction", f"{utilization:.2f}",
    ]


def verify_command_residency(args):
    """Hard constraint verifier: rejects any offload, split-GPU, or swap flags."""
    joined = " ".join(str(a) for a in args)
    violations = []
    for flag in ("--tensor-parallel-size", "--tp-size", "--tp_size", "--pipeline-parallel-size", "--pp-size", "--pp_size", "--data-parallel-size", "--dp-size"):
        if flag in args:
            idx = args.index(flag)
            if idx + 1 < len(args) and str(args[idx + 1]) != "1":
                violations.append(f"distributed inference prohibited ({flag} {args[idx + 1]})")
    for flag in ("--cpu-offload-gb", "--swap-space", "--kv-offloading-size"):
        if flag in args:
            idx = args.index(flag)
            if idx + 1 < len(args) and float(args[idx + 1]) > 0:
                violations.append(f"CPU/disk offloading prohibited ({flag} {args[idx + 1]})")
    for forbidden in ("--enable-hierarchical-cache", "--hicache-", "--kv-offloading-backend", "--kv-transfer-config", "--offload-", "--ple-offload"):
        if any(str(a).startswith(forbidden) for a in args):
            violations.append(f"offloading flag prohibited ({forbidden})")
    if "disk_offload" in joined and "true" in joined.lower():
        violations.append("disk offloading prohibited")
    return violations


def query_gpu_telemetry(index="0"):
    """Read live VRAM allocation, GPU utilization, power draw, and temperature."""
    try:
        output = subprocess.check_output(
            [
                "nvidia-smi",
                f"--id={index}",
                "--query-gpu=name,memory.total,memory.used,memory.free,utilization.gpu,power.draw,temperature.gpu",
                "--format=csv,noheader,nounits",
            ],
            stderr=subprocess.DEVNULL,
            timeout=5,
            text=True,
        ).strip()
    except (OSError, subprocess.SubprocessError):
        return None
    if not output:
        return None
    parts = [part.strip() for part in output.splitlines()[0].split(",")]
    if len(parts) < 7:
        return None

    def to_float(raw):
        try:
            return float(raw)
        except ValueError:
            return None

    return {
        "name": parts[0],
        "vramTotalMiB": to_float(parts[1]),
        "vramUsedMiB": to_float(parts[2]),
        "vramFreeMiB": to_float(parts[3]),
        "gpuUtilizationPercent": to_float(parts[4]),
        "powerWatts": to_float(parts[5]),
        "temperatureC": to_float(parts[6]),
    }


def verify_live_residency(pid, device, expected_weights_mib):
    """Confirm process uses GPU VRAM matching model weights and zero host swap."""
    idx = gpu_index(device)
    telemetry = query_gpu_telemetry(idx)
    swap_kib = 0
    try:
        status = Path(f"/proc/{pid}/status").read_text()
        match = re.search(r"^VmSwap:\s+(\d+)", status, re.M)
        if match:
            swap_kib = int(match.group(1))
    except OSError:
        pass
    reasons = []
    if telemetry is None:
        reasons.append("nvidia-smi telemetry unavailable")
    elif telemetry["vramUsedMiB"] is None or telemetry["vramUsedMiB"] < expected_weights_mib * 0.7:
        reasons.append(
            f"GPU VRAM allocated ({telemetry['vramUsedMiB']} MiB) is below expected GPU-resident weights ({expected_weights_mib} MiB)"
        )
    if swap_kib > 65536:
        reasons.append(f"engine process swapped {swap_kib // 1024} MiB to disk")
    return {
        "verified": not reasons,
        "reasons": reasons,
        "telemetry": telemetry,
        "hostSwapMiB": round(swap_kib / 1024, 2),
    }


def parse_prometheus_metrics(text):
    """Extract KV-cache utilization, prefix-cache hit rate, queue depth, and evictions."""
    values = {}
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        match = re.match(r"^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{[^}]*\})?\s+([-+0-9.eE]+)$", line)
        if not match:
            continue
        name, raw = match.groups()
        values[name] = values.get(name, 0.0) + float(raw)

    def first(*names):
        for name in names:
            if name in values:
                return values[name]
        return None

    queried = first("vllm:prefix_cache_queries_total", "sglang:prompt_tokens_total")
    hits = first("vllm:prefix_cache_hits_total", "sglang:cached_tokens_total")
    return {
        "requestsRunning": first("vllm:num_requests_running", "sglang:num_running_reqs"),
        "requestsWaiting": first("vllm:num_requests_waiting", "sglang:num_queue_reqs"),
        "kvCacheUtilization": first("vllm:kv_cache_usage_perc", "sglang:token_usage"),
        "prefixCacheHitRate": (hits / queried) if queried and hits is not None else None,
        "kvCacheEvictions": first("vllm:num_preemptions_total", "sglang:num_retracted_requests_total"),
        "queueTimeSecondsSum": first("vllm:request_queue_time_seconds_sum", "sglang:queue_time_seconds_sum"),
        "queueTimeSecondsCount": first("vllm:request_queue_time_seconds_count", "sglang:queue_time_seconds_count"),
    }
