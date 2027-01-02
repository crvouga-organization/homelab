# Durable Inference Evaluation Data

This directory holds durable, source-controlled raw experiment bundles written
by `homelab eval --save-data <experiment>` (as well as standalone thermal eval
datasets).

- Every `homelab eval` bundle lives at `data/<experiment>/<run-id>/` and contains:
  - `bundle.json` — schema-versioned (`schemaVersion: 1`) complete provenance,
    labels, stage metrics, thermal/cooling analysis, and executive summary.
  - `requests.jsonl` — per-request timing, token, TTFT, ITL, and cache metrics
    (no raw prompts, completions, or credentials).
  - `telemetry.jsonl` — 1 Hz GPU, CPU, and chassis/ambient sensor time series
    (when `--host` telemetry was collected).
  - `summary.md` — human-readable Markdown report.
  - `assumptions.json` — compatible with `homelab workload --assumptions`.
- Files here are strictly identity-sanitized (no real hostnames, emails,
  tailnet names, home directory paths, or credentials), ignored by Prettier,
  and excluded from the published npm package.
- Compare saved runs anytime with:

```sh
homelab eval --compare data/<experiment>/<run-a> data/<experiment>/<run-b>
```

## Recorded Datasets

| Directory | Date | Hardware | Model / Engine | Summary |
| --- | --- | --- | --- | --- |
| [`rtx-pro-6000-maxq-fans-2027-01-01`](rtx-pro-6000-maxq-fans-2027-01-01/README.md) | 2027-01-01 | RTX PRO 6000 Blackwell Max-Q (250 W cap, OCuLink Gen4 x4) + AC Infinity CLOUDPLATE T9-N (3U Intake) | Muse-Glimmer-1.5-30B INT4 GGUF + DFlash-2 (`llama.cpp` b13810) | Controlled A/B thermal inference eval: external rack intake fans OFF vs MAX speed |
