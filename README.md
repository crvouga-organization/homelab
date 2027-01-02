# homelab

One **manager** keeps Ubuntu **workers** in sync. Every worker reports
its capabilities and current availability. The manager sets
[workload permissions](docs/worker-workloads.md) in `fleet.json`.
`homelab converge` applies the common management baseline and the tools
and services each worker needs.

Status: extracted from a working three-machine fleet and in daily use there.
It has not yet been set up from nothing by a second person; expect rough edges
and read [what is assumed](#what-it-assumes) first.

## How you use it

You do not clone this repository. homelab is a command you install, and your
fleet is a small project of your own:

```
my-fleet/               your repository
  fleet.json            your machines, your services, the bucket that holds the state
  package.json          pins the `homelab` version every machine runs
```

You run `homelab` from inside that project and pass it the credentials of a
storage bucket you own. Nothing else has to be kept:

| What                                                                                    | Where it lives                                                     |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| The fleet configuration                                                                 | `fleet.json`, in your repository                                   |
| The version of homelab                                                                  | The `@crvouga/homelab` dependency in your `package.json`           |
| The fleet state: the enrolled workers, the approved revision, the configuration applied | Your bucket (any S3-compatible service)                            |
| Secrets                                                                                 | The provider `fleet.json` names (`vault`, `sops`, `file` or `env`) |
| The source, checkouts, tools and reports homelab puts on a machine                      | A cache: delete it and `converge` rebuilds it                      |

The monitoring hub still keeps data of its own;
[known limits](#known-limits) says what is lost with the machine it runs on.

## What it assumes

homelab is opinionated. These are part of it, not options:

- The **manager** is a macOS machine. You run `converge` on it.
- One always-on worker is the **anchor**, named by `anchor` in `fleet.json`.
  It hosts what must run exactly once and all the time (the monitoring hub,
  publishing new releases, watching the fleet and notifying),
  so nothing depends on the manager being awake. A fleet without an anchor
  runs those services on the manager, in Docker Desktop.
  [The anchor](docs/topology.md#the-anchor) says how it converges and moves.
- **Workers** are Ubuntu 26.04 or 24.04 machines reached over SSH. They are stateless:
  everything on them is rebuilt from Git and your secrets.
  [What a worker must offer](docs/worker-requirements.md) is one page: image,
  architecture, size, access, first-boot data and network. The
  [support matrix](docs/support-matrix.md) lists every platform and what
  happens to it.
- The fleet state is kept in an **S3-compatible bucket** you own.
- Machines reach each other over **Tailscale**.
- Coding agents are not homelab's. **T3 Code** installs, updates and signs in
  each one on the machine it runs on; homelab follows T3 Code nightlies automatically.
- Machine policy is **Ansible** (`ansible/`), tool versions are **mise** pins
  (`mise.toml`, `mise.lock`), monitoring is **Beszel**.

What homelab puts on a machine is written in tracked files and pinned to a
version or digest. [What is declared, and where](docs/declared.md) lists it,
and what is not pinned yet.

What it does not assume is anything about you: no account, hostname, domain,
tailnet or repository is written in this code. They live in your `fleet.json`.

## Quickstart

Setting it up with a coding agent? Point it at
[`llms.txt`](llms.txt) or straight at
[Set up a fleet from your own project](docs/consumer-setup.md): the whole
procedure in one pass, including what the agent must ask you for and the
first sync only you can run. Both ship in the package, under
`node_modules/@crvouga/homelab/`.

On the manager you need macOS with Git, Node 22 or newer, and Tailscale
signed in. A fleet without an anchor also needs Docker Desktop: the
monitoring hub runs in it. With an anchor, the hub runs on the anchor and
`converge` retires Docker Desktop from the manager. You also need an empty private bucket on any
S3-compatible service (AWS S3, Cloudflare R2, Backblaze B2, MinIO) and an
access key that can read and write it.

```sh
mkdir my-fleet && cd my-fleet && git init
npm init -y
npm install --save-dev --save-exact @crvouga/homelab

npx @crvouga/homelab state --example > fleet.json
$EDITOR fleet.json                   # your machines, and your bucket under "state"

export HOMELAB_BUCKET_ACCESS_KEY_ID=…
export HOMELAB_BUCKET_SECRET_ACCESS_KEY=…
npx @crvouga/homelab converge --dry-run    # preview
npx @crvouga/homelab converge              # apply
```

Commit `fleet.json`, `package.json` and the lockfile. Keep the two credentials
out of Git: pass them from wherever you keep secrets (a password manager's
`run` command, a git-ignored `.env`, your shell). They are read from the
environment and never taken from arguments.

`converge` converges the manager first, then every worker over SSH. It
fetches the commit your `homelab` version was published from, sends it and
your configuration to each machine, installs the pinned toolchain, applies the
Ansible policy and verifies the result. It prints one table and writes a full
JSON report. Use `--fail-on-warning` for unattended acceptance.
It exits with status 1 if warnings remain, including a warning from uploading
the fleet state. The JSON report records the warning count and acceptance
beside the deployment result. Skipped checks are counted separately.

The first run on a machine installs everything, mise included, so
Git is the only tool it needs beforehand.

`--dry-run` changes no machine. It first brings the manager's copy of the
fleet state up to the bucket (never uploading), then prints, and adds to
`--json` as `plan`, what a sync would change: the revision, each tool pin that
moves, and what restarts because of it (a T3 restart ends its running agent
turns). On the manager it checks the release out into
homelab's cache and installs the Bun that release pins beside any others, so
that it can run; it never installs the toolchain, publishes the global mise
configuration, edits shell profiles or touches a worker.

`homelab` finds the closest `fleet.json` in the directory you run it from or
above it. `HOMELAB_CONFIG` names a file elsewhere.

The CLI runs on [Bun](https://bun.sh), which the package brings as a
dependency. If your package manager does not run dependency install scripts,
allow Bun's or install Bun yourself; the CLI uses the one on `PATH`.

For automatic distribution in T3 Code, enable **Automatically balance load**
and register the same repository on the development workers that can run it.
T3 scores connected environments that offer the project and provider using
available CPU and memory. Set the manager and inference-only hosts to
**Manual only**. Give a hot, high-core-count worker **Less often** and a
cooler worker **Prefer** to counter the effect of core count. This applies
to new automatic threads. Pinned threads and active worktrees stay put.
The desktop reads its preferences on startup.

For a new remote T3 turn, other clients can run `homelab check --placement --json`.
Pass eligible worker IDs with `--node`, including only the pinned worker when
the caller chose an environment. The reply names a preferred environment or
says to queue, and gives the measurements behind each decision. Concurrent
callers normally sample in proportion to available capacity. A worker in
cooldown or out of job slots gets no new placement. T3 must perform admission
when it starts a turn and retry placement if another start took the last slot.

For independent tests, lint, type checks and analysis you can add this
optional `placement` object inside `manager` in `fleet.json` (replace the
example ID with a declared worker):

```json
{
  "placement": {
    "worker": "worker-one",
    "architecture": "aarch64",
    "memoryGiB": 8,
    "diskGiB": 20,
    "pressurePercent": 20,
    "hotC": 75
  }
}
```

Only `worker` and `architecture` (`aarch64` or `x86_64`) are required. The
other fields show the defaults. `converge` manages a marked block in the
manager's Codex and Claude instructions; removing the object removes that
block. The preference breaks ties before weighted sampling. It never overrides
`--node`. The probe checks Linux, architecture, available RAM, free home disk,
CPU, memory and I/O pressure and reported CPU temperature. Even without
a preferred worker the default capacity and temperature limits apply. Missing
pressure, memory or disk readings disqualify a worker. No sensor means no heat
reading, not proof of cooling. Offline workers, samples older than 30 seconds
and incompatible workers lose eligibility; `candidates` explains why. If none
qualify, wait. This is advice, not routing: verify the exact project revision,
required tools and job compatibility yourself before choosing a worker. Keep
active worktrees, edits, secrets, device jobs and architecture-specific builds
where they are. No new access, agent or data transfer is authorized.

Managed Bash tools automatically reserve capacity for common builds and tests.
A warm worker also slows down step by step until its cooling can follow: first
the clock for every job, then the CPU time of its agents.
For other heavy foreground jobs, projects can share the same budget with `homelab-admit --kind test --cpus 2 --memory-mib 4096 --wait 30 -- bun test`.
See [worker job admission](docs/ubuntu-sync.md#worker-job-admission) for the
local status and retry contract and [manual maintenance](docs/ubuntu-sync.md#manual-worker-maintenance)
for preview and recovery.

## Worker workloads

Run `homelab capabilities` to see CPUs, memory, GPU drivers, verified
backends and allowed workloads together. Use `homelab capabilities --local`
on an Ubuntu worker before enrollment. Set `workloads` on each worker to
choose development, CI, inference or infrastructure. The
[workload guide](docs/worker-workloads.md) covers defaults, isolation,
automatic model placement and draining a worker for maintenance.

## Inference

The manager and workers can also host [inference](docs/inference.md), including
[ephemeral cloud GPU nodes](docs/cloud-gpu.md) provisioned and torn down with
`homelab rent` for RTX 5090 and RTX PRO 6000 hardware evaluation.
Declare models and resource budgets under `services.inference` and run
`homelab converge`. The manager serves authenticated OpenAI chat completions
on loopback through existing fleet SSH sessions. Optionally publish chat and
model discovery through [Cloudflare Tunnel](docs/inference.md#publish-through-cloudflare-tunnel).
A cached model uses no
inference process until it is requested. `homelab models` lists, loads, unloads,
adds and removes models on a running worker
[without a converge](docs/inference.md#change-models-without-a-converge). The dashboard includes availability,
resource use, engine choice and request metrics. With multiple compatible
artifacts the first load benchmarks the eligible engines. Choose an explicit
engine when a particular runtime or quantization is required.
Connect a client using the OpenAI-compatible API. For a fleet without a
Beszel hub, set `services.monitoring.enabled` to `false`. The macOS manager
can serve inference without Docker Desktop.

## Agent workload

`homelab workload` measures what the coding agents of your fleet did: how many
ran at once, their requests, tokens, context, tools and pull requests. It then
works out how many independent GPUs serving that locally would take. It reads
local histories and calls no model. It also exports your work as a load test
and as engineering tasks, to measure a rented or bought GPU before you decide.
`--hybrid` instead reports what one GPU takes over with the cloud behind it.

```sh
npx @crvouga/homelab workload --ingest --window 30d
```

[The agent workload profiler](docs/workload.md) explains the sources, the
rules, the assumptions, the limits and [how to measure
hardware](docs/workload.md#measure-hardware).

## Local LLM inference evaluation

`homelab eval` is the unified evaluation suite for any local OpenAI-compatible
endpoint (`llama.cpp`, `vLLM`, `SGLang`, `MLX`, `ONNX`). Use it to compare
models, engines, configurations, and hardware/cooling setups in one
schema-versioned bundle format (`perf`, `sweep`, `replay`, `soak` with 1 Hz
GPU/CPU/chassis telemetry and post-load cooldown curves, and deterministic
`quality` micro-evals), save identity-sanitized raw data into `data/` with
`--save-data`, and compare runs with confounder checks via `homelab eval --compare`.
See [the local LLM inference evaluation guide](docs/eval.md).

## Worker monitoring snapshot

From the manager, generate and open a private local dashboard. It shows CPU
load, available memory, CPU, memory and I/O pressure (PSI), and 24-hour
T3 watchdog history for each worker. Unavailable measurements are labeled.
Parked workers are listed without being contacted.

```sh
dashboard_dir=$(mktemp -d)
npx @crvouga/homelab check --dashboard > "$dashboard_dir/workers.html" &&
  open "$dashboard_dir/workers.html"
```

Run the command again to refresh the snapshot. Use `--node ID` to select
workers or `--json` for structured measurements.

- Compare ten-second host PSI with the job admission thresholds. I/O
  `some` means at least one task stalled, `full` means all non-idle tasks
  stalled. Each worker's `findings` lists suggested actions. The dashboard
  never starts recovery or moves work.
- `t3Probes24h` counts consecutive failed local API probes as one episode
  until a successful probe confirms recovery. The latest recovery interval
  runs from the first observed failure to that answer. The history can start
  mid-episode. The last recorded result can be stale. Restart attempts and
  backoff decisions do not establish recovery.
- No input here measures completed turns, provider retries or time a person
  was blocked. `blockedWorkMs` stays null. Avoid treating probe gaps, host
  stalls or time waiting for approval or merge as lost development time.

## The version

Every release of `@crvouga/homelab` is published from one commit and names
it. The version in your `package.json` is therefore the revision of every
machine in the fleet:

```sh
npx homelab --version               # 1.4.0 (commit 3f2a…)
npm install --save-dev --save-exact @crvouga/homelab@latest
npx @crvouga/homelab converge              # the fleet moves to that release
```

One worker, the canary, proves a new revision before the others receive it:
the first reachable worker, or the one `canary` in `fleet.json` (or
`--canary`) names when it is reachable. An offline worker never holds the
others back.

Each online worker and the logged-in manager check upstream T3 Code nightlies
every two minutes, independently of homelab releases and the fleet schedule.
The first converge installs these jobs. Each machine verifies GitHub's SHA-256
digests for the selected release. The fleet updater controls worker restarts.
An unavailable or incomplete release leaves the last verified installation in
place. During rollout, versions can differ.

The worker timer `homelab-t3-update.timer` stages a new server and requests
an idle restart. The usual worker recovery deadline still applies.
The manager uses the launch agent `dev.homelab.t3-update` for the verified
CLI only. The T3 desktop on the manager is your own install: homelab never
downloads, replaces or restarts it, and its administrator policy turns T3's
own updater on for nightlies (`t3:updates`).

During a full sync, a worker's T3 restarts immediately when a new release,
policy or desktop preference requires it. A restart ends running agent turns.
Existing commands that pass `--restart-busy` continue to work.

Each sync snapshots the manager's T3 desktop preferences, including notification
mode, snapshot sounds, appearance and shortcuts, from
`userdata/client-settings.json` in its T3 home. The fleet state keeps a copy
for manager recovery. Workers receive the complete document, so changing or
removing a preference on the manager reaches them on the next sync. A fresh
manager with no saved preferences uses T3's defaults. Full sync also copies
custom keybindings with their T3 migration history and published themes with
their background images. Removing them on the manager removes them on workers.
The verified T3 CLI validates the themes before the fleet saves or installs them.

To go back, run `npx @crvouga/homelab converge --rollback` on the manager: it
converges every machine to the revision applied before the approved one, which
the fleet state records: after an upgrade whose canary failed, that is the
revision the fleet still runs. A rollback covers what a revision declares: the
checkout, the pinned tools and T3 Code. System packages roll forward only
(apt never downgrades them), so a release that moved one keeps it. Installing
an older version and running `converge` does the same for any earlier
release.

The fleet moves only to a revision on the default branch of the source
repository, which every release is. `converge` asks the manager's own copy
of that repository, whatever selected the revision (the package, `--revision`,
`--rollback`, the schedule, a checkout, a hand-off from a worker), and refuses
any other with `FLEET_REVISION_UNMERGED` before anything changes.
`--allow-unmerged` converges to such a revision on purpose. The report, the
fleet state and `watch` say what selected the approved revision.

mise's own pin (`min_version`) is a minimum. A machine that runs a newer mise
than a revision pins keeps it, after a rollback too: replacing it would break
every checkout on the machine whose pin is newer. `check` reports that
as the warning `TOOLCHAIN_DOWNGRADE` of `tool:mise`, and
`converge --allow-mise-downgrade` installs the older one on purpose, on
every machine it converges. Each revision runs its own bootstrap, and one from
before this rule installs exactly the mise it pins. So `converge` reads the
pin from the revision's own files and measures the mise of the manager and of
each worker it is about to converge before that bootstrap runs anywhere: a
revision that would replace a newer mise is refused with
`FLEET_MISE_DOWNGRADE`, after a `--rollback` to an earlier release too, unless
`--allow-mise-downgrade` asks for it. A worker that does not say which mise it
runs is not let through unmeasured: the run is refused with
`FLEET_MISE_UNMEASURED` until it answers, is parked or is left out with
`--node`. Started on a worker, the same question is asked of the homelab
installed on the manager (`converge --measure-mise`, which only answers)
before the revision's own run script starts there; a manager whose installed
homelab is from before that question refuses such a revision rather than
passing it.

## Unattended SSH

For fleets with `nativeSsh: true`, `check --workers` also measures SSH from
that declared manager: its authenticated identity, the effective alias/account
and port, the worker's native SSH preference, durable policy acceptance in both
directions, and a fresh local forwarding channel to the declared T3 endpoint.
A cached or expired browser approval never proves unattended access: temporary
policy rules are excluded from the durable grant check. Policy inspection that
is denied or unavailable fails verification; daemon health alone cannot pass it.
The manager must be allowed to read its Tailscale netmap, and the worker's
existing noninteractive sudo grant must permit the read-only Tailscale probes.

These checks run after native SSH adoption on every converge, including the
existing manager schedule. `notify` runs `check --workers`, so persistent SSH
failures and recovery reach the fleet's configured notification targets. SSH
connection attempts and keepalives are bounded; later scheduled runs retry
transient failures. Converge reconciles the owned daemon and SSH preference
using Ansible. An unreachable machine needs its consumer-owned console or a
verified alternate route; homelab cannot repair a disconnected SSH route over
that same route. Missing or revoked identities stay unhealthy until enrollment
is restored. Host keys are never learned automatically.

The consumer's infrastructure owner reconciles scoped noninteractive SSH
acceptance and forwarding policy. Homelab reads the effective policy and
verifies it again after reconciliation; it never changes that cloud policy or
asks for a browser approval during a normal run. Alias drift is reported for
the consumer to fix. The forwarding probe verifies a `direct-tcpip` channel to
the T3 loopback service; a VS Code server installation remains a separate check.

### Worker route readiness

From the manager, `npx @crvouga/homelab check --workers --json` reports a
tailnet pong, a fresh unattended SSH command, and HTTPS requests to the T3
environment identity endpoint over both routes. The SSH deadline includes
remote shell startup. The checks run independently and report the outcome and
elapsed milliseconds for each attempted probe. A worker that returns a pong
with any other route unverified has degraded route readiness.

The worker also resolves the npm registry and tests HTTPS to Cloudflare’s public
resolver by IP over each routed address family. If a selected route fails,
the check tries the same request on up to four other default-route interfaces
in that routing table. The warning identifies the selected interface and its
metric when available, and any alternate interface that answered.

Set `t3ConnectOrigin` on the worker or its worker record to the HTTPS origin
of its existing managed T3 Connect tunnel. The response must match the T3
environment identity from enrollment. Missing route configuration, a missing
enrolled identity for Connect, or an HTTP authorization refusal is reported
as unavailable. Keep credentials out of the origin. The check requires a
direct TLS response from the identity endpoint and follows no redirects.

## Settled worktree process cleanup

Workers and the manager periodically stop leftover processes in T3 worktrees
whose threads have settled or been deleted. Every thread sharing a worktree
must have old terminal evidence, with no pending or unknown runs. The shared
`resourceSafety.worktreeReaper` policy in `ansible/ubuntu/policy.json` sets the
schedule, settlement grace and delay between SIGTERM and SIGKILL.

Workers restrict cleanup to agent cgroups and use PID handles. Every five
minutes they also [reclaim abandoned worker data](docs/ubuntu-sync.md#worker-cleanup)
and shorten idle periods under pressure. Projects can start a foreground
stack with `homelab-dev bun run dev` to reject a second start in that checkout.

On the macOS manager, cleanup only considers the user's orphan processes (parent PID 1)
without a controlling terminal. Provider processes are excluded. The process
must predate settlement; identity, attribution and thread evidence are checked
again before each signal. A live shell's children are spared, but a deliberately
detached process in a settled worktree can qualify. macOS has no PID handles:
rechecking start time reduces PID-reuse risk but cannot make checking and
signalling atomic.

`converge` installs the manager's `dev.homelab.worktree-reaper` launchd job.
`manager:worktree-reaper` reports a missing job or a failed run. Unreadable
thread evidence prevents cleanup; the job's bounded logs record the result.

## Your project's own tools

On a fleet machine the global mise configuration (`~/.config/mise/config.toml`
and its `mise.lock`) belongs to homelab: `converge` publishes it with the
fleet's pinned tools and the agent worktree roots mise must trust. A project
pins its own tools in its own `mise.toml` and installs them with
`mise install --locked` in its checkout. On a fleet machine mise installs a
project's tools only from the project's `mise.lock` (run `mise lock` after
changing a pin); a tool the lock does not name is refused. A project never
publishes a global configuration. If anything replaces homelab's, `check` fails the check
`tool:global-mise-config` until the next `converge`.

For compatible builds, [share signed Turborepo outputs across workers](docs/turbo-cache.md)
with an opt-in, temporary `homelab cache`. No cache starts during converge.

## Using it from code

homelab has no library API. The package is the `homelab` command: it
declares no `main` or `exports`, and nothing under `src/`, `bootstrap/` or
`ansible/` is a supported import. Any release, a patch included, may change
them, and some modules read the fleet configuration as soon as they are
imported. If your project needs something homelab does, ask for a command in
an [issue](#bugs-and-feature-requests).

## State

Your bucket is the source of truth for everything Git does not hold: the
roster of enrolled workers, the approved revision, and the configuration
`converge` last applied. It is one SQLite database that
[Litestream](https://litestream.io) replicates to the bucket. `fleet.json`
says where the bucket is and the command is passed its credentials:

```json
"state": {
  "bucket": "my-fleet-state",
  "endpoint": "https://ACCOUNT.r2.cloudflarestorage.com",
  "region": "auto"
}
```

```sh
npx @crvouga/homelab state             # where the state is, and how it stands with the bucket
```

The copy on the manager is disposable: the roster and the approved revision
come back from the bucket, and the machine is rebuilt from Git.
[Replacing the manager](docs/manager-recovery.md) is the runbook for a new or
lost manager.

Some runs are started by a machine rather than by you: a worker that hands
`converge` to the manager, for example. They get no environment, so save the
credentials on the manager once (in `~/.config/homelab/bucket.json`,
readable by you alone):

```sh
npx @crvouga/homelab state --init
```

Without a bucket everything still works from the local copy, and `converge`
warns that the manager holds the only one. [docs/state.md](docs/state.md)
explains how replication stays correct, how to move an existing fleet to a
project, and which state is not in the bucket yet.

## Provider accounts

A machine signs in to each provider itself, in T3 Code, and T3 keeps those
agents up to date. homelab installs no agent CLI, renders no agent profile and
starts no agent through a launcher of its own.

## Add or remove a machine

1. Set up SSH from the manager to the new Ubuntu box (a non-root user with
   sudo) and join it to your tailnet.
2. Add it under `workers` in your `fleet.json` and commit:

   ```json
   {
     "id": "worker-three",
     "ssh": "worker-three",
     "os": "linux",
     "network": {
       "tailscaleName": "worker-three.tail0a1b2c.ts.net",
       "sshPort": 22,
       "user": "dev",
       "t3Port": 3773
     }
   }
   ```

   Every worker is headless: T3 runs as the verified server, and converge
   removes the desktop of an Ubuntu Desktop image, so a Desktop or a Server
   image both work. To omit Docker, set `"features": { "containers": false }`
   on a worker or set `worker.features.containers` to `false` fleet-wide.
   The [worker contract](docs/worker-contract.md)
   says what each feature installs and the minimum size of a worker.
   `"agentSessionLimit": 12`, on a worker or under `worker`, has the worker
   refuse agent sessions above that number; without it nothing is refused
   ([a limit on agent sessions](docs/worker-contract.md#a-limit-on-agent-sessions)).

3. Run `converge`. A machine that has only an SSH server and an account
   with sudo is enough: every night proves that against a bare Ubuntu
   machine, over SSH
   ([`fresh-box.feature`](features/fresh-box/fresh-box.feature)).

A new machine can also join by itself: `npx @crvouga/homelab provision --id ID
--output seed.yaml --apply --yes` writes cloud-init user data (or an Ubuntu
autoinstall file with `--autoinstall`) holding the worker account with your
manager's key, the privilege rule, a host key the manager pins at once and the
pinned Tailscale with a short-lived single-use auth key from your secrets
provider (`tailnet-auth-key`). Boot a stock Ubuntu image with it, then add the
worker with `enroll` and run `converge`.

`npx @crvouga/homelab measure --id ID` measures what a worker is made of
(packages, active tools, always-on services) with a digest that is the same
for two workers built from the same revision; its check `worker:manifest`
names every difference from the declared pins and, with `--reference` (the
`--json` manifest of a fresh build), from that build.

Remove a machine with `npx @crvouga/homelab retire --id ID --apply --yes`
(it revokes the worker's Vault token, forgets its host key and roster entry
and leaves a tombstone in the fleet state), then delete its entry and run
`converge`. To put a fresh machine in place of a worker under the same id,
run `npx @crvouga/homelab replace --id ID --host-key "TYPE BASE64" --apply
--yes` and then `converge --node ID`; the manager's T3 pairs with the new
machine's T3 by itself, with no code to copy.

To give a worker another id, set its new `id` and `"renamedFrom": "OLD"` in
`fleet.json` and run `npx @crvouga/homelab rename --from OLD --to NEW --apply
--yes`. The worker takes the new id with its next pull; run the command once
more then to finish. It can be interrupted at any step and run again
([how it works](docs/worker-contract.md#another-id-for-a-worker)).

A run scoped with `--node` records only the
revision of the workers it covered; the fleet's applied revision moves with a
full `converge`.

## Configuration

Your `fleet.json` is validated by
[`schema/fleet.schema.json`](schema/fleet.schema.json), which the installed
package carries: `state --example` prints a complete example that points
`$schema` at it, so an editor checks the file as you type.
[`examples/fleet.json`](examples/fleet.json) is the same example.
`homelab check-config` checks the file without contacting anything and
names the first field that breaks a rule (`{code, path, expected, actual}`);
`--ansible` also renders the Ansible inventory and syntax-checks every
playbook with the pinned Ansible.

Edit the `fleet.json` of your project, never the copy `converge` installs
at `~/.config/homelab/fleet.json` for launchers and scheduled jobs:
`converge` replaces that copy, and refuses to run
(`FLEET_CONFIGURATION_COPY_CHANGED`) rather than lose an edit made to it by
hand, on the manager or on a worker it is about to converge, before anything
is changed. [docs/state.md](docs/state.md#day-to-day) says how to keep or discard
one.

| Block      | What it declares                                                          |
| ---------- | ------------------------------------------------------------------------- |
| `source`   | The Git repository nodes accept code from (this one, or your fork)        |
| `state`    | The bucket that holds the fleet state; never its credentials              |
| `secrets`  | Where secrets are kept: `env`, `file`, `sops` or `vault`                  |
| `manager`  | The one macOS manager                                                     |
| `workers`  | The Ubuntu workers                                                        |
| `services` | The proxy's public origin and the monitoring dashboard and accounts       |
| `worker`   | Policy every worker must meet                                             |
| `ides`     | The IDEs the fleet runs; `["t3"]` when absent                             |
| `t3`       | T3 mesh access between enrolled machines, and shared settings (`profile`) |

### Supported IDEs

Every supported IDE is reached through one interface (`src/ide/ide.ts`): its
settings on each machine, the manager's own copy (pinned version and policy)
and what the manager measures of each worker. Enabling one is `ides` in
`fleet.json`.

| IDE               | `ides`    | Manager                                             | Workers                                         |
| ----------------- | --------- | --------------------------------------------------- | ----------------------------------------------- |
| T3 Code           | `t3`      | Latest nightly CLI; the desktop updates itself      | Latest nightly server, locked policy, pairing   |
| super.engineering | `super`   | Your own install; one SSH workspace per worker      | Reached over SSH; nothing installed by homelab  |
| Orca              | `orca`    | Your own install; every worker as an SSH host       | Each worker lists the others; nothing installed |
| Paradev           | `paradev` | Your own install, signed in; `hosts add` per worker | Each worker adds every other machine over SSH   |

On the macOS manager, T3 Code is your own install and updates itself in
place. Earlier releases staged every nightly under `~/Applications/homelab/`;
converge now keeps one copy (the running one, else one installed elsewhere,
else the newest, moved to `~/Applications`), removes the rest and points the
`local.autostart.t3code` login launcher at it. `t3:running-version` reports
when the manager's server differs from the workers' nightly.

`"ides": ["t3", "super"]` adds [super.engineering](https://super.engineering)
beside T3 Code. It is a desktop app on the manager that works on another
machine through a
[remote SSH workspace](https://super.engineering/docs/remote-workspaces/):
the checkout, Git, terminals and coding agents stay on the worker. You install
and start the app on the manager and enable Remote workspaces under Settings →
Experimental; it updates itself. Every `converge` then asks the app, through
its own CLI, for a remote workspace for each worker that has none, named after
the worker and pointed at the SSH alias `fleet.json` gives it, and measures
that the manager's own SSH finds Git and `flock`
there (`super:ssh`, `super:workspace`). The app connects with your SSH
configuration, so a worker needs an `ssh` alias that works from a terminal on
the manager. The `super:*` checks only warn, so an app that is closed never
fails a sync.

To add projects to every worker’s workspace, set `"super": {"projects":
["src/app", "src/tools"]}` in `fleet.json`. Paths are relative to the worker
account’s home. A dry run lists workspaces to create. The fleet records the ID
of each workspace it creates so retirement or an SSH alias change can remove
that grouping. Previously existing workspaces stay under their owner’s control.

The agents the app starts are its own and the provider's to install and
sign in; homelab measures only that Git and flock are there.

What it does not do yet: homelab never removes a workspace, so delete a
retired worker's in the app. Projects are yours to add to a workspace, and the
app installs and updates its helper on the worker itself.

`"ides": ["t3", "orca"]` adds [Orca](https://www.onorca.dev/docs/ssh) beside
T3 Code. Orca has no command that adds an SSH target: you add each worker
under Settings → SSH, using the SSH alias `fleet.json` gives it. Every
`converge` then reads `orca host list` on the manager and on each worker,
and warns (`ORCA_SSH_TARGET_MISSING`, `orca:host`) for a machine that is not
listed. On Linux the CLI is `orca-ide`, because GNOME owns `orca`. The
`orca:*` checks only warn.

`"ides": ["t3", "paradev"]` adds [Paradev](https://docs.paradev.com/remote-access)
(formerly Superset). You install it and sign in (`paradev auth login`, or
`SUPERSET_API_KEY`) on the manager. Every `converge` then starts the host
(`paradev start --daemon --auto-update`) and runs `paradev hosts add` from
the manager to each worker and from each worker to every other machine,
named after the node. `hosts add` installs the CLI on that machine, signs it
in with a new key sent over SSH, and repairs a later run. A key it prints
never reaches a report. On Linux, lingering keeps the host after logout;
the remedy names `loginctl enable-linger` and converge does not run it.
Retirement runs `paradev hosts remove`. The `paradev:*` checks only warn.

Secrets are asked for by purpose (`monitoring-account-password`,
`monitoring-tunnel-token`, …); see [`src/secrets.ts`](src/secrets.ts).

`converge` records the configuration it applies in the fleet state, so a
run started outside your project uses the one last applied.
`state --export` prints it.

To run your own fork, publish it as your own package and name its repository
under `source`: the commit a package names must be reachable there.

## Bugs and feature requests

A defect in homelab, or something it cannot do yet, is raised as an
[issue](https://github.com/crvouga-organization/homelab/issues). From your project that
is the only way to change homelab, for you and for the coding agents working
there. Do not patch the installed package, a checkout `converge` put on a
machine or a file it manages: the next install or `converge` replaces them.

The tool says so itself: `homelab --help` names the issue tracker, and the
agent contract (`homelab commands --json`, under `agent.support`) carries the
rule, what an issue should include and what it must leave out. Agents only
read it if your project sends them there, so put this in the `AGENTS.md` of
the project that holds your `fleet.json`:

```md
The fleet is managed with homelab (`npx homelab`, pinned in package.json).
Read `npx homelab commands --json` before using it. Never edit homelab
itself: not node_modules, not a clone, not what it installs on a machine. A
bug in `homelab` or a feature it lacks is a GitHub issue at
https://github.com/crvouga-organization/homelab/issues; tell me what is blocked and link
it. Issues are public: no credentials, hostnames, accounts, domains or
fleet.json contents.
```

## Known limits

- Each worker's own login and renewal are implemented for the **`vault`**
  secrets provider only. With `env`, `file` or `sops` the fleet's shared
  secrets are read, but that feature is not available yet.
- The bucket holds the fleet's own state. The monitoring hub's database is
  not replicated: `converge` recreates its accounts and systems, but metric
  history newer than the last off-machine backup is lost with the machine it
  runs on (all of it without `services.monitoring.backups`, or on a manager,
  where a person restores it). See
  [what is not in the bucket yet](docs/state.md#what-is-not-in-the-bucket-yet).
- Caches and units on machines still use the historical `personal` prefix
  (`~/.local/share/personal/fleet`, `/etc/personal-fleet`, unit names). It
  works, and renaming it needs a migration.
- The manager is a Mac host. There is no container image of the manager.
- In a fleet with an anchor, `homelab converge --schedule follow --apply --yes` has the anchor publish each new release to the fleet, also while the manager sleeps; `pause` stops it. The manager keeps no schedule: it takes the fleet's revision when you run `converge`. [Following releases](docs/topology.md#following-releases) says how. The next two points are about a fleet without an anchor.
- On the manager, `homelab converge --schedule follow --apply --yes` opts into the latest published release. Each tick stages the package separately, validates its published commit and runs converge from the fleet project. Workers pull the verified manager deployment when online. Each tick uses `--no-restart-busy` to preserve active T3 turns. To update a previously installed follower, rerun the follow command from the updated package. An installation failure leaves the published pointer and scheduler intact. Inspect the schedule log for the failure code. To return to the project's pinned release, run `homelab converge --schedule enable --apply --yes` there.
- `converge --schedule enable --apply --yes` is installed by that command
  on the manager, not yet by the manager's playbook. Run it from the
  project that holds `fleet.json`: the job starts there, so each run follows
  that project's homelab pin. The interval is `manager.schedule.syncMinutes`
  in `fleet.json`, or 30 minutes. A scheduled run also reboots a worker
  whose installed updates are waiting, and only while that worker runs no
  agent turn. `converge --schedule status` lists its last runs, and
  `check` fails `manager:schedule` when it has not converged the fleet for
  two intervals.
- Not everything on a machine is pinned. [What is declared, and
  where](docs/declared.md) lists what is and what is not: most of a worker's
  own packages, the manager's applications and every login are outside it.
- The reference documents under `docs/` were written for the fleet this came
  from and are being revised.

## Repository layout

| Path         | What                                                                    |
| ------------ | ----------------------------------------------------------------------- |
| `src/`       | Inventory, orchestration, verification, the report; `src/cli` CLI       |
| `src/state/` | The fleet state database and its replication to the bucket              |
| `ansible/`   | Machine policy: `ubuntu/`, `macos/`, `monitoring/`                      |
| `bootstrap/` | Toolchain bootstrap and the manager and worker entry scripts            |
| `schema/`    | JSON schemas for `fleet.json`, the roster and command output; check IDs |
| `examples/`  | A complete example configuration                                        |
| `features/`  | What homelab does, as Gherkin features: the tests                       |
| `bin/`       | The entry point of the published package                                |

## Develop

Working on homelab itself is the only reason to clone it:

```sh
git clone https://github.com/crvouga-organization/homelab.git && cd homelab
bash bootstrap/bootstrap.sh
bun install --frozen-lockfile
bun run check
./homelab check --local      # the CLI, from this checkout
```

Run from a checkout, `converge` converges the fleet to the checkout's `HEAD`
commit (never to uncommitted files). The checkout's `origin` must be the
repository `fleet.json` names under `source`, and a `HEAD` that is not on its
default branch needs `--allow-unmerged`. Every merge to `main` publishes a release;
see [releasing](docs/releasing.md).

What homelab does is specified in Gherkin, under
[`features/`](features/README.md): a `.feature` file states a rule in plain
words and the steps beside it check it. There are no other TypeScript tests.
`bun run check` runs formatting, typecheck, lint, every feature and the proxy
package's Python tests. Features run against `examples/fleet.json` and never
contact a real machine.

Checks run in three tiers ([`ci.yml`](.github/workflows/ci.yml),
[`nightly.yml`](.github/workflows/nightly.yml)), each inside a hard time
limit:

| Tier         | When                                             | Limit      | What runs                                                                                                                                                                                                                   |
| ------------ | ------------------------------------------------ | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pull request | A pull request, or a dispatch off `main`         | 2 minutes  | Format, typecheck, lint and the features the diff affects, split over four jobs. Fleet state, workflows, playbooks and the proxy run only when the diff reaches them. No machine is started.                                |
| Release      | A push to `main`, or a dispatch on `main`        | 5 minutes  | The pull request checks over every feature, then the package packed, installed on Node 22 and 24, published and tagged. No machine is started.                                                                              |
| Nightly      | 07:17 UTC, or a dispatch of the Nightly workflow | 30 minutes | Every accepted Ubuntu release and architecture, both fresh-worker features, the monitoring agent and the manager on macOS. The Ubuntu VM (04:17) and the tailnet test (04:41) are workflows of their own on the same night. |

The limits are hard. Every job of a workflow is stopped when its tier's limit
is reached and fails like any failed job, so a check that grows past a limit
is found the day it does. What does not fit moves to a slower tier, never to
a longer limit: a bare Ubuntu machine over SSH takes six minutes and the
Ubuntu VM twenty, so they run at night. A failure at night never holds a pull
request or a release: it is queued as an issue (below) for whoever picks it up.
The load soak (`soak.yml`) is longer than a night and runs weekly.

| Check                 | What it proves                                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Format, types, lint   | Prettier, `tsc` and ESLint pass                                                                                                       |
| Features              | The features the diff affects pass, in four jobs of about the same length                                                             |
| Python tests          | The VM setup and snapshot examples, and the proxy package when it changes                                                             |
| Fleet state           | The pinned Litestream replicates the fleet state to a directory and to an S3 API, and a second manager restores it                    |
| Fresh worker over SSH | (night) A new Ubuntu machine with only an SSH server and sudo is bootstrapped by the production code over real SSH                    |
| Workflows             | The workflow files pass `actionlint`                                                                                                  |
| Playbooks             | Every playbook passes `ansible-lint` (production profile, which syntax-checks it), and every pinned package is in the pinned snapshot |
| Manager on macOS      | (night) The macOS features, and the manager playbook converged, then re-run and checked with no change                                |
| Monitoring agent      | (night) The agent playbook applied on a machine running systemd, and the verified T3 server's session limit                           |

The ruleset of `main` requires one check, **Required checks**, which passes
when every job passed or was skipped, and fails when one failed. A job that
is added, renamed or split is required from the pull request that does it.
A failed job opens or updates one issue, `CI failure: <tier> / <job>`, and
the next green run of that same job and tier closes it. A pull request is
`pr`, CI on `main` is `release` and a night is `nightly`. The same queue
covers the workflows that follow: the publish workflow (`publish`), the
nightly Ubuntu VM (`vm`), the nightly tailnet test (`tailnet`), the weekly
load soak (`soak`) and catch-up (`catch-up`). A publish run that releases
nothing, because CI on `main` did not pass, changes no issue. A job that is
stopped at its limit fails, so it is queued the same way. A release does not
wait for the Ubuntu VM or the tailnet test: they run every night and queue
their own failures.

A pull request needs nobody attending
([`pull-requests.feature`](features/rules/pull-requests.feature)):

- A pull request from a branch of this repository is squash-merged as soon as
  **Required checks** passes ([`auto-merge.yml`](.github/workflows/auto-merge.yml)).
  A draft is left alone until it is marked ready; a fork's is left to a person.
- The merge is checked again on `main` and then released. A merge made with
  the workflow's own token starts no workflow, so
  [`catch-up.yml`](.github/workflows/catch-up.yml) starts CI on `main` when
  the newest commit there has no run (each time a pull request opens, and
  on a half-hour schedule), and that run starts the release when it passes.

Some scenarios need something a laptop may not have, and are skipped there:

```sh
HOMELAB_TEST_FRESH_BOX=1 bun test features/fresh-box     # Docker; tests the HEAD commit
mise install litestream
HOMELAB_TEST_S3=http://127.0.0.1:5000 bun test features/state
bun ansible/ubuntu/tests/run-vm.ts baseline   # Linux amd64 with KVM; the Ubuntu VM workflow
```

## License

MIT. See [LICENSE](LICENSE).
