# Ephemeral Cloud GPU Nodes

`homelab rent` extends homelab to rent dedicated, non-preemptible cloud GPU
nodes (NVIDIA RTX 5090 32 GB and RTX PRO 6000 Blackwell Workstation 96 GB),
integrate them as first-class fleet inference nodes, run production coding
agents and controlled benchmarks, and produce an evidence-based hardware
purchasing decision report.

## Provider Comparison (Dedicated On-Demand, Non-Preemptible)

| Provider                      | Virtualization                             |             Typical RTX 5090 32 GB | Typical RTX PRO 6000 WS 96 GB | Cloud-Init & Systemd                                                  | Provider Auto-Terminate                               | API Teardown Verification                                                          |
| ----------------------------- | ------------------------------------------ | ---------------------------------: | ----------------------------: | --------------------------------------------------------------------- | ----------------------------------------------------- | ---------------------------------------------------------------------------------- |
| **TensorDock** (`tensordock`) | Full KVM Ubuntu VM (PCIe passthrough)      |                    ~$0.55–$0.95/hr |               ~$1.80–$2.40/hr | Native `cloud_init` + full `systemd`/Tailscale/Beszel parity          | In-instance expiry timer + `homelab rent --reconcile` | `DELETE /api/v2/instances/{id}` + `GET` 404 check                                  |
| **Vast.ai** (`vast`)          | Verified KVM VM hosts or Docker containers | ~$0.40–$0.70/hr (median ~$0.66/hr) |               ~$1.50–$2.20/hr | VM hosts support full Ubuntu; containers require userspace supervisor | In-instance watchdog + `homelab rent --reconcile`     | `DELETE /api/v0/instances/{id}/` (never `stop`, avoids disk billing) + `GET` check |
| **RunPod** (`runpod`)         | Secure Cloud dedicated container pods      |                          ~$1.39/hr |                     ~$2.69/hr | Container only (no systemd PID 1)                                     | Native RFC 3339 `stopAt` (`POST`/`PATCH /v2/pods`)    | `DELETE /v2/pods/{id}` + volume cleanup + `GET` check                              |

`homelab rent --compare` ranks full KVM Ubuntu VMs ahead of container-only
hosts because homelab's worker contract (`docs/worker-requirements.md`)
requires `systemd`, Tailscale, `nftables`, and Beszel agent parity. Within a
virtualization tier, reliable (`>=98%`) hosts with the lowest combined compute
plus storage hourly rate win.

The rental ledger can include other providers such as CloudRift.
`homelab rent --status --id <id>` shows the recorded deadline separately
from any deadline returned by the provider. With no supported adapter,
`providerChecked` is false, `liveStatus` is `unknown` and `providerExpiresAt`
is null. Check billing directly with the provider. The recorded deadline
alone cannot establish that charges have stopped. Reconciliation reports
`unsupported-provider` and continues with other leases. The unsupported
record stays read-only, including when another rental requests its ID.

## Verified Model Deployment: Muse Glimmer 1.5 NVFP4

- **Checkpoint:** `meta-models/Muse-Glimmer-1.5-30B-NVFP4` pinned to commit `10be8b0abc62ea899ac715f7d9ad29517b203604`
- **Drafter:** `meta-models/Muse-Glimmer-1.5-30B-NVFP4-assistant` (DFlash-2) pinned to commit `29586efd3008f8df8f0c6fd573ec283e3cd85e43`
- **License:** Apache-2.0
- **Footprint:** 17.40 GB weights + 1.87 GB DFlash-2 assistant = 19.27 GB (~17.95 GiB), leaving ~10 GiB on an RTX 5090 (32 GB) for KV cache and ~70 GiB on an RTX PRO 6000 Workstation (96 GB).
- **Compatible Engines:** `vllm` (recommended primary: native `dflash`, `nvfp4` KV cache, `--reasoning-parser muse_glimmer`, `--tool-call-parser muse_glimmer`), `sglang` (native `DFLASH`, `flashinfer_cutlass` FP4 GEMM, `--reasoning-parser muse`, `--tool-call-parser muse`), and `tensorrt-llm`.
- **Cold starts:** Use a vLLM build with the Muse Glimmer parsers and no legacy `--swap-space` option. The first streaming request after idle unload allows up to 30 minutes for the initial download and compilation, plus the usual ten minutes for generation. Verify a follow-up in the same session, including a tool result. A single greeting does not exercise assistant history replay.
- **Damaged downloads:** When the inference service starts, it compares each cached file of the pinned revision with its hash, as it does with a GGUF file. It deletes one that differs, which a power cut can leave, and the engine downloads it again.
- **Hard Residency Guarantees:** Every CUDA placement launched by `ansible/inference/cuda_engine.py` enforces:
  1. Single GPU per replica (`CUDA_VISIBLE_DEVICES=<idx>`, TP=1, PP=1, DP=1).
  2. Zero CPU offloading (`--cpu-offload-gb 0`, no CPU KV swapping, no `--offload-*` or `--enable-hierarchical-cache`).
  3. Zero disk offloading (`--kv-offloading-size 0`, no `disk_offload`).
  4. Exact pinned revision and quantization (no silent substitution).
  5. Explicit `--max-model-len` (no silent context truncation).
  6. Live startup verification via `nvidia-smi` and `/proc/<pid>/status` (`VmSwap`).

