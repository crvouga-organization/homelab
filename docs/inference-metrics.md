# Reading inference measurements

## Prometheus exposition

The manager's gateway and each worker's inference origin expose numeric
counters and gauges per node and model: requests, errors, recoveries,
pre-token retries, last latency, decode rate, health, effective slots,
and GPU temperature, power and free VRAM from node samples. The gateway
answers its admin-only `GET /prometheus` (loopback), which the
VictoriaMetrics hub scrapes when it runs on the manager. An origin writes
the same text to a file that the worker's `node_exporter` serves to the
hub, wherever that runs. llama.cpp
and ik_llama.cpp engines also run with `--metrics`; the worker samples
their private Prometheus endpoint every ten seconds into
`stats.llama` (`promptTokensTotal`, `cachedPromptTokensTotal`,
`predictedTokensTotal`, and `promptTokensPerSecond` and
`predictedTokensPerSecond` over the last ten seconds), with the same
no-labels, bounded-response rules as vLLM. See [ansible/observability/README.md](../ansible/observability/README.md).

## vLLM measurements

Run `homelab check --dashboard --json` on the manager. Look under
`inference.nodes[worker].models[model]` for the selected engine, health,
effective slots, recoveries and gateway request counts. A loaded vLLM
replica adds `stats.vllm`. The manager's administrator endpoint
`GET /metrics` has the same model path starting at `nodes`. For an edge
origin, `homelab capabilities --json` reports its local sample under
`workers[].availability.inference.models[model]`.

The worker reads the server's Prometheus endpoint over its private socket
every ten seconds. A separate thread handles the read, with a one-second
socket timeout and a 1 MiB response limit. It keeps numeric measurements
only. The dashboard drops native samples older than 45 seconds and future
timestamps. Missing values mean unavailable. A measured zero remains zero.

## What the numbers mean

All of these fields live under `stats.vllm`. Each load starts new counters.

| Field                                                             | Meaning                                                                                                   |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `sampledAt`                                                       | Worker time in Unix seconds at the end of the read                                                        |
| `requestsRunning`, `requestsWaiting`, `kvCacheUtilization`        | Current request counts and fraction of the KV cache in use                                                |
| `promptTokensTotal`, `generatedTokensTotal`                       | Prompt and generated token counters since load                                                            |
| `windowSeconds`, `promptTokens`, `generatedTokens`                | Elapsed monotonic seconds between reads and token counter increases during that window                    |
| `promptTokensPerSecond`, `generatedTokensPerSecond`               | Token increases divided by elapsed seconds, across all requests including idle time                       |
| `ttftMeanMs`                                                      | Mean engine time to first token since load, calculated as 1000 × `ttftSecondsSum` / `ttftSamples`         |
| `prefixCacheHitRate`                                              | Fraction of queried tokens served by the prefix cache, `prefixCacheHitsTotal` / `prefixCacheQueriesTotal` |
| `dflashAcceptanceRate`                                            | Fraction of draft tokens accepted, `dflashAcceptedTokensTotal` / `dflashDraftTokensTotal`                 |
| `dflashMeanAcceptanceLength`                                      | Tokens per draft including the bonus token, 1 + `dflashAcceptedTokensTotal` / `dflashDraftsTotal`         |
| `preemptionsTotal`, `requestsFailedTotal`, `requestsAbortedTotal` | Engine preemptions, reported failures and aborted requests since load                                     |

Rates need two consecutive reads with nondecreasing counters. Ratios need a
positive denominator. DFlash measurements require a DFlash assistant. The
failure count uses the native failure counter when present, otherwise the
count of requests ending in error. The model's separate `errors` count
covers gateway requests and resets when the gateway restarts. These counts
can overlap.

## Cost per million tokens

The CLI uses the worker's declared `billing.hourlyRate` and `billing.currency`
to estimate the cost of running the entire worker at the observed throughput.
The model's `cost` object records both inputs and the measured window.
Multiply the hourly rate by `windowSeconds / 3600`, then multiply by
1,000,000 and divide by the relevant token count.

- `perMillionTokens` counts prompt and generated tokens together.
- `perMillionGeneratedTokens` counts generated tokens alone.

At 3.60 EUR per hour, 800 prompt tokens and 200 generated tokens over ten
seconds cost an estimated 10 EUR per million combined tokens or 50 EUR per
million generated tokens. With no currency or no measurable throughput the
estimate is absent. Each estimate assigns the full worker rate to one model.
Adding estimates for models sharing a worker would count the same time twice.
