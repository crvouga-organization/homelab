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
homelab workload --publish report.md     # one anonymized file of both reports
homelab workload --refresh               # all of it, as one settings file says
homelab workload --capacity              # only what local inference would take
homelab workload --hybrid --window 30d   # one GPU, with the cloud behind it
homelab workload --export json           # or csv, benchmark or evaluation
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
| `reports/WINDOW/benchmark/`  | Load tests, [listed below](#measure-hardware)                     |
| `reports/WINDOW/hybrid.md`   | What `--hybrid` found; `hybrid.json` is for programs              |
| `refresh.json`               | What `--refresh` does; you write it                               |
| `runs/`                      | Results of `--benchmark` and `--evaluate`, for `--assumptions`    |
| `evaluation/`                | Engineering tasks and copies of their repositories                |

Deleting the store also loses facts whose histories the agents' clients have
since deleted.

A report names your machines and projects. Add `--anonymous` before you share
one. It then numbers them.
[The last one committed here](reports/workload-30d.md) is anonymized, as
`--publish` writes it.

### Keep it current

`homelab workload --refresh` does, in this order, what the settings file
`~/.local/share/homelab/workload/refresh.json` (or the one given after the
flag) asks for:

1. Ingests.
2. With `gpu`, when its endpoint answers and nothing was measured for this
   hardware, model and precision yet: sweeps it at the context lengths of your
   recorded requests.
3. With `evaluation`, when there is no task set yet: draws merged pull
   requests that Codex worked on, keeps those the gold check accepts and
   freezes them. This calls no model.
4. With both, when the endpoint answers and this model was not evaluated on
   this set yet: lets it do the tasks.
5. Publishes one anonymized file.

A step that was done is not done again, and one that fails or waits for the
GPU does not stop the others. So start the engine and run it again.

```json
{
  "window": "30d",
  "assumptions": ["prices.json"],
  "publish": "/path/to/report.md",
  "gpu": {
    "endpoint": "http://127.0.0.1:8000/v1",
    "engine": "local",
    "hardware": "RTX 5090",
    "model": "Muse-Glimmer-1.5-30B",
    "precision": "NVFP4",
    "kv": "NVFP4",
    "concurrency": 8,
    "context": 1048576,
    "minutes": 60
  },
  "evaluation": { "tasks": 30, "atOnce": 2 }
}
```

`hardware` and `model` must be names the assumptions have. Paths are relative
to the settings file. To measure or evaluate again, remove the file of that
kind from `runs/`. To draw new tasks, remove `evaluation/codex-tasks.json`.
`--publish FILE` with `--refresh` writes there instead.

Every report takes in the sweeps and evaluations in `runs/` by itself, so
`--assumptions` is only for what you state.

### Every day

```sh
homelab workload --schedule enable --apply --yes
```

This installs one daily job on this machine that ingests and rewrites the
30-day report, or runs `--refresh` when there is a settings file. Nothing runs in between. The job uses its own copy of the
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
| sysstat         | CPU, memory and I/O pressure of a worker; macOS keeps no such pressure   |
| Beszel          | CPU, memory, disk, network and GPU of each machine                       |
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

- **Measured, derived, published, estimated, unavailable.** Every metric says
  which it is, with its unit, window and sources. Published means that someone
  else measured it on their machine. What no source recorded is unavailable,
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
- **Tokens.** Reasoning is part of the output and is never added to it. A
  request recorded under two sessions counts once. A total of a whole turn
  counts in volumes, never as a context or a speed. The coverage section
  shows how many records broke each of these rules.
- **Tasks.** A task is a thread the user started with every agent below it.
- **Rate limits** are listed for each provider: refusals in a client's own
  history, turns T3 Code saw refused, and the usage windows Codex reported
  full. Hours over a limit run to the reset that was named.
- **Cost** is what the tokens would cost at list price. Subscriptions are not
  billed that way, so it is not what you paid.

## Capacity

One model runs on one GPU, with its weights and all of its KV cache in that
GPU's memory. Nothing is offloaded to the CPU and no model spans GPUs. More
demand means more independent replicas.

- **Memory.** Usable memory, less the weights, the drafter and the engine's
  overhead, is cache.
- **Cache per token** follows from the model's configuration at a named
  commit: 2 × KV heads × head size × bytes for each value, over the layers
  that keep every token, plus the index of sparse attention and the layers of
  a draft model. Sliding windows and recurrent states are a fixed part of each
  request. Where an engine's own log is published, the larger of the two is
  used, because engines pad.
- **Replicas by memory** assume requests pack perfectly, so they are a lower
  bound. They say nothing about speed.
- **Replicas by measured throughput** divide the demand by a benchmark you ran.
- **Queueing** replays the busiest day against a fixed number of slots, with
  the durations the current providers gave.

### The replay

“Fewest replicas that carry the recorded work” simulates every request of the
busiest day, the last 7 days and the window on 1 to `maxReplicas` replicas.

- A session's next request begins when its last one and the tools after it are
  done, so a slow replica delays the agent, as it would.
- A request finds the prefix its session, its parent or another session of the
  same project left behind, if that replica still holds it. The least recently
  used prefixes are evicted, and computed again when they are needed.
- It is sent to the replica that would answer first with its cache counted. It
  starts once its whole prompt and reply fit. One table compares this with
  sending each session to one replica, and with taking turns.
- Enough replicas means: 95% of requests queue at most
  `waitTargetSeconds` and have their first token within
  `firstTokenTargetSeconds`, and the agents take at most `slowdownTarget`
  times as long as recorded.

- An engine runs no more requests at once than its author showed it to run,
  and writes slower the more context its running requests have together
  (`serving` below).

Speeds you measured are used first. Without them it takes published ones and
says so; they were mostly measured on short prompts, so the result is a lower
bound. Results that split the model over GPUs or offloaded part of it are
listed and never used. Without a speed for one stream, for several and for a
cold prompt, a candidate is unavailable.

A 30-day report with hundreds of thousands of requests takes a minute or two,
most of it this.

### One GPU, with the cloud behind it

`homelab workload --hybrid --window 30d` asks another question: what one GPU of
each kind in `hybrid.hardware` is worth when the cloud takes the rest. It
replays the window, its last 7 days and its busiest day on one GPU and on two,
at each share of the known speed in `hybrid.speeds`. Thirty days take about a
minute and a half.

- **Sessions stay whole.** A session begins on the GPU and stays there, so its
  cache does. Requests go to the cloud when the prompt does not fit, when no
  place is free in the time a request may wait, or when reading the prompt
  would take too long. The session then stays in the cloud until its context
  is rewritten or it has rested for 5 minutes. The cloud reads the whole
  context anew when a session moves to it, and that is counted.
- **The gate** is how many requests are let in at once, how long one may wait
  and how long its prompt may take to read. The report compares them and uses
  the one that takes the most work while agents need at most
  `hybrid.slowdownTarget` times as long as recorded.
- **Subscriptions end as whole accounts.** An account counts as unneeded only
  when the dearest 7 days on end, with `headroom`, fit the others. Accounts
  you could give up without a GPU are not credited to it. “Each on its own”
  leaves every provider's overflow with that provider. “One pool” lets any
  provider take it.
- **Quality is apart.** The tables assume that the model can do the work. One
  table shows what is left if only some tasks, only sub-agents or only one
  provider's sessions may go local.
- **The audit** at the end shows the speeds at long contexts, how much of the
  record could be replayed, what each assumption about the engine changes and
  whether the token counts add up.

Providers do not publish what an account holds. When a subscription names no
`weeklyListUsd`, the report derives it from the client's own readings: Codex
writes the share used, the window and the reset into its rollouts, and Claude
Code caches the utilization of its 5-hour and weekly windows. The collector
keeps the share, the window, the reset and a digest of the account, and
nothing else. The list price of that provider's tokens in the window, divided
by the share used, is what one account holds. Without a reading and without
`weeklyListUsd`, nothing is said about that provider's accounts.

### Assumptions

`--assumptions FILE` replaces any of these and can be repeated. Hardware and
models are added to the known ones, or complete the one of the same name.
Benchmarks and evaluations of all files add up.
[The defaults](../src/workload/assumptions.json) hold published figures only,
each with its source, and no price.

| Field                                       | What                                                                                                                                                                                     |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `growth`                                    | Multiples of today's demand                                                                                                                                                              |
| `headroom`                                  | Added on top of a demand: `0.25` is 25%                                                                                                                                                  |
| `kvBytesPerValue`                           | `2` for FP16 keys and values                                                                                                                                                             |
| `overheadGiB`                               | Memory the engine takes besides weights and cache                                                                                                                                        |
| `contextQuantile`, `concurrencyQuantile`    | `0.9`, `0.95` or `0.99`                                                                                                                                                                  |
| `waitTargetSeconds`, `waitQuantile`         | The wait that share of requests may have                                                                                                                                                 |
| `firstTokenTargetSeconds`, `slowdownTarget` | The other targets of the replay                                                                                                                                                          |
| `maxSequences`, `maxReplicas`               | Requests one engine runs at once; the most replicas looked at                                                                                                                            |
| `subscriptions[]`                           | What you pay: `name`, `monthlyUsd`, `count`; for `--hybrid` also `source` (`claude`, `codex`, `antigravity`, `grok`) and `weeklyListUsd`, what one account holds in a week at list price |
| `monthlySubscriptionUsd`                    | The same as one sum, when `subscriptions` is empty                                                                                                                                       |
| `electricityUsdPerKwh`, `powerDutyCycle`    | For the comparison of costs                                                                                                                                                              |
| `servedShares`                              | Shares of the work served locally, to compare                                                                                                                                            |
| `rateAliases`, `rateSuffixes`               | How a client's model names map to the price list                                                                                                                                         |
| `hardware[]`                                | `name`, `memoryGiB`, `usableShare`, `watts`, `priceUsd`                                                                                                                                  |
| `models[]`                                  | `name`, `revision`, `checked`, `attention[]`, `kvHeads`, `headDim`, `maxContext`, `indexValues`, `stateBytes`, `drafter`, `caches[]`, `variants[]`                                       |
| `benchmarks[]`, `evaluations[]`             | Measured results, as the files in `runs/` have them                                                                                                                                      |
| `published[]`                               | Speeds others measured, each with its `source`                                                                                                                                           |
| `serving[]`                                 | What an engine was shown to do on a GPU: `maxSequences`, `resumable` sessions, `contextNanoseconds` a step takes longer for each token of context, `tokensPerStep`                       |
| `hybrid`                                    | `hardware[]`, `model`, `precision`, `speeds[]`, `plannedSpeed` (the one to plan with), `slowdownTarget`, `trusted[]` shares of the tasks                                                 |

```json
{
  "subscriptions": [{ "name": "Example plan", "monthlyUsd": 100, "count": 2 }],
  "electricityUsdPerKwh": 0.2,
  "hardware": [{ "name": "RTX 5090", "priceUsd": 2500 }]
}
```

With these three the report says after how many months the replicas pay for
themselves, and the highest price at which they would within 24. The numbers
above are examples. Nothing is assumed when you leave them out.

## Measure hardware

The commands are the same for a rented and for a bought machine. homelab
rents nothing and starts no engine: you do, and you stop the bill.

For unified model, engine, configuration, thermal/cooling soak, and A/B
comparison experiments against any local OpenAI-compatible endpoint (including
durable sanitized `data/` bundles and `assumptions.json` exports compatible
with `--assumptions`), see [`homelab eval`](eval.md).

### 1. Start one engine on one GPU

Rent or use a machine with exactly the card you mean to buy. A Max-Q card is
not a Workstation card: it draws 300 W, not 600 W. Bind the engine to
`127.0.0.1`. Serve the model by the name the assumptions have, or the report
cannot match the result.

**RTX 5090, RTX PRO 6000 Blackwell Max-Q or Workstation, Muse Glimmer 1.5:**

```sh
CUDA_VISIBLE_DEVICES=0 vllm serve meta-models/Muse-Glimmer-1.5-30B-NVFP4 \
  --host 127.0.0.1 --port 8000 --served-model-name Muse-Glimmer-1.5-30B \
  --tensor-parallel-size 1 --enable-prefix-caching \
  --kv-cache-dtype nvfp4_swa_fp8 \
  --speculative-config '{"method":"dflash","model":"meta-models/Muse-Glimmer-1.5-30B-NVFP4-assistant","num_speculative_tokens":15}'
```

**RTX PRO 6000 Blackwell Max-Q or Workstation, Qwen 4** (image
`vllm/vllm-openai:qwen4`):

```sh
CUDA_VISIBLE_DEVICES=0 vllm serve Qwen/Qwen4-35B-A3B-FP8 \
  --host 127.0.0.1 --port 8000 --served-model-name Qwen4-35B-A3B \
  --trust-remote-code --tensor-parallel-size 1 --enable-prefix-caching \
  --max-model-len auto --kv-cache-dtype nvfp4 \
  --attention-config.indexer_kv_dtype fp8 \
  --engram-config '{"cpu_offload":false}' \
  --speculative-config '{"method":"mtp","num_speculative_tokens":3,"index_share_for_mtp_iteration":true}'
```

`cpu_offload` must be `false`: engines otherwise keep Qwen 4's n-gram table in
host memory. With the table on the GPU, the published FP8 and NVFP4 weights do
not fit an RTX 5090, so there is nothing to measure there under these rules.

**DGX Spark:** the same commands with `--gpu-memory-utilization 0.75`, and for
Qwen 4 a nightly vLLM and one speculative token. Its GPU and CPU share one
memory; the rule there is that the engine offloads nothing by its own settings
and nothing is swapped.

These flags follow the model pages and engine recipes of December 2026. An
engine that refuses one has changed: read its own recipe, and keep one GPU and
no offloading.

### 2. Reach it

On your own network or tailnet use its address. For a rented machine open a
tunnel and leave it open. The traffic then stays inside SSH, and the endpoint
counts as local:

```sh
ssh -N -L 8000:127.0.0.1:8000 RENTED_HOST
```

`RENTED_HOST` is a name from your SSH configuration that connects without
asking. An address outside your network is refused unless you pass
`--allow-external`, because a provider would bill you for it. An endpoint's key
is read from `HOMELAB_BENCHMARK_KEY`.

### 3. Sweep the speeds

```sh
homelab workload --benchmark http://127.0.0.1:8000/v1 --sweep \
  --model Muse-Glimmer-1.5-30B --engine RENTED_HOST \
  --hardware "RTX 5090" --precision NVFP4 --kv NVFP4 \
  --concurrency 64 --context 1048576 --minutes 120
```

This measures contexts of 32K, 64K, 128K, 256K, 512K and 1M tokens, or with
`--recorded` the lengths half, 90%, 95% and 99% of your recorded requests stay
within, each at 1,
2, 4, 8, 16, 32 and 64 requests at once: first with prompts no cache has, then
with the same ones a little longer, as an agent's next request is. What the
cache cannot hold is skipped and named. The whole grid can take two hours.
Cells run from the smallest, so `--minutes 30` still gives the replay what it
needs. `--context` is the longest prompt the endpoint takes.

`--engine` looks at the machine first, with `local` for this one. It reads the
engine's command line, `nvidia-smi` and the engine's own counters, and sends
nothing if the model is split over GPUs or offloaded. It also records GPU
memory. Without it the result says that the rules are unverified.

For Qwen 4 as started above pass `--model Qwen4-35B-A3B --precision FP8 --kv
NVFP4`. `--hardware` takes `RTX 5090`, `RTX PRO 6000 Blackwell Max-Q`,
`RTX PRO 6000 Blackwell Workstation` or `DGX Spark`.

### 4. Replay your own work

```sh
homelab workload --export benchmark --window 30d
homelab workload --benchmark http://127.0.0.1:8000/v1 \
  --profile ~/.local/share/homelab/workload/reports/30d/benchmark/busiest-day.json \
  --model Muse-Glimmer-1.5-30B --engine RENTED_HOST \
  --hardware "RTX 5090" --precision NVFP4 --kv NVFP4 \
  --concurrency 64 --rate 600 --context 1048576 --replicas 7 --minutes 60
```

| Profile       | What it replays                                                          |
| ------------- | ------------------------------------------------------------------------ |
| `normal`      | The median hour                                                          |
| `sustained`   | The busiest hour                                                         |
| `burst`       | The ten minutes around the most requests at once                         |
| `busiest-day` | The whole busiest day                                                    |
| `window`      | Twelve stretches of ten minutes that together stand for the whole window |

Export with `--window 7d` for the 7-day `window` profile. A profile has the
timing, sizes, sessions and shared prefixes of the recorded requests, and no
text. The prompts are made up as it runs: requests that shared a prefix share
made-up words of the same length, so the engine's cache works as it would.

`--replicas 7` sends one engine what one of 7 replicas would get, whole
sessions at a time. So one rented GPU tests a fleet of them. Take the number
from the report, and try one fewer. `--concurrency` and `--rate` (requests
begun in a minute) are required. Set them above what the profile needs, or
they hold requests back.

The result has the output and uncached prompt throughput, time to the first
token, time between tokens, queueing here and in the engine, the cache's hit
rate, its fill and GPU memory. What the engine does not tell is unknown.

### 5. Report again

```sh
homelab workload --window 30d --assumptions prices.json \
  --assumptions ~/.local/share/homelab/workload/runs/RESULT-sweep.json
```

The replay now uses your speeds and marks them “measured here”. Stop the
rented machine.

## Measure the model

A fast model that cannot do the work saves nothing. These tasks are pull
requests your agents merged that came with tests. The model gets the code as it
was before and the description. The tests of the pull request decide.

```sh
homelab workload --export evaluation --requests 30   # --source codex: one agent's
homelab workload --evaluate gold --concurrency 3
homelab workload --evaluate http://127.0.0.1:8000/v1 --concurrency 4 \
  --model Muse-Glimmer-1.5-30B --precision NVFP4 --kv NVFP4
```

1. The export writes `evaluation/tasks.json`. Read it. Remove what must not
   reach the machine you rent, and correct the `setup` and `test` commands,
   which are guessed from each repository's files.
2. `gold` calls no model. It keeps the tasks whose tests fail before the
   original change and pass after it.
3. Then the model works, with at most `--requests` requests (100) and
   `--minutes` minutes (30) for each task.

The file holds descriptions of private work and the model is shown private
code. It goes to no endpoint outside your network, and no flag allows it; a
tunnel to a rented machine counts as your network, so whether to trust that
machine is your decision. Commands the model writes run on this Linux machine
inside bubblewrap, without network and without your home directory. Give
the result file to `--assumptions`. The report shows the share resolved with
its 95% interval, which is wide below 30 tasks. Only results of the same set
compare.

## When tasks wait for the disk

“Times tasks waited for the disk” lists each machine with over 30% I/O
pressure and what else was high then.

- **Short memory.** The kernel drops files from memory that are read again at
  once. Look at `memory.events` of the agents' slice: a rising `high` count,
  with `workingset_refault_file` in `memory.stat`, confirms it. Run fewer
  agents and heavy jobs there, or add RAM. A faster disk only hides it.
- **Reads, with memory to spare.** Find the reader with `pidstat -d 5`: a large
  database, or repeated scans of a source tree.
- **Writes.** Find the writer the same way.

The table names the number of agents at which the pressure begins. Nothing is
changed for you.

## Limits

- History that a client deleted before the first ingestion is gone. T3 Code's
  own daily counts show how much: see "retention" in the coverage report.
- Agents use hosted models. A slower local model would stretch every request
  and raise concurrency, and a weaker one may need more of them.
- The replay is a simulation. It knows an engine's speed and memory, not its
  scheduler's details. Step 4 above is the test of it.

The coverage report lists what no source records, why, and what would measure
it. The changes that would help most:

- The time to the first token of every request, recorded by the clients or a
  gateway in front of them. Codex records it for each turn only.
- When Codex sent a request, and when an Antigravity request began and its
  tools ended.
- The tokens of each Grok request instead of each turn.
- GPU telemetry, which Beszel reads once the machine with the GPU runs its
  agent.
