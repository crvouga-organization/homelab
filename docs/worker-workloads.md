# Worker workloads

Every worker keeps the same management contract. Three facts determine
where work can run.

| Fact         | Source                                          | Decision                                               |
| ------------ | ----------------------------------------------- | ------------------------------------------------------ |
| Capabilities | Ubuntu worker probe                             | Which devices, memory and engines can this worker use? |
| Policy       | The manager's fleet definition                  | Which workloads may run here, and within what limits?  |
| Availability | A fresh worker sample and the inference gateway | Can the worker take another request now?               |

## Upgrade an existing fleet

1. Start with the source project’s `fleet.json`. If the bucket holds the
   only copy, run `homelab state --export > fleet.json` with the previous
   release first. Remove `softwarePolicy` and all `features.session` fields.
   Workers are headless and version verification always runs. Replace an
   `editing` preset with `containers: false` unless the same block already
   sets `containers`, then remove `preset`. For CI, choose a dedicated group
   and replace `github.runners.repositories` with the [exact workflow
   refs](github.md#restrict-access-to-trusted-workflows) allowed to use
   the group. The manager derives repository access from these refs.
2. Use the `HOMELAB_*` environment variables for configuration, state,
   bucket access and secrets. Replace the `DEVFLEET_*` prefix in scripts.
   Project actions take `converge` and `check --workers`. Monitoring cleanup
   runs during convergence.
3. For Vault, issue each worker its own [token](ubuntu-sync.md) and revoke
   any worker tokens stored in a shared document. Set the monitoring
   identity in `services.monitoring.managerAccount` and store only its
   plain password in `monitoring-account-password`.
4. From the updated project on the manager, run `homelab check-config`,
   `homelab converge --dry-run` and then a full `homelab converge` to replace
   managed copies. Upgrade origins before publishing the Cloudflare gateway
   so every serving replica reports timestamped health.

## Inspect a worker

Run `homelab capabilities` from the manager. Use `--node worker-one` to
limit the inventory or `--json` for automation. The command skips parked
workers. It marks a missing or malformed reply unavailable and rejects a
hardware sample more than 30 seconds away from the manager's clock.
On an Ubuntu worker, `homelab capabilities --local` checks the hardware
before enrollment, without reading a fleet definition or claiming any
permissions.

The probe lists the PCI device and its driver even when an external dock
has no working compute backend. A CUDA or Vulkan device requires evidence
from the driver or inference runtime. A GPU name alone never qualifies it.
The report separates total RAM and VRAM from current headroom, load,
utilization and temperature. Missing measurements stay unknown.

## Set permissions once

Set `workloads` on a worker in `fleet.json` or on its worker record.
Use an array of distinct names. For example, these fields on a shared
workstation permit development and model serving.

```json
{
  "workloads": ["development", "inference"],
  "draining": false
}
```

| Permission       | Effect                                                                                                                                |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `development`    | Enables Git and GitHub sign-in, the account password, development tools, the web browser and `homelab check --placement` eligibility. |
| `ci`             | Allows the configured GitHub Actions runners. The runner group requires exact workflow refs.                                          |
| `inference`      | Allows membership in the inference pool. A node budget and model declaration still control what can run.                              |
| `infrastructure` | Allows the worker to be the anchor. The anchor also needs networking and containers.                                                  |

Omitting the list preserves all four permissions on ordinary workers.
An empty list keeps the management baseline. Rented workers marked
`ephemeral-gpu` default to inference only and cannot gain other workload
permissions. New leases write that permission explicitly. The rental marker
also controls secret isolation. Billing information supplies a price and
never grants access.

A worker dedicated to inference skips inherited Docker, development profiles
and CI. Workers without development permission skip developer Git credentials
and shared password setup. Convergence removes the managed GitHub sign-in
timer. Revoke any previously issued GitHub token when repurposing a worker.
An explicit per-worker container feature still applies. Every worker
retains the common management tools and the configured secrets reader.
Preview changes with `homelab converge --dry-run`. The plan lists removals
of managed browser builds, runners and container features. Unmarked browser
installations and shared caches are left alone.

On minimal Ubuntu images missing zram, convergence installs the extra
modules built for the running kernel. The exact version comes from its
installed `linux-modules` package. Existing disk swap stays available.

CI jobs on a worker share one systemd slice. CPU and I/O weights of 10
yield to interactive work under contention. The slice starts reclaiming
memory at 35%, caps it at 45% and disables swap. Inference processes use
their existing per-model CPU and memory limits and the node's memory
reserve. These limits govern resource use. They do not reserve CPU cores
exclusively for a model.

## Request replicas

Keep the [artifact catalog](inference.md#declare-a-workload) and define
an authorized pool in `services.inference.nodes`. Each worker has a backend,
a reserve for other work and a memory budget. Use `models: []` on a pool
member with no pinned models. For the Cloudflare gateway every pool member
needs its own origin and tunnel credentials, even while waiting for work.

For example, with a pinned CUDA checkpoint named `demo` in the catalog,
add these fields inside `services.inference`.

```json
{
  "nodes": {
    "worker-one": {
      "backend": "cuda",
      "reserveMiB": 4096,
      "budgetMiB": 28000,
      "keepOneLoaded": true,
      "models": []
    },
    "worker-two": {
      "backend": "cuda",
      "reserveMiB": 4096,
      "budgetMiB": 28000,
      "models": []
    }
  },
  "placements": [
    {
      "model": "demo",
      "backend": "cuda",
      "engine": "vllm",
      "minVramMiB": 30000,
      "replicas": 1,
      "memoryMiB": 28000,
      "context": 8192,
      "threads": 4,
      "slots": 1,
      "tools": true,
      "idleSeconds": 0
    }
  ]
}
```

1. Run `homelab capabilities`. For this example the worker needs a working
   CUDA device with at least 30,000 MiB of VRAM and an installed vLLM.
   An NVFP4 checkpoint or KV cache also requires NVFP4 support.
2. Run `homelab converge --dry-run` to see selected devices and exclusions.
   The manager processes the list in order, checks memory and download
   budgets, prefers owned workers, then compares rental rates in a common
   currency. Stable worker IDs break ties. Each replica uses a different
   worker. Placement uses total capacity so a warm model can retain its
   memory. The gateway checks free resources on each request.
3. Run a full `homelab converge`. The manager measures again and records the
   chosen worker-to-device map in `assigned` in the approved definition.
   Leave that field out of the project. Workers apply the same decision on
   pull. A scoped repair can reuse an unchanged approved placement. If any
   replica cannot fit, the manager refuses the new plan before approval.

Automatic placement supports CPU, CUDA and Vulkan workers. To pin a model,
put it directly in the chosen node's `models` with its device and state.
Each alias has one placement rule or explicit pins. Both resolve to the
same model configuration, engine checks and budgets. Adding a worker to the
pool never orders, extends or terminates a rental.

## Drain, move and recover

Set `draining: true` and converge with the existing pool and model settings.
The manager preserves approved placements during the drain. After the
configuration reaches a running gateway it rereads admission settings every
ten seconds. Changes limited to draining or price leave active generations
running. Development placement also skips draining workers. CI registration
is governed separately by the `ci` permission.

Wait for active generations to reach zero in
`homelab check --dashboard --json` before removing a node from the pool,
changing runtime code or moving models. Those changes can restart the
gateway. Clear `draining` and converge to return the worker to service.
A single draining replica leaves no destination for new requests.

| Inference health | Gateway action                                        |
| ---------------- | ----------------------------------------------------- |
| Healthy          | Accept requests within the configured budget.         |
| Busy             | Wait or use another replica.                          |
| Degraded         | Halve concurrency, retaining at least one slot.       |
| Draining         | Finish existing work and refuse new requests.         |
| Recovering       | Wait for an idle restart and a successful chat probe. |
| Unavailable      | Withhold the replica until it is ready.               |

While a model starts, the worker continues sampling hardware and marks
its cached serving models busy. A full queue, KV cache pressure or a
reservation on the same GPU can also make a model busy. The public model
list keeps these entries visible while the gateway waits for room.
If all compatible replicas stay busy after the short retry window, the
Cloudflare gateway can queue a streaming request at one busy origin. That
origin holds at most eight waiting requests and sends a keepalive every
ten seconds. It rechecks capacity before generation and releases the slot
on disconnect, drain, loss of health or the 30-minute startup deadline.
Non-streaming clients still receive a retry interval.

The gateway excludes stale samples, GPUs at or above 85°C, missing
devices and exhausted memory. It checks queue and KV cache pressure when
vLLM reports them. A failed generation can trigger recovery after cooldown.
The probe sends synthetic chat messages and, when tools are enabled, checks
a local tool call and follow-up response. The round trip has a 30-second
deadline. Each reply can use up to 512 tokens or one quarter of the context,
whichever is smaller. Truncated answers fail the probe. Repeated probe
failures back off to five minutes. Recovery continues independently of
any one client's retry limit. A partially delivered answer is never replayed.

On a dedicated worker, background probes leave the warm model in place.
After cooldown, the edge can request a switch to a failed model as a last
resort. The origin waits for the current model to become idle, then runs the
same synthetic probe before admitting the waiting stream. A failed probe
keeps the client prompt out of the engine. Non-streaming callers can retry
after the probe finishes.

If a model download fails or an engine variant is missing, the worker
tries again after one minute, then five minutes, then every 30 minutes until
the artifacts are ready. Adding a model wakes the worker immediately.
Ready models remain available during those retries.

See [engine measurements and cost estimates](inference-metrics.md) for
native throughput, cache pressure, recovery counts and cost per million
tokens. The estimate uses the declared hourly rate and the measured token
window. The rental ledger remains the source for actual spend.
