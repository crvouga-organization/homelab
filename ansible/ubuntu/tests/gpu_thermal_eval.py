#!/usr/bin/python3
"""Opt-in deterministic GPU thermal inference evaluation harness.

Never run by unit-test discovery. Measures GPU thermals, blower fan speed/RPM,
clocks, power draw, throttle counters, host sensor baselines, cooldown curves,
and OpenAI-compatible inference throughput across controlled phases so before/
after cooling experiments (e.g. external fans OFF vs ON) are empirical and
reproducible.

Usage:
  gpu_thermal_eval.py run --endpoint http://127.0.0.1:18094/v1 --model MODEL \\
      --label fans-off --out-dir /path/to/run-1 [--key-file /path/to/token] \\
      [--exporter-url http://127.0.0.1:9835/metrics]
  gpu_thermal_eval.py wait-cooldown --target-c 36.0 [--tolerance-c 0.5]
  gpu_thermal_eval.py compare --baseline /path/to/run-1 --treatment /path/to/run-2
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import glob
import hashlib
import json
import math
import os
from pathlib import Path
import random
import re
import signal
import socket
import statistics
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request

NVIDIA_FIELDS = (
    "index",
    "name",
    "driver_version",
    "temperature.gpu",
    "fan.speed",
    "power.draw",
    "power.limit",
    "utilization.gpu",
    "utilization.memory",
    "memory.used",
    "memory.total",
    "clocks.current.graphics",
    "clocks.current.sm",
    "clocks.current.memory",
    "pstate",
    "clocks_event_reasons.active",
    "clocks_event_reasons_counters.sw_power_cap",
    "clocks_event_reasons_counters.sw_thermal_slowdown",
    "clocks_event_reasons_counters.hw_thermal_slowdown",
    "clocks_event_reasons_counters.hw_power_brake_slowdown",
)

EXPORTER_METRICS = {
    "nvidia_smi_temperature_gpu": "exporter_temp_c",
    "nvidia_smi_temperature_gpu_tlimit": "tlimit_margin_c",
    "nvidia_smi_fan_speed_rpm": "fan_rpm",
    "nvidia_smi_fan_speed_current_ratio": "fan_ratio",
    "nvidia_smi_power_draw_average_watts": "power_avg_w",
    "nvidia_smi_power_draw_instant_watts": "power_instant_w",
    "nvidia_smi_clocks_event_reasons_counters_sw_power_cap_seconds": "sw_power_cap_s",
    "nvidia_smi_clocks_event_reasons_counters_sw_thermal_slowdown_seconds": "sw_thermal_slowdown_s",
    "nvidia_smi_clocks_event_reasons_counters_hw_thermal_slowdown_seconds": "hw_thermal_slowdown_s",
    "nvidia_smi_clocks_event_reasons_counters_hw_power_brake_slowdown_seconds": "hw_power_brake_s",
}

PROM_LINE_RE = re.compile(
    r"^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{[^}]*\})?\s+([-+]?[0-9]*\.?[0-9]+(?:[eE][-+]?[0-9]+)?)$"
)

CODE_VERBS = (
    "validate",
    "schedule",
    "reconcile",
    "aggregate",
    "checkpoint",
    "serialize",
    "dispatch",
    "partition",
    "compact",
    "snapshot",
    "resolve",
    "verify",
    "throttle",
    "evict",
    "hydrate",
    "normalize",
)

CODE_NOUNS = (
    "queue",
    "ledger",
    "window",
    "replica",
    "cursor",
    "journal",
    "cache",
    "bucket",
    "batch",
    "stream",
    "frame",
    "worker",
    "shard",
    "metric",
    "lease",
    "buffer",
)

TASK_TEMPLATES = (
    "Analyze the module above, identify three concrete edge-case bugs or race conditions, "
    "and write a complete refactored Python implementation with type annotations, docstrings, "
    "and thorough unittest coverage for every edge case.",
    "Refactor the module above into a thread-safe async service with bounded concurrency, "
    "deterministic backoff, structured metrics counters, and a full test suite covering "
    "cancellation, partial failures, and recovery.",
    "Write a detailed engineering design review and drop-in replacement implementation for "
    "the module above, optimizing memory footprint, hot-loop complexity, and error handling, "
    "followed by unit tests and complexity analysis.",
    "Convert the module above into a deterministic state machine with explicit transitions, "
    "invariant checks, serialization round-trips, and comprehensive property-style tests.",
)


def parse_float(raw: str | None) -> float | None:
    if raw is None:
        return None
    text = raw.strip().rstrip("%").strip()
    if not text or text.upper() in ("N/A", "[N/A]", "NOT SUPPORTED"):
        return None
    try:
        val = float(text)
        return val if math.isfinite(val) else None
    except ValueError:
        return None


def parse_nvidia_csv_line(line: str) -> dict[str, object] | None:
    parts = [part.strip() for part in line.split(",")]
    if len(parts) != len(NVIDIA_FIELDS):
        return None
    raw = dict(zip(NVIDIA_FIELDS, parts))
    sw_power_us = parse_float(raw["clocks_event_reasons_counters.sw_power_cap"])
    sw_therm_us = parse_float(raw["clocks_event_reasons_counters.sw_thermal_slowdown"])
    hw_therm_us = parse_float(raw["clocks_event_reasons_counters.hw_thermal_slowdown"])
    hw_brake_us = parse_float(
        raw["clocks_event_reasons_counters.hw_power_brake_slowdown"]
    )
    return {
        "index": int(raw["index"]) if raw["index"].isdigit() else 0,
        "name": raw["name"],
        "driver_version": raw["driver_version"],
        "temp_c": parse_float(raw["temperature.gpu"]),
        "fan_pct": parse_float(raw["fan.speed"]),
        "power_w": parse_float(raw["power.draw"]),
        "power_limit_w": parse_float(raw["power.limit"]),
        "util_gpu_pct": parse_float(raw["utilization.gpu"]),
        "util_mem_pct": parse_float(raw["utilization.memory"]),
        "mem_used_mib": parse_float(raw["memory.used"]),
        "mem_total_mib": parse_float(raw["memory.total"]),
        "clock_gr_mhz": parse_float(raw["clocks.current.graphics"]),
        "clock_sm_mhz": parse_float(raw["clocks.current.sm"]),
        "clock_mem_mhz": parse_float(raw["clocks.current.memory"]),
        "pstate": raw["pstate"],
        "throttle_mask": raw["clocks_event_reasons.active"],
        "sw_power_cap_s": None if sw_power_us is None else sw_power_us / 1e6,
        "sw_thermal_slowdown_s": None if sw_therm_us is None else sw_therm_us / 1e6,
        "hw_thermal_slowdown_s": None if hw_therm_us is None else hw_therm_us / 1e6,
        "hw_power_brake_s": None if hw_brake_us is None else hw_brake_us / 1e6,
    }


def parse_exporter_metrics(text: str) -> dict[str, float]:
    out: dict[str, float] = {}
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        match = PROM_LINE_RE.match(line)
        if not match:
            continue
        metric_name, val_str = match.group(1), match.group(2)
        key = EXPORTER_METRICS.get(metric_name)
        if key is None:
            continue
        val = parse_float(val_str)
        if val is not None:
            out[key] = val
    return out


def read_host_temps() -> dict[str, float]:
    """Read key host hwmon temperatures (CPU, RAM DIMMs, NVMe) to check ambient drift."""
    temps: dict[str, float] = {}
    for hwmon_dir in sorted(glob.glob("/sys/class/hwmon/hwmon*")):
        hwmon = Path(hwmon_dir)
        try:
            chip = (hwmon / "name").read_text().strip()
        except OSError:
            continue
        if chip not in ("k10temp", "coretemp", "spd5118", "nvme", "amdgpu"):
            continue
        for temp_path in sorted(hwmon.glob("temp*_input")):
            stem = temp_path.name.replace("_input", "")
            label_path = hwmon / f"{stem}_label"
            label = stem
            try:
                if label_path.is_file():
                    label = label_path.read_text().strip().replace(" ", "_")
                val_mc = int(temp_path.read_text().strip())
            except (OSError, ValueError):
                continue
            key = f"{chip}.{hwmon.name}.{label}"
            temps[key] = round(val_mc / 1000.0, 2)
    return temps


def sample_gpu(gpu_index: int = 0, exporter_url: str | None = None) -> dict[str, object]:
    now_wall = time.time()
    now_mono = time.monotonic()
    cmd = [
        "nvidia-smi",
        "-i",
        str(gpu_index),
        "--query-gpu=" + ",".join(NVIDIA_FIELDS),
        "--format=csv,noheader,nounits",
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=10, check=False)
    sample: dict[str, object] = {
        "ts": now_wall,
        "mono": now_mono,
    }
    if res.returncode == 0 and res.stdout.strip():
        parsed = parse_nvidia_csv_line(res.stdout.strip().splitlines()[0])
        if parsed:
            sample.update(parsed)

    if exporter_url:
        try:
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with opener.open(exporter_url, timeout=3) as resp:
                exp = parse_exporter_metrics(resp.read().decode("utf-8", "replace"))
            if "exporter_temp_c" in exp:
                sample["temp_c_precise"] = exp["exporter_temp_c"]
                if sample.get("temp_c") is None:
                    sample["temp_c"] = exp["exporter_temp_c"]
            for field in (
                "tlimit_margin_c",
                "fan_rpm",
                "power_avg_w",
                "power_instant_w",
            ):
                if field in exp:
                    sample[field] = exp[field]
            for counter in (
                "sw_power_cap_s",
                "sw_thermal_slowdown_s",
                "hw_thermal_slowdown_s",
                "hw_power_brake_s",
            ):
                if sample.get(counter) is None and counter in exp:
                    sample[counter] = exp[counter]
        except Exception:
            pass

    return sample


def build_deterministic_prompt(phase: str, seq_id: int, target_words: int) -> str:
    """Create a reproducible, unique coding prompt of exact target word length.

    Every (phase, seq_id) produces byte-identical text across runs so before/after
    runs apply the exact same prefill and decode workload, while unique per-request
    identifiers prevent prefix-cache hits from bypassing GPU prefill compute.
    """
    digest = hashlib.sha256(f"gpu-thermal-eval:{phase}:{seq_id}".encode()).digest()
    rng = random.Random(int.from_bytes(digest[:8], "big"))
    header = (
        f"# Thermal Eval Module {phase.upper()}_{seq_id:05d} "
        f"(signature {digest.hex()[:12]})\n"
        f"# Deterministic synthetic codebase context for reproducible inference load.\n\n"
    )
    chunks = [header]
    words = len(header.split())
    fn_idx = 0
    while words < target_words:
        verb = CODE_VERBS[rng.randrange(len(CODE_VERBS))]
        noun = CODE_NOUNS[rng.randrange(len(CODE_NOUNS))]
        mod_tag = f"{verb}_{noun}_{seq_id}_{fn_idx}"
        k1, k2, k3 = rng.randint(3, 97), rng.randint(11, 251), rng.randint(1, 31)
        block = (
            f"def {mod_tag}(records: list[dict[str, int]], limit: int = {k1}) -> dict[str, int]:\n"
            f'    """Process {noun} batch {fn_idx} for partition {seq_id} using stride {k2}."""\n'
            f"    totals = {{'accepted': 0, 'deferred': 0, 'checksum': {k3}}}\n"
            f"    for idx, item in enumerate(records):\n"
            f"        weight = item.get('weight', {k1}) + ((idx * {k2}) % {k1 + 7})\n"
            f"        if weight > limit and item.get('priority', 0) < {k3 % 5 + 1}:\n"
            f"            totals['deferred'] += weight\n"
            f"            continue\n"
            f"        totals['accepted'] += weight\n"
            f"        totals['checksum'] = (totals['checksum'] * 33 + weight + idx) & 0xFFFFFFFF\n"
            f"    return totals\n\n"
        )
        chunks.append(block)
        words += len(block.split())
        fn_idx += 1

    task = TASK_TEMPLATES[seq_id % len(TASK_TEMPLATES)]
    chunks.append(f"\nTask ({phase} #{seq_id}): {task}\n")
    return "".join(chunks)


def percentile(values: list[float], p: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    if len(ordered) == 1:
        return ordered[0]
    rank = (len(ordered) - 1) * p
    low = math.floor(rank)
    high = math.ceil(rank)
    if low == high:
        return ordered[low]
    return ordered[low] + (ordered[high] - ordered[low]) * (rank - low)


def linear_slope_per_min(points: list[tuple[float, float]]) -> float | None:
    """Least-squares slope dT/dt in units per minute for (elapsed_s, value) pairs."""
    if len(points) < 2:
        return None
    xs = [p[0] for p in points]
    ys = [p[1] for p in points]
    x_mean = sum(xs) / len(xs)
    y_mean = sum(ys) / len(ys)
    denom = sum((x - x_mean) ** 2 for x in xs)
    if denom <= 0:
        return None
    slope_per_sec = sum((x - x_mean) * (y - y_mean) for x, y in zip(xs, ys)) / denom
    return slope_per_sec * 60.0


def extract_temp(sample: dict[str, object]) -> float | None:
    val = sample.get("temp_c_precise")
    if isinstance(val, (int, float)):
        return float(val)
    val = sample.get("temp_c")
    if isinstance(val, (int, float)):
        return float(val)
    return None


def summarize_phase_samples(
    samples: list[dict[str, object]],
    *,
    steady_window_s: float = 120.0,
) -> dict[str, object]:
    if not samples:
        return {"count": 0}

    def nums(key: str) -> list[float]:
        out: list[float] = []
        for s in samples:
            v = s.get(key)
            if isinstance(v, (int, float)):
                out.append(float(v))
        return out

    temps = [t for s in samples if (t := extract_temp(s)) is not None]
    t0 = float(samples[0]["elapsed_s"])
    t_end = float(samples[-1]["elapsed_s"])
    steady_cutoff = t_end - steady_window_s
    steady_samples = [s for s in samples if float(s["elapsed_s"]) >= steady_cutoff]
    steady_temps = [t for s in steady_samples if (t := extract_temp(s)) is not None]
    steady_pairs = [
        (float(s["elapsed_s"]), t)
        for s in steady_samples
        if (t := extract_temp(s)) is not None
    ]
    steady_powers = [
        float(s["power_w"])
        for s in steady_samples
        if isinstance(s.get("power_w"), (int, float))
    ]
    steady_fans_pct = [
        float(s["fan_pct"])
        for s in steady_samples
        if isinstance(s.get("fan_pct"), (int, float))
    ]
    steady_fans_rpm = [
        float(s["fan_rpm"])
        for s in steady_samples
        if isinstance(s.get("fan_rpm"), (int, float))
    ]
    steady_clocks = [
        float(s["clock_gr_mhz"])
        for s in steady_samples
        if isinstance(s.get("clock_gr_mhz"), (int, float))
    ]

    powers = nums("power_w")
    fans_pct = nums("fan_pct")
    fans_rpm = nums("fan_rpm")
    clocks_gr = nums("clock_gr_mhz")
    clocks_mem = nums("clock_mem_mhz")
    utils_gpu = nums("util_gpu_pct")
    tlimits = nums("tlimit_margin_c")

    def stat_block(vals: list[float]) -> dict[str, float | None]:
        if not vals:
            return {"mean": None, "min": None, "max": None, "p50": None, "p95": None}
        return {
            "mean": round(statistics.fmean(vals), 3),
            "min": round(min(vals), 3),
            "max": round(max(vals), 3),
            "p50": round(percentile(vals, 0.50) or 0.0, 3),
            "p95": round(percentile(vals, 0.95) or 0.0, 3),
        }

    def counter_delta(key: str) -> float | None:
        vals = nums(key)
        if len(vals) < 2:
            return None
        return round(max(0.0, vals[-1] - vals[0]), 4)

    time_above = {}
    dt_step = (t_end - t0) / max(1, len(samples) - 1) if len(samples) > 1 else 1.0
    for threshold in (55, 60, 65, 70, 75, 80, 85):
        hits = sum(1 for t in temps if t >= threshold)
        time_above[f"ge_{threshold}c_s"] = round(hits * dt_step, 1)

    slope = linear_slope_per_min(steady_pairs)

    return {
        "count": len(samples),
        "duration_s": round(t_end - t0, 2),
        "temp_c": stat_block(temps),
        "steady_window_s": round(
            float(steady_samples[-1]["elapsed_s"]) - float(steady_samples[0]["elapsed_s"]),
            2,
        )
        if len(steady_samples) > 1
        else 0.0,
        "steady_temp_c": stat_block(steady_temps),
        "steady_temp_slope_c_per_min": None if slope is None else round(slope, 3),
        "power_w": stat_block(powers),
        "steady_power_w_mean": round(statistics.fmean(steady_powers), 3)
        if steady_powers
        else None,
        "fan_pct": stat_block(fans_pct),
        "steady_fan_pct_mean": round(statistics.fmean(steady_fans_pct), 3)
        if steady_fans_pct
        else None,
        "fan_rpm": stat_block(fans_rpm),
        "steady_fan_rpm_mean": round(statistics.fmean(steady_fans_rpm), 1)
        if steady_fans_rpm
        else None,
        "clock_gr_mhz": stat_block(clocks_gr),
        "steady_clock_gr_mhz_mean": round(statistics.fmean(steady_clocks), 1)
        if steady_clocks
        else None,
        "clock_mem_mhz": stat_block(clocks_mem),
        "util_gpu_pct": stat_block(utils_gpu),
        "tlimit_margin_c": stat_block(tlimits),
        "time_above_temp": time_above,
        "throttle_delta_s": {
            "sw_power_cap": counter_delta("sw_power_cap_s"),
            "sw_thermal_slowdown": counter_delta("sw_thermal_slowdown_s"),
            "hw_thermal_slowdown": counter_delta("hw_thermal_slowdown_s"),
            "hw_power_brake": counter_delta("hw_power_brake_s"),
        },
    }


def analyze_cooldown(
    cooldown_samples: list[dict[str, object]], baseline_temp_c: float | None
) -> dict[str, object]:
    if not cooldown_samples:
        return {}
    pairs = [
        (float(s["elapsed_s"]), t)
        for s in cooldown_samples
        if (t := extract_temp(s)) is not None
    ]
    if len(pairs) < 2:
        return {}
    t_start, temp_start = pairs[0]
    temp_end = pairs[-1][1]
    rel_pairs = [(t - t_start, temp) for t, temp in pairs]

    def temp_at(sec: float) -> float | None:
        best = None
        best_dist = float("inf")
        for dt, temp in rel_pairs:
            dist = abs(dt - sec)
            if dist < best_dist and dist <= 3.0:
                best_dist = dist
                best = temp
        return best

    drops = {}
    for horizon in (30, 60, 120, 180):
        val = temp_at(float(horizon))
        if val is not None:
            drops[f"temp_at_{horizon}s_c"] = round(val, 3)
            drops[f"drop_at_{horizon}s_c"] = round(temp_start - val, 3)

    half_life_s = None
    tau_s = None
    if baseline_temp_c is not None and temp_start - baseline_temp_c >= 2.0:
        excess0 = temp_start - baseline_temp_c
        target_half = baseline_temp_c + 0.5 * excess0
        for dt, temp in rel_pairs:
            if temp <= target_half:
                half_life_s = round(dt, 2)
                break
        # Fit exponential decay ln((T(t)-T_base)/(T0-T_base)) = -t / tau over first 120s
        fit_pts = [
            (dt, math.log((temp - baseline_temp_c) / excess0))
            for dt, temp in rel_pairs
            if 5.0 <= dt <= 120.0 and temp - baseline_temp_c > 1.0
        ]
        if len(fit_pts) >= 5:
            slope = linear_slope_per_min(fit_pts)
            if slope is not None and slope < -1e-6:
                tau_s = round(-60.0 / slope, 2)

    return {
        "start_temp_c": round(temp_start, 3),
        "end_temp_c": round(temp_end, 3),
        "total_drop_c": round(temp_start - temp_end, 3),
        "half_life_s": half_life_s,
        "tau_exponential_s": tau_s,
        **drops,
    }


def summarize_requests(
    requests: list[dict[str, object]], phase: str, wall_seconds: float
) -> dict[str, object]:
    phase_reqs = [r for r in requests if r.get("phase") == phase]
    ok_reqs = [r for r in phase_reqs if r.get("ok")]
    prompt_tokens = sum(int(r.get("prompt_tokens") or 0) for r in ok_reqs)
    cached_tokens = sum(int(r.get("cached_tokens") or 0) for r in ok_reqs)
    completion_tokens = sum(int(r.get("completion_tokens") or 0) for r in ok_reqs)
    latencies = [float(r["latency_s"]) for r in ok_reqs if r.get("latency_s") is not None]
    pred_speeds = [
        float(r["predicted_per_second"])
        for r in ok_reqs
        if isinstance(r.get("predicted_per_second"), (int, float))
    ]
    prompt_speeds = [
        float(r["prompt_per_second"])
        for r in ok_reqs
        if isinstance(r.get("prompt_per_second"), (int, float))
    ]
    return {
        "total": len(phase_reqs),
        "ok": len(ok_reqs),
        "failed": len(phase_reqs) - len(ok_reqs),
        "prompt_tokens": prompt_tokens,
        "uncached_prompt_tokens": max(0, prompt_tokens - cached_tokens),
        "cached_tokens": cached_tokens,
        "completion_tokens": completion_tokens,
        "wall_seconds": round(wall_seconds, 2),
        "agg_completion_tok_per_s": round(completion_tokens / wall_seconds, 2)
        if wall_seconds > 0
        else 0.0,
        "agg_prompt_tok_per_s": round(
            max(0, prompt_tokens - cached_tokens) / wall_seconds, 2
        )
        if wall_seconds > 0
        else 0.0,
        "agg_total_tok_per_s": round(
            (max(0, prompt_tokens - cached_tokens) + completion_tokens) / wall_seconds, 2
        )
        if wall_seconds > 0
        else 0.0,
        "latency_s_p50": round(percentile(latencies, 0.50) or 0.0, 3)
        if latencies
        else None,
        "latency_s_p95": round(percentile(latencies, 0.95) or 0.0, 3)
        if latencies
        else None,
        "engine_pred_tok_per_s_median": round(percentile(pred_speeds, 0.50) or 0.0, 2)
        if pred_speeds
        else None,
        "engine_prompt_tok_per_s_median": round(percentile(prompt_speeds, 0.50) or 0.0, 2)
        if prompt_speeds
        else None,
    }


def summarize_run(
    metadata: dict[str, object],
    samples: list[dict[str, object]],
    requests: list[dict[str, object]],
    phase_durations: dict[str, float],
    host_temps_before: dict[str, float],
    host_temps_after: dict[str, float],
) -> dict[str, object]:
    by_phase: dict[str, list[dict[str, object]]] = {}
    for s in samples:
        by_phase.setdefault(str(s.get("phase", "unknown")), []).append(s)

    phases_summary = {
        name: summarize_phase_samples(
            items,
            steady_window_s=120.0 if name == "soak" else 60.0,
        )
        for name, items in by_phase.items()
    }

    baseline_temp = (
        phases_summary.get("baseline", {}).get("temp_c", {}).get("mean")
        if "baseline" in phases_summary
        else None
    )
    soak_summary = phases_summary.get("soak", {})
    soak_steady_temp = soak_summary.get("steady_temp_c", {}).get("mean")
    soak_peak_temp = soak_summary.get("temp_c", {}).get("max")
    soak_steady_power = soak_summary.get("steady_power_w_mean")

    all_temps = [t for s in samples if (t := extract_temp(s)) is not None]
    overall_peak_temp = max(all_temps) if all_temps else None
    all_tlimits = [
        float(s["tlimit_margin_c"])
        for s in samples
        if isinstance(s.get("tlimit_margin_c"), (int, float))
    ]
    min_tlimit = min(all_tlimits) if all_tlimits else None

    steady_rise_c = None
    thermal_resistance_c_per_w = None
    if baseline_temp is not None and soak_steady_temp is not None:
        steady_rise_c = round(float(soak_steady_temp) - float(baseline_temp), 3)
        if soak_steady_power and float(soak_steady_power) > 10.0:
            thermal_resistance_c_per_w = round(
                steady_rise_c / float(soak_steady_power), 4
            )

    cooldown = analyze_cooldown(
        by_phase.get("cooldown", []),
        None if baseline_temp is None else float(baseline_temp),
    )

    req_summaries = {
        phase: summarize_requests(requests, phase, phase_durations.get(phase, 0.0))
        for phase in ("mix", "soak")
        if phase in phase_durations
    }

    return {
        "schema_version": 1,
        "metadata": metadata,
        "headline": {
            "baseline_temp_c": baseline_temp,
            "overall_peak_temp_c": None
            if overall_peak_temp is None
            else round(overall_peak_temp, 3),
            "soak_peak_temp_c": soak_peak_temp,
            "soak_steady_temp_c": soak_steady_temp,
            "soak_steady_temp_slope_c_per_min": soak_summary.get(
                "steady_temp_slope_c_per_min"
            ),
            "steady_rise_above_baseline_c": steady_rise_c,
            "soak_steady_power_w": soak_steady_power,
            "thermal_resistance_c_per_w": thermal_resistance_c_per_w,
            "min_tlimit_margin_c": None if min_tlimit is None else round(min_tlimit, 2),
            "soak_steady_fan_pct": soak_summary.get("steady_fan_pct_mean"),
            "soak_steady_fan_rpm": soak_summary.get("steady_fan_rpm_mean"),
            "soak_peak_fan_rpm": soak_summary.get("fan_rpm", {}).get("max"),
            "soak_steady_clock_gr_mhz": soak_summary.get("steady_clock_gr_mhz_mean"),
            "soak_sw_thermal_slowdown_s": soak_summary.get("throttle_delta_s", {}).get(
                "sw_thermal_slowdown"
            ),
            "soak_hw_thermal_slowdown_s": soak_summary.get("throttle_delta_s", {}).get(
                "hw_thermal_slowdown"
            ),
            "soak_sw_power_cap_s": soak_summary.get("throttle_delta_s", {}).get(
                "sw_power_cap"
            ),
            "soak_agg_completion_tok_per_s": req_summaries.get("soak", {}).get(
                "agg_completion_tok_per_s"
            ),
            "soak_agg_total_tok_per_s": req_summaries.get("soak", {}).get(
                "agg_total_tok_per_s"
            ),
            "cooldown_half_life_s": cooldown.get("half_life_s"),
            "cooldown_tau_s": cooldown.get("tau_exponential_s"),
            "cooldown_drop_60s_c": cooldown.get("drop_at_60s_c"),
            "cooldown_drop_180s_c": cooldown.get("drop_at_180s_c"),
        },
        "phases": phases_summary,
        "requests": req_summaries,
        "cooldown": cooldown,
        "host_temps_before_c": host_temps_before,
        "host_temps_after_c": host_temps_after,
    }


def compare_runs(base: dict[str, object], treat: dict[str, object]) -> dict[str, object]:
    bh = base["headline"]
    th = treat["headline"]

    def delta(key: str) -> float | None:
        a, b = bh.get(key), th.get(key)
        if isinstance(a, (int, float)) and isinstance(b, (int, float)):
            return round(float(b) - float(a), 4)
        return None

    def pct_change(key: str) -> float | None:
        a, b = bh.get(key), th.get(key)
        if isinstance(a, (int, float)) and isinstance(b, (int, float)) and abs(float(a)) > 1e-9:
            return round(((float(b) - float(a)) / float(a)) * 100.0, 2)
        return None

    metrics = [
        ("baseline_temp_c", "°C", "starting idle GPU temp (confounder check)"),
        ("overall_peak_temp_c", "°C", "peak GPU temp"),
        ("soak_steady_temp_c", "°C", "steady-state GPU temp (final 120s of soak)"),
        ("steady_rise_above_baseline_c", "°C", "steady-state temp rise above baseline"),
        ("thermal_resistance_c_per_w", "°C/W", "power-normalized thermal resistance"),
        ("min_tlimit_margin_c", "°C", "minimum T.Limit thermal headroom"),
        ("soak_steady_fan_pct", "%", "steady-state GPU blower fan %"),
        ("soak_steady_fan_rpm", "RPM", "steady-state GPU blower fan RPM"),
        ("soak_peak_fan_rpm", "RPM", "peak GPU blower fan RPM"),
        ("soak_steady_power_w", "W", "steady-state GPU power draw"),
        ("soak_steady_clock_gr_mhz", "MHz", "steady-state graphics clock"),
        ("soak_agg_completion_tok_per_s", "tok/s", "soak decode throughput"),
        ("soak_agg_total_tok_per_s", "tok/s", "soak total throughput"),
        ("cooldown_half_life_s", "s", "cooldown half-life"),
        ("cooldown_tau_s", "s", "cooldown exponential tau"),
        ("cooldown_drop_60s_c", "°C", "temperature drop 60s after load"),
    ]
    rows = []
    for key, unit, desc in metrics:
        rows.append(
            {
                "metric": key,
                "unit": unit,
                "description": desc,
                "baseline": bh.get(key),
                "treatment": th.get(key),
                "delta": delta(key),
                "pct_change": pct_change(key),
            }
        )

    base_host = base.get("host_temps_before_c", {})
    treat_host = treat.get("host_temps_before_c", {})
    host_deltas = {
        k: round(float(treat_host[k]) - float(base_host[k]), 2)
        for k in sorted(set(base_host) & set(treat_host))
    }

    return {
        "baseline_label": base.get("metadata", {}).get("label", "baseline"),
        "treatment_label": treat.get("metadata", {}).get("label", "treatment"),
        "comparison": rows,
        "host_baseline_deltas_c": host_deltas,
        "baseline_requests": base.get("requests", {}),
        "treatment_requests": treat.get("requests", {}),
    }


def format_comparison_markdown(comp: dict[str, object]) -> str:
    b_lbl = comp["baseline_label"]
    t_lbl = comp["treatment_label"]
    lines = [
        f"# GPU Thermal Inference Eval: `{b_lbl}` vs `{t_lbl}`",
        "",
        f"| Metric | {b_lbl} | {t_lbl} | Delta ({t_lbl} - {b_lbl}) | % Change |",
        "|---|---:|---:|---:|---:|",
    ]
    for row in comp["comparison"]:
        unit = row["unit"]
        b_val = "N/A" if row["baseline"] is None else f"{row['baseline']} {unit}"
        t_val = "N/A" if row["treatment"] is None else f"{row['treatment']} {unit}"
        d_val = (
            "N/A"
            if row["delta"] is None
            else f"{row['delta']:+.3f} {unit}"
        )
        p_val = "N/A" if row["pct_change"] is None else f"{row['pct_change']:+.1f}%"
        lines.append(f"| {row['description']} | {b_val} | {t_val} | {d_val} | {p_val} |")
    if comp["host_baseline_deltas_c"]:
        lines.extend(["", "## Host Ambient/Chassis Baseline Drift (Before Run)", ""])
        for k, v in comp["host_baseline_deltas_c"].items():
            lines.append(f"- `{k}`: `{v:+.2f} °C`")
    return "\n".join(lines) + "\n"


def send_chat_request(
    endpoint: str,
    model: str,
    api_key: str | None,
    prompt: str,
    *,
    max_tokens: int,
    seed: int,
    reasoning_effort: str | None,
    timeout_s: float = 240.0,
) -> dict[str, object]:
    payload: dict[str, object] = {
        "model": model,
        "messages": [{"role": "user", "content": prompt}],
        "max_tokens": max_tokens,
        "temperature": 0,
        "seed": seed,
        "stream": False,
    }
    if reasoning_effort:
        payload["reasoning_effort"] = reasoning_effort
    data = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    url = endpoint.rstrip("/") + "/chat/completions"
    req = urllib.request.Request(url, data=data, headers=headers, method="POST")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    t0 = time.monotonic()
    try:
        with opener.open(req, timeout=timeout_s) as resp:
            body = json.loads(resp.read().decode("utf-8"))
        dt = time.monotonic() - t0
        usage = body.get("usage") or {}
        details = usage.get("prompt_tokens_details") or {}
        timings = body.get("timings") or {}
        return {
            "ok": True,
            "status": 200,
            "latency_s": round(dt, 4),
            "prompt_tokens": usage.get("prompt_tokens"),
            "cached_tokens": details.get("cached_tokens", 0),
            "completion_tokens": usage.get("completion_tokens"),
            "prompt_per_second": timings.get("prompt_per_second"),
            "predicted_per_second": timings.get("predicted_per_second"),
            "draft_n": timings.get("draft_n"),
            "draft_n_accepted": timings.get("draft_n_accepted"),
        }
    except urllib.error.HTTPError as exc:
        dt = time.monotonic() - t0
        return {
            "ok": False,
            "status": exc.code,
            "latency_s": round(dt, 4),
            "error": f"http_{exc.code}",
        }
    except Exception as exc:
        dt = time.monotonic() - t0
        return {
            "ok": False,
            "status": None,
            "latency_s": round(dt, 4),
            "error": type(exc).__name__,
        }


def safe_print(*args, **kwargs) -> None:
    """Print status output without aborting the eval if a detached stdout pipe closes."""
    try:
        print(*args, **kwargs)
    except BrokenPipeError:
        pass


def wait_for_cooldown(
    target_c: float,
    *,
    tolerance_c: float = 0.5,
    gpu_index: int = 0,
    exporter_url: str | None = None,
    timeout_s: float = 900.0,
    stable_readings: int = 5,
) -> float | None:
    deadline = time.monotonic() + timeout_s
    consecutive = 0
    last_temp: float | None = None
    while time.monotonic() < deadline:
        s = sample_gpu(gpu_index=gpu_index, exporter_url=exporter_url)
        temp = extract_temp(s)
        last_temp = temp
        if temp is not None:
            if temp <= target_c + tolerance_c:
                consecutive += 1
                safe_print(
                    f"[cooldown] temp={temp:.2f}°C <= {target_c + tolerance_c:.2f}°C "
                    f"({consecutive}/{stable_readings})",
                    flush=True,
                )
                if consecutive >= stable_readings:
                    return temp
            else:
                consecutive = 0
                safe_print(
                    f"[cooldown] temp={temp:.2f}°C (waiting for <= {target_c + tolerance_c:.2f}°C, "
                    f"fan={s.get('fan_pct')}% / {s.get('fan_rpm')} RPM)",
                    flush=True,
                )
        time.sleep(5.0)
    return last_temp


def run_experiment(args: argparse.Namespace) -> int:
    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    api_key = None
    if args.key_file:
        api_key = Path(args.key_file).read_text(encoding="utf-8").strip()

    if args.wait_cool_c is not None:
        safe_print(
            f"Waiting for GPU to reach <= {args.wait_cool_c + args.wait_cool_tolerance:.2f}°C...",
            flush=True,
        )
        cooled = wait_for_cooldown(
            args.wait_cool_c,
            tolerance_c=args.wait_cool_tolerance,
            gpu_index=args.gpu_index,
            exporter_url=args.exporter_url,
            timeout_s=args.wait_cool_timeout,
        )
        if cooled is None or cooled > args.wait_cool_c + args.wait_cool_tolerance:
            print(
                f"ERROR: GPU did not cool to target within {args.wait_cool_timeout}s "
                f"(last={cooled}°C)",
                file=sys.stderr,
            )
            return 2

    stop_event = threading.Event()
    phase_lock = threading.Lock()
    current_phase = ["baseline"]
    abort_reason: list[str] = []

    def handle_signal(signum, _frame):
        abort_reason.append(f"signal_{signum}")
        stop_event.set()

    signal.signal(signal.SIGINT, handle_signal)
    signal.signal(signal.SIGTERM, handle_signal)

    samples: list[dict[str, object]] = []
    requests_log: list[dict[str, object]] = []
    req_lock = threading.Lock()

    telemetry_path = out_dir / "telemetry.jsonl"
    requests_path = out_dir / "requests.jsonl"

    start_mono = time.monotonic()
    start_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    host_temps_before = read_host_temps()
    first_probe = sample_gpu(gpu_index=args.gpu_index, exporter_url=args.exporter_url)

    def sampler_loop():
        with telemetry_path.open("w", encoding="utf-8") as fh:
            while not stop_event.is_set():
                tick_start = time.monotonic()
                s = sample_gpu(gpu_index=args.gpu_index, exporter_url=args.exporter_url)
                with phase_lock:
                    phase_name = current_phase[0]
                s["phase"] = phase_name
                s["elapsed_s"] = round(float(s["mono"]) - start_mono, 3)
                samples.append(s)
                fh.write(json.dumps(s, separators=(",", ":")) + "\n")
                fh.flush()
                temp = extract_temp(s)
                if temp is not None and temp >= args.max_temp_c:
                    abort_reason.append(f"thermal_safety_limit_{temp:.2f}C")
                    stop_event.set()
                    break
                sleep_for = args.sample_interval - (time.monotonic() - tick_start)
                if sleep_for > 0:
                    stop_event.wait(sleep_for)

    def set_phase(name: str):
        with phase_lock:
            current_phase[0] = name
        elapsed = time.monotonic() - start_mono
        latest = samples[-1] if samples else first_probe
        safe_print(
            f"[t={elapsed:6.1f}s] === PHASE: {name} === "
            f"(temp={extract_temp(latest)}°C, fan={latest.get('fan_pct')}% / "
            f"{latest.get('fan_rpm')} RPM, power={latest.get('power_w')} W)",
            flush=True,
        )

    def sleep_phase(duration_s: float, label: str):
        end = time.monotonic() + duration_s
        next_log = time.monotonic() + 30.0
        while not stop_event.is_set() and time.monotonic() < end:
            if time.monotonic() >= next_log:
                latest = samples[-1] if samples else first_probe
                rem = max(0.0, end - time.monotonic())
                safe_print(
                    f"[{label}] rem={rem:5.0f}s temp={extract_temp(latest)}°C "
                    f"fan={latest.get('fan_pct')}% ({latest.get('fan_rpm')} RPM) "
                    f"power={latest.get('power_w')}W clock={latest.get('clock_gr_mhz')}MHz",
                    flush=True,
                )
                next_log = time.monotonic() + 30.0
            stop_event.wait(min(1.0, max(0.0, end - time.monotonic())))

    def run_load_phase(
        phase_name: str,
        duration_s: float,
        concurrency: int,
        prompt_words: int,
        max_tokens: int,
        seed_base: int,
        req_fh,
    ) -> float:
        set_phase(phase_name)
        phase_start = time.monotonic()
        phase_end = phase_start + duration_s
        seq_counter = [0]
        seq_lock = threading.Lock()

        def worker_fn(worker_idx: int):
            while not stop_event.is_set() and time.monotonic() < phase_end:
                with seq_lock:
                    seq = seq_counter[0]
                    seq_counter[0] += 1
                prompt = build_deterministic_prompt(phase_name, seq, prompt_words)
                req_start_elapsed = round(time.monotonic() - start_mono, 3)
                result = send_chat_request(
                    args.endpoint,
                    args.model,
                    api_key,
                    prompt,
                    max_tokens=max_tokens,
                    seed=seed_base + seq,
                    reasoning_effort=args.reasoning_effort,
                )
                record = {
                    "phase": phase_name,
                    "seq": seq,
                    "worker": worker_idx,
                    "started_elapsed_s": req_start_elapsed,
                    "finished_elapsed_s": round(time.monotonic() - start_mono, 3),
                    **result,
                }
                with req_lock:
                    requests_log.append(record)
                    req_fh.write(json.dumps(record, separators=(",", ":")) + "\n")
                    req_fh.flush()

        with ThreadPoolExecutor(max_workers=concurrency) as pool:
            futs = [pool.submit(worker_fn, i) for i in range(concurrency)]
            next_log = time.monotonic() + 30.0
            while not stop_event.is_set() and time.monotonic() < phase_end:
                if time.monotonic() >= next_log:
                    latest = samples[-1] if samples else first_probe
                    rem = max(0.0, phase_end - time.monotonic())
                    with req_lock:
                        done_cnt = sum(
                            1 for r in requests_log if r["phase"] == phase_name and r["ok"]
                        )
                        fail_cnt = sum(
                            1
                            for r in requests_log
                            if r["phase"] == phase_name and not r["ok"]
                        )
                    safe_print(
                        f"[{phase_name}] rem={rem:5.0f}s done={done_cnt} fail={fail_cnt} "
                        f"temp={extract_temp(latest)}°C fan={latest.get('fan_pct')}% "
                        f"({latest.get('fan_rpm')} RPM) power={latest.get('power_w')}W "
                        f"clock={latest.get('clock_gr_mhz')}MHz util={latest.get('util_gpu_pct')}%",
                        flush=True,
                    )
                    next_log = time.monotonic() + 30.0
                stop_event.wait(min(1.0, max(0.0, phase_end - time.monotonic())))
            set_phase(f"{phase_name}_drain")
            for fut in futs:
                fut.result()

        return time.monotonic() - phase_start

    sampler_thread = threading.Thread(target=sampler_loop, daemon=True)
    sampler_thread.start()

    phase_durations: dict[str, float] = {}
    try:
        with requests_path.open("w", encoding="utf-8") as req_fh:
            if args.baseline_seconds > 0:
                set_phase("baseline")
                t_b = time.monotonic()
                sleep_phase(args.baseline_seconds, "baseline")
                phase_durations["baseline"] = time.monotonic() - t_b

            if not stop_event.is_set() and args.mix_seconds > 0:
                phase_durations["mix"] = run_load_phase(
                    "mix",
                    args.mix_seconds,
                    args.mix_concurrency,
                    args.mix_prompt_words,
                    args.mix_max_tokens,
                    10000,
                    req_fh,
                )

            if not stop_event.is_set() and args.soak_seconds > 0:
                phase_durations["soak"] = run_load_phase(
                    "soak",
                    args.soak_seconds,
                    args.soak_concurrency,
                    args.soak_prompt_words,
                    args.soak_max_tokens,
                    20000,
                    req_fh,
                )

            if not stop_event.is_set() and args.cooldown_seconds > 0:
                set_phase("cooldown")
                t_c = time.monotonic()
                sleep_phase(args.cooldown_seconds, "cooldown")
                phase_durations["cooldown"] = time.monotonic() - t_c
    finally:
        stop_event.set()
        sampler_thread.join(timeout=5.0)

    host_temps_after = read_host_temps()
    end_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())

    metadata = {
        "label": args.label,
        "notes": args.notes,
        "started_at": start_iso,
        "ended_at": end_iso,
        "total_wall_s": round(time.monotonic() - start_mono, 2),
        "aborted": abort_reason or None,
        "gpu_name": first_probe.get("name"),
        "driver_version": first_probe.get("driver_version"),
        "power_limit_w": first_probe.get("power_limit_w"),
        "mem_total_mib": first_probe.get("mem_total_mib"),
        "mem_used_mib_start": first_probe.get("mem_used_mib"),
        "model": args.model,
        "reasoning_effort": args.reasoning_effort,
        "config": {
            "baseline_seconds": args.baseline_seconds,
            "mix_seconds": args.mix_seconds,
            "mix_concurrency": args.mix_concurrency,
            "mix_prompt_words": args.mix_prompt_words,
            "mix_max_tokens": args.mix_max_tokens,
            "soak_seconds": args.soak_seconds,
            "soak_concurrency": args.soak_concurrency,
            "soak_prompt_words": args.soak_prompt_words,
            "soak_max_tokens": args.soak_max_tokens,
            "cooldown_seconds": args.cooldown_seconds,
            "sample_interval": args.sample_interval,
            "max_temp_c": args.max_temp_c,
        },
        "host": socket.gethostname(),
    }

    summary = summarize_run(
        metadata,
        samples,
        requests_log,
        phase_durations,
        host_temps_before,
        host_temps_after,
    )
    (out_dir / "summary.json").write_text(
        json.dumps(summary, indent=2) + "\n", encoding="utf-8"
    )
    safe_print(json.dumps(summary["headline"], indent=2), flush=True)
    return 1 if abort_reason else 0


def run_compare(args: argparse.Namespace) -> int:
    base = json.loads((Path(args.baseline) / "summary.json").read_text(encoding="utf-8"))
    treat = json.loads(
        (Path(args.treatment) / "summary.json").read_text(encoding="utf-8")
    )
    comp = compare_runs(base, treat)
    md = format_comparison_markdown(comp)
    if args.out_json:
        Path(args.out_json).write_text(json.dumps(comp, indent=2) + "\n", encoding="utf-8")
    if args.out_md:
        Path(args.out_md).write_text(md, encoding="utf-8")
    print(md)
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_run = sub.add_parser("run", help="Run a controlled GPU thermal inference eval")
    p_run.add_argument("--endpoint", required=True)
    p_run.add_argument("--model", required=True)
    p_run.add_argument("--label", required=True)
    p_run.add_argument("--out-dir", required=True)
    p_run.add_argument("--key-file")
    p_run.add_argument("--exporter-url")
    p_run.add_argument("--notes", default="")
    p_run.add_argument("--gpu-index", type=int, default=0)
    p_run.add_argument("--reasoning-effort", default="low")
    p_run.add_argument("--baseline-seconds", type=float, default=60.0)
    p_run.add_argument("--mix-seconds", type=float, default=180.0)
    p_run.add_argument("--mix-concurrency", type=int, default=4)
    p_run.add_argument("--mix-prompt-words", type=int, default=1600)
    p_run.add_argument("--mix-max-tokens", type=int, default=512)
    p_run.add_argument("--soak-seconds", type=float, default=420.0)
    p_run.add_argument("--soak-concurrency", type=int, default=8)
    p_run.add_argument("--soak-prompt-words", type=int, default=2000)
    p_run.add_argument("--soak-max-tokens", type=int, default=768)
    p_run.add_argument("--cooldown-seconds", type=float, default=180.0)
    p_run.add_argument("--sample-interval", type=float, default=1.0)
    p_run.add_argument("--max-temp-c", type=float, default=91.0)
    p_run.add_argument("--wait-cool-c", type=float)
    p_run.add_argument("--wait-cool-tolerance", type=float, default=0.5)
    p_run.add_argument("--wait-cool-timeout", type=float, default=900.0)

    p_cool = sub.add_parser(
        "wait-cooldown", help="Wait for GPU to return to baseline temperature"
    )
    p_cool.add_argument("--target-c", type=float, required=True)
    p_cool.add_argument("--tolerance-c", type=float, default=0.5)
    p_cool.add_argument("--gpu-index", type=int, default=0)
    p_cool.add_argument("--exporter-url")
    p_cool.add_argument("--timeout", type=float, default=900.0)
    p_cool.add_argument("--stable-readings", type=int, default=5)

    p_cmp = sub.add_parser("compare", help="Compare two thermal eval runs")
    p_cmp.add_argument("--baseline", required=True)
    p_cmp.add_argument("--treatment", required=True)
    p_cmp.add_argument("--out-json")
    p_cmp.add_argument("--out-md")

    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    if args.cmd == "run":
        return run_experiment(args)
    if args.cmd == "wait-cooldown":
        final = wait_for_cooldown(
            args.target_c,
            tolerance_c=args.tolerance_c,
            gpu_index=args.gpu_index,
            exporter_url=args.exporter_url,
            timeout_s=args.timeout,
            stable_readings=args.stable_readings,
        )
        return (
            0
            if final is not None and final <= args.target_c + args.tolerance_c
            else 1
        )
    if args.cmd == "compare":
        return run_compare(args)
    return 1


if __name__ == "__main__":
    sys.exit(main())