## Least-Privilege Fleet Integration

1. **Secrets:** Provider API keys (`rental-tensordock-api-key`, `rental-runpod-api-key`, `rental-vast-api-key`) are read exclusively on the manager via `src/secrets.ts` and are never granted to workers or logged.
2. **Worker Isolation:** Ephemeral cloud GPU records carry `labels.role = "ephemeral-gpu"`. `src/worker-credentials.ts` omits the fleet's shared Vault document (GitHub token, account password hash) and anchor secrets from that worker's Vault policy—granting ONLY its own token and its own `inference-origin-token` / `inference-tunnel-token`. Ephemeral GPU workers are also refused as fleet `anchor` or `canary`.
3. **Private Inference API:** The node runs the same `ansible/inference` origin (`127.0.0.1:11436`) exposed exclusively over Tailscale SSH or the authenticated Cloudflare Worker Access tunnel. No unauthenticated public inference port is opened.
4. **T3 Code Usage:** Because the node joins `services.inference` through the existing gateway/Cloudflare Worker `/v1` endpoint, select `Muse-Glimmer-1.5-30B` in T3 Code using your existing OpenAI-compatible inference provider configuration while retaining cloud providers for complex planning and reasoning.

## End-to-End Operational Workflow

```sh
# 1. Compare live dedicated on-demand RTX 5090 offers across providers (read-only)
homelab rent --compare --gpu rtx-5090 --hours 48

# 2. Preview exact 48h/72h cost, approval hash, and safeguards (incurs $0)
homelab rent --create --id gpu-rtx5090-1 --provider auto --gpu rtx-5090 \
  --hours 48 --max-budget 60 --model Muse-Glimmer-1.5-30B-NVFP4 --engine auto \
  --record-file infra/worker-records.json

# 3. Approve and provision (explicit --apply --yes --max-budget --approve HASH)
homelab rent --create --id gpu-rtx5090-1 --provider tensordock --gpu rtx-5090 \
  --hours 48 --max-budget 60 --model Muse-Glimmer-1.5-30B-NVFP4 --engine auto \
  --record-file infra/worker-records.json --approve <HASH> --apply --yes

# 4. Converge as a first-class fleet node
homelab converge --node gpu-rtx5090-1

# 5. Run controlled sweep, workload replay, and historical task evaluation
homelab workload --benchmark http://127.0.0.1:11435/v1 --sweep \
  --model Muse-Glimmer-1.5-30B --engine gpu-rtx5090-1 \
  --hardware "RTX 5090" --precision NVFP4 --kv NVFP4 \
  --concurrency 32 --context 262144 --minutes 90
homelab workload --evaluate http://127.0.0.1:11435/v1 --concurrency 4 \
  --model Muse-Glimmer-1.5-30B --precision NVFP4 --kv NVFP4

# 6. Monitor spend, expiration, and continuously update the purchasing decision report
homelab rent --status --id gpu-rtx5090-1
homelab rent --report --id gpu-rtx5090-1 --evidence telemetry.json

# 7. Extend explicitly (never silent) or tear down with verified billing release
homelab rent --extend --id gpu-rtx5090-1 --hours 24 --max-budget 80 --apply --yes
homelab rent --teardown --id gpu-rtx5090-1 --apply --yes
homelab rent --reconcile --apply --yes
```

Repeat the identical workflow with `--gpu rtx-pro-6000-workstation` to compare
the RTX PRO 6000 Blackwell Workstation 96 GB head-to-head.
