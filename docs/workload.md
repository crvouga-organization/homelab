# The agent workload profiler

`homelab workload` measures what the coding agents of a fleet did and works
out what serving them on local GPUs would take. It reads the histories the
agents already keep. It calls no model, sends nothing to any provider and
changes nothing it reads.

## Run it

Run it from your fleet project. It needs `bun` on each machine and nothing
else installed there.

```sh
homelab workload --discover              # what each machine has
homelab workload --ingest --window 30d   # take in what is new, then report
homelab workload --window 7d             # report again, from the store alone
homelab workload --doctor                # is the store complete and recent
homelab workload --capacity              # only what local inference would take
homelab workload --export json           # or csv, or benchmark
```

The first ingestion reads the whole history. Later ones continue where the
last one ended. An interrupted run keeps what it stored and the next resumes.

Everything lands in `~/.local/share/homelab/workload`, readable by you alone:

| Path                         | What                                                              |
| ---------------------------- | ----------------------------------------------------------------- |
| `workload.db`                | The facts taken in. A cache: delete it and ingest again           |
| `reports/WINDOW/report.md`   | The report, summary first                                         |
| `reports/WINDOW/report.json` | The same, for programs; `schemaVersion` is raised when it changes |
| `reports/WINDOW/coverage.md` | What each source had, what is missing and why                     |
| `reports/WINDOW/csv/`        | Every metric and table                                            |
| `reports/WINDOW/benchmark/`  | Load tests: `normal`, `sustained`, `burst`                        |

Deleting the store also loses facts whose histories the agents' clients have
since deleted.

A report names your machines and projects. Add `--anonymous` before you share
one. It then numbers them.

### Every day

```sh
homelab workload --schedule enable --apply --yes
```

This installs one daily job on this machine that ingests and rewrites the
30-day report. Nothing runs in between. The job uses its own copy of the
published version you run; enable it again to update that copy. A checkout
cannot be scheduled. `--schedule disable --apply --yes` removes the job.

## What it reads

A collector is sent to each machine over the SSH access `fleet.json` declares,
runs at the lowest CPU priority from standard input and leaves nothing behind.

| Source          | What it gives                                                            |
| --------------- | ------------------------------------------------------------------------ |
| Claude Code     | Requests, tokens, tools, compactions, subagents, errors                  |
| Codex           | The same                                                                 |
| Grok            | Tools, calls and context; tokens for a whole turn only                   |
| Antigravity     | Requests and tokens, from the cache T3 Code decodes them into            |
| T3 Code         | Threads, who started whom, queueing, changes, pull requests, list prices |
| sysstat         | CPU, memory and I/O pressure of a worker                                 |
| Beszel          | CPU, memory, disk and network of each machine                            |
| GitHub, by `gh` | When a pull request was opened and merged, its size and its checks       |

None of these histories is a published interface. A reader checks the shape of
what it reads. A layout it does not know is reported as such and left out,
never guessed.

Facts hold identifiers, counts, instants and closed categories. Prompts, code,
commands, paths and error messages never leave the machine they are on. A
file is known only by a digest of its path.

## How the numbers are made

A report depends only on the store, the assumptions and the end of its window,
so the same three give the same bytes. The window ends when the newest
completed ingestion began, or at `--until`.

- **Observed, derived, estimated, unavailable.** Every metric says which it is,
  with its unit, window and sources. What no source recorded is unavailable,
  never zero.
- **Agents.** One agent is one T3 thread, or one session outside T3. It is
  active while a request or a tool runs, and across gaps of up to 2 minutes.
  Waiting for another agent or for a timer is not work.
- **Requests.** When a client does not record when a request was sent, it
  starts at the last input before it. A request that seems to take over 10
  minutes this way has no known start and is left out of concurrency.
- **Percentiles of concurrency are over time**, not over requests: p95 is the
  level exceeded 5% of the window, nights included. "While any" counts only
  the time with at least one.
