# RTX PRO 6000 Blackwell Max-Q External Cooling Experiment (2027-01-01)

Empirical before/after thermal inference evaluation testing whether an **AC Infinity CLOUDPLATE T9-N** (3U rack-mount intake fan panel) meaningfully cools an **NVIDIA RTX PRO 6000 Blackwell Max-Q Workstation Edition** (250 W power cap) under sustained homelab LLM inference.

## Hardware, Software & Model Configuration

- **GPU:** NVIDIA RTX PRO 6000 Blackwell Max-Q Workstation Edition (96 GiB ECC VRAM, 86,176 MiB used, blower cooler, VBIOS `98.02.6A.00.03`, OCuLink PCIe Gen4 x4, configured **250 W** power cap vs 300 W default; max operating 92 °C, slowdown 95 °C, shutdown 98 °C)
- **External Fan Under Test:** AC Infinity CLOUDPLATE T9-N (3U Rack Mount Fan Panel, Intake Airflow) — **OFF** vs **ON at MAX speed (level 6)**
- **Host:** AMD Ryzen 9 9955HX (16C/32T), 60 GiB RAM, Ubuntu 26.04.1 LTS (`7.0.0-56-generic x86_64`)
- **Driver / CUDA:** NVIDIA `620.85.02`, CUDA `13.5`
- **Inference Engine:** `llama.cpp` `llama-server` `1.2.0-dev` (build `13810`, commit `2bbde6cd1`), `CUDA0`, `--n-gpu-layers all`, `--parallel 16`, `--ctx-size 8388608`, Q8_0 KV cache, Flash Attention ON, DFlash-2 speculative decoding (`n_max=7`, probabilistic)
- **Model:** `muse-glimmer` (`Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf` + DFlash-2 draft + BF16 mmproj), `temperature=0`, `reasoning_effort=low`
- **Eval Harness:** [`ansible/ubuntu/tests/gpu_thermal_eval.py`](../../ansible/ubuntu/tests/gpu_thermal_eval.py)

## Controlled Protocol

Both runs executed the exact same deterministic, seeded coding workload (unique prefixes per request so prefix cache could not skip prefill):
1. **Baseline idle (60 s):** Zero inference load.
2. **Coding mix (180 s):** 4 concurrent workers, ~4.1K-token prompts, 512 output tokens.
3. **Heavy inference soak (420 s):** 8 concurrent workers, ~5.1K-token prompts, 768 output tokens (pinned at the 250 W power cap).
4. **Post-load cooldown (180 s):** Zero inference load after in-flight requests drained.

Workload equivalence was virtually exact: during the 420 s soak phase, **both runs processed exactly 87 requests, 429,728 prompt tokens (417,098 uncached), and 66,816 completion tokens** at **250.10 W vs 249.96 W** (0.05% power variance).

## Results Summary (`fans-off` vs `fans-on-max`)

| Metric | Run 1 (`fans-off`) | Run 2 (`fans-on-max`) | Delta (`on - off`) | % Change |
| --- | ---: | ---: | ---: | ---: |
| Starting idle GPU temp | 38.46 °C | 37.29 °C | -1.17 °C | -3.0% |
| **Overall peak GPU temp** | **74.57 °C** | **73.28 °C** | **-1.29 °C** | **-1.7%** |
| **Steady-state GPU temp** (final 120 s of soak) | **72.73 °C** | **71.50 °C** | **-1.23 °C** | **-1.7%** |
| Steady-state temp slope ($dT/dt$, final 120 s) | +0.255 °C/min | -0.141 °C/min | -0.396 °C/min | stabilized |
| Steady-state temp rise above baseline | +34.27 °C | +34.21 °C | -0.06 °C | -0.2% |
| Minimum T.Limit headroom (92 °C max) | 17.0 °C | 19.0 °C | +2.0 °C | +11.8% |
| **Steady-state GPU internal blower %** | **66.0%** | **59.4%** | **-6.6 pts** | **-10.1%** |
| **Steady-state GPU internal blower RPM** | **2208.9 RPM** | **1984.0 RPM** | **-224.9 RPM** | **-10.2%** |
| **Peak GPU internal blower RPM** | **2381 RPM** | **2184 RPM** | **-197 RPM** | **-8.3%** |
| Steady-state GPU power draw | 250.10 W | 249.96 W | -0.14 W | -0.1% |
| Steady-state graphics clock | 1814.4 MHz | 1848.9 MHz | +34.5 MHz | +1.9% |
| SW / HW thermal slowdown | 0.0 s / 0.0 s | 0.0 s / 0.0 s | 0.0 s | 0% |
| Soak decode throughput (87 reqs) | 152.57 tok/s | 152.95 tok/s | +0.38 tok/s | +0.2% |
| Cooldown half-life ($t_{1/2}$, from soak end) | 56.01 s | 48.43 s | -7.58 s | -13.5% |
| **GPU temp 180 s after soak ended** | **48.52 °C** | **44.36 °C** (`43.71 °C` final) | **-4.17 °C** | **-8.6%** |

## Key Findings & Interpretation

1. **Core temperature barely moved (-1.2 to -1.3 °C), because the card is already well below thermal limits — and NVIDIA's blower curve trades extra intake airflow for lower blower RPM.**
   - Even with external fans completely OFF, the RTX PRO 6000 Max-Q at its 250 W cap peaked at **74.57 °C** (`17 °C` below its 92 °C max operating spec and `20 °C` below 95 °C slowdown), with **0.0 s** of thermal throttling.
   - Turning the CLOUDPLATE T9-N to **MAX** dropped steady-state core temperature by only **1.23 °C** (`72.73 °C → 71.50 °C`), while letting the GPU's own blower slow down by **-225 RPM (-10.2%)** (`2209 → 1984 RPM`) and reversing the slow heat-soak creep (`+0.26 °C/min → -0.14 °C/min`).
2. **Zero meaningful inference performance gain (+0.2% throughput, +34.5 MHz clock).**
   - Under sustained load, the card is 100% bound by its **250 W power cap** (`410–423 s` of SW power cap in both runs), not thermals.
3. **Post-load cooldown is noticeably faster (-7.6 s half-life, -4.2 °C cooler after 3 minutes).**
   - Flushing hot air from the rack helps the GPU shed residual heat after inference bursts (`48.5 °C` vs `44.4 °C` at +180 s).
4. **Methodological note on Run 2:**
   - An SSH disconnect ended the foreground wrapper right at the end of `soak_drain` (`t=683 s`) after all 132 requests finished; cooldown sampling resumed ~10 s later with exact monotonic timestamps anchored to `t=0`.
   - Two unrelated host CPU `bun test` jobs started on the worker CPU near the end of Run 2 (load avg `10.9`), raising the host mini-PC's CPU/RAM post-run hwmon readings by `+8–10 °C`; the external GPU was unaffected (`0%` competing GPU load).

## Files in This Dataset

- [`manifest.json`](manifest.json) — complete hardware, software, model, engine, and protocol metadata
- [`comparison.json`](comparison.json) / [`comparison.md`](comparison.md) — machine-readable and Markdown A/B comparison
- [`run-1-fans-off/`](run-1-fans-off/) — raw `telemetry.jsonl` (1 Hz), `requests.jsonl`, and `summary.json`
- [`run-2-fans-on-max/`](run-2-fans-on-max/) — raw `telemetry.jsonl` (1 Hz), `requests.jsonl`, and `summary.json`
