# Local LLM inference evaluation suite

`homelab eval` is one unified, reusable evaluation command for any local
OpenAI-compatible inference endpoint (`llama.cpp`, `vLLM`, `SGLang`, `MLX`,
`ONNX`, or custom servers). Every kind of local inference experiment shares one
command, one schema-versioned run bundle (`schema/output/eval-bundle.schema.json`),
and one multi-run comparison workflow with automatic confounder checks.

It builds directly on the measurement, sweep, replay, engine-residency, and
sandboxed task primitives of [`homelab workload`](workload.md) without requiring
a fleet roster or an ingested workload store.

## Four workflows, one command

### 1. Comparing models (throughput, latency, prefix cache & quality)

```sh
homelab eval --endpoint http://127.0.0.1:8000/v1 \
  --model model-a --suite perf,quality \
  --concurrency 4 --prompt-tokens 4096 --warm-delta-tokens 512 --output-tokens 256 \
  --engine vllm --quantization NVFP4 --kv fp8 \
  --label experiment=model-compare --label variant=a
```

- `perf` runs a cold pass followed by a warm prefix-extended pass to measure
  output throughput, aggregate decode, cold prefill, TTFT/ITL/E2E percentiles,
  prefix-cache hit rate, and cold-vs-warm TTFT speedup.
- `quality` runs built-in deterministic micro-evals across `tool-calling`
  (selection, typed arguments, abstention), `coding` (bug fixes, algorithms,
  execution tracing), and `reasoning` (unit math, constraint solving, strict
  JSON extraction), scored with 95% Wilson confidence intervals. Filter with
  `--quality-categories tool-calling,coding,reasoning`, supply custom cases
  with `--quality-file <path>`, or also run sandboxed repository PR tasks with
  `--tasks <file>` (strictly local-only).

### 2. Testing hardware & cooling (sustained thermal/power soak & cooldown)

```sh
homelab eval --endpoint http://127.0.0.1:8000/v1 \
  --model model-a --suite soak \
  --host local --duration 600 --cooldown 120 --telemetry-interval 1000 \
  --concurrency 4 --prompt-tokens 4096 --output-tokens 256 \
  --cooling "push-pull-intake,fan-curve=stock" \
  --save-data cooling-ab --name stock-blower
```

- Polls 1 Hz GPU, CPU, and chassis/ambient telemetry across `baseline`, `load`,
  and `cooldown` phases:
  - GPU core & memory temperature, **T.Limit headroom** (`--tlimit` override or
    driver-reported margin), internal **fan % and RPM**, **power draw vs cap**,
    SM & memory clocks, VRAM use, and **SW/HW thermal & power-cap/power-brake
    slowdown counters**.
  - **Steady-state window** (final 30% of load) mean temperature, power, fan,
    clock, and temperature slope (°C/min).
  - **Throughput retention** comparing the last 20% against the first 20% of
    the soak to surface clock-drop degradation.
  - **Post-load cooldown decay curve** (`dropC`, `timeToHalfDropSeconds`,
    `timeToWithin5CSeconds`, average decay rate, and exponential time constant
    τ).
  - **Host ambient & chassis sensor drift checks** flagging significant
    ambient/chassis shifts during a run.

### 3. Comparing inference engines & configs (sweeps & real-workload replays)

```sh
# Context × concurrency sweep
homelab eval --endpoint http://127.0.0.1:8000/v1 \
  --model model-a --suite sweep \
  --contexts 4096,16384,32768 --concurrency 8 --context 32768 \
  --host local --strict-residency \
  --engine llama.cpp --quantization Q4_K_M --kv q8_0 --speculative mtp:3 \
  --batch-config "slots=8,ubatch=512"

# Real-workload trace replay (from `homelab workload --export benchmark`)
homelab eval --endpoint http://127.0.0.1:8000/v1 \
  --model model-a --suite replay \
  --profile ~/.local/share/homelab/workload/reports/30d/benchmark/busiest-day.json \
  --concurrency 16 --rate 600 --replicas 4 --engine sglang
```

- Recognizes `llama.cpp`, `vllm`, `sglang`, `mlx`, and `onnx`.
- `--strict-residency` refuses to start if the host probe detects multi-GPU
  splitting, CPU/disk offloading, or engine swap above 1 GiB.

### 4. Durable raw data (`data/`) & multi-run A/B comparison

Every run writes a self-contained bundle directory containing:

| File               | Contents                                                                        |
| ------------------ | ------------------------------------------------------------------------------- |
| `bundle.json`      | Schema-versioned (`schemaVersion: 1`) provenance, labels, metrics & summary     |
| `requests.jsonl`   | Per-request latency, TTFT, ITL, token & cache counts (no prompts or secrets)    |
| `telemetry.jsonl`  | 1 Hz GPU, CPU & chassis/ambient telemetry time series (when `--host` is set)    |
| `summary.md`       | Human-readable Markdown summary                                                 |
| `assumptions.json` | Directly importable via `homelab workload --assumptions <dir>/assumptions.json` |

By default, private runs save under `~/.local/share/homelab/eval/runs/<run-id>/`
(override with `--out <dir>` or `HOMELAB_EVAL_DIR`).

To commit durable, source-controlled raw experiment data into the repository's
`data/` directory (ignored by Prettier and excluded from the published npm
package), pass `--save-data <experiment>`:

```sh
homelab eval --endpoint http://127.0.0.1:8000/v1 \
  --model model-a --suite perf,quality,soak --host local \
  --save-data rtx5090-cooling --name run-a \
  --artifact weights:model-a.gguf:<sha256>:<bytes> \
  --draft-model draft-1b --vision-adapter mmproj.gguf \
  --cooling "case-closed,intake-1200rpm"
```

`--save-data` captures complete provenance (model artifacts/SHA-256/sizes,
hardware GPU/PCIe/power limit/CPU/RAM/cooling, software OS/kernel/driver/CUDA/
Vulkan/engine version & launch flags) while strictly sanitizing all output per
`features/rules/identity.feature` (redacting secret flags/tokens, home
directory paths, emails, tailnet hostnames, and remote SSH aliases).

Compare two or more bundles anytime in Markdown or `--json`:

```sh
homelab eval --compare data/rtx5090-cooling/run-a data/rtx5090-cooling/run-b
homelab eval --compare run-a run-b run-c --baseline run-a --json --out comparison.json
homelab eval --list
homelab eval --show data/rtx5090-cooling/run-a
homelab eval --schema
```

Comparison reports compute absolute and percentage deltas across performance,
sweep cells, quality (with 95% Wilson CI overlap), and thermals/cooling, and
automatically flag confounders (`ambient_temperature_mismatch`,
`ambient_drift_during_run`, `power_cap_mismatch`, `concurrency_mismatch`,
`thermal_throttling_occurred`, `residency_violated`, `endpoint_failures`,
`quality_set_mismatch`).

## Endpoint & credential safety

- Local/private endpoints (`localhost`, `127.0.0.1`, `::1`, RFC 1918, `*.local`,
  Tailscale CGNAT and `*.ts.net`) are allowed by default.
- External endpoints are refused unless `--allow-external` is explicitly
  passed. Private repository tasks (`--tasks`) are never sent externally.
- Pass credentials via `--key-file <path>` or environment variables
  (`HOMELAB_EVAL_KEY`, falling back to `HOMELAB_BENCHMARK_KEY`). API keys are
  never accepted on argv and never written to bundles, logs, or reports.