- **Tasks.** A task is a thread the user started with every agent below it.
- **Cost** is what the tokens would cost at list price. Subscriptions are not
  billed that way, so it is not what you paid.

## Capacity

One model runs on one GPU, with its weights and all of its KV cache in that
GPU's memory. Nothing is offloaded to the CPU and no model spans GPUs. More
demand means more independent replicas.

- **Memory.** Usable memory, less the weights and the engine's overhead, is
  cache. Cache per token follows from the model's published layers and heads.
- **Replicas by memory** assume requests pack perfectly, so they are a lower
  bound. They say nothing about speed.
- **Replicas by speed** need a measured benchmark. Without one they are
  unavailable.
- **Queueing** replays the busiest day against a fixed number of slots, with
  the durations the current providers gave.

### Assumptions

`--assumptions FILE` replaces any of these. Hardware and models are added to
the known ones, or complete the one of the same name.
[The defaults](../src/workload/assumptions.json) hold published figures only:
no price and no speed.

| Field                                                              | What                                                                    |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| `growth`                                                           | Multiples of today's demand                                             |
| `headroom`                                                         | Added on top of a demand: `0.25` is 25%                                 |
| `kvBytesPerValue`                                                  | `2` for FP16 keys and values                                            |
| `overheadGiB`                                                      | Memory the engine takes besides weights and cache                       |
| `contextQuantile`, `concurrencyQuantile`                           | `0.9`, `0.95` or `0.99`                                                 |
| `waitTargetSeconds`, `waitQuantile`                                | The wait that share of requests may have                                |
| `monthlySubscriptionUsd`, `electricityUsdPerKwh`, `powerDutyCycle` | For the comparison of costs                                             |
| `servedShares`                                                     | Shares of the work served locally, to compare                           |
| `rateAliases`, `rateSuffixes`                                      | How a client's model names map to the price list                        |
| `hardware[]`                                                       | `name`, `memoryGiB`, `usableShare`, `watts`, `priceUsd`                 |
| `models[]`                                                         | `name`, `attention[]`, `kvHeads`, `headDim`, `maxContext`, `variants[]` |
| `benchmarks[]`                                                     | Measured results, as below                                              |

```json
{
  "electricityUsdPerKwh": 0.2,
  "hardware": [{ "name": "RTX 5090", "priceUsd": 2500 }]
}
```

### Measure a candidate

A benchmark has the timing, sizes, shared prefixes and dependencies of the
recorded requests: the median hour (`normal`), the busiest hour
(`sustained`) or the ten minutes around the highest peak (`burst`).
Its prompts are made up as it runs.

```sh
homelab workload --export benchmark --window 30d
homelab workload --benchmark http://127.0.0.1:8000/v1 --model MODEL \
  --profile ~/.local/share/homelab/workload/reports/30d/benchmark/sustained.json \
  --concurrency 8 --rate 60 --context 131072 \
  --hardware "RTX 5090" --precision "4-bit"
```

`--concurrency` and `--rate` (requests begun in a minute) are required.
An address outside this network is refused unless you pass
`--allow-external`: a provider would bill you for it. An endpoint's key is read
from `HOMELAB_BENCHMARK_KEY`. Put the result into `benchmarks` of your
assumptions file and report again.

## Limits

- History that a client deleted before the first ingestion is gone. T3 Code's
  own daily counts show how much: see "retention" in the coverage report.
- Agents use hosted models. A slower local model would stretch every request
  and raise concurrency, and a weaker one may need more of them.
- Whether a local model can do the work is not measured here.

The coverage report lists what no source records, why, and what would measure
it. The changes that would help most:

- The time to the first token of every request, recorded by the clients or a
  gateway in front of them.
- When Codex sent a request, and when an Antigravity request began and its
  tools ended.
- The tokens of each Grok request instead of each turn.
- GPU telemetry, which Beszel reads once a machine has a GPU.
