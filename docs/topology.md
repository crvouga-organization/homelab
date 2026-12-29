> This document was written for the fleet homelab was extracted from. Paths and
> commands were updated; some statements still describe that fleet and are being
> revised. The README is authoritative, and what a machine must offer to be a
> worker is listed only in [worker requirements](worker-requirements.md).

# Fleet topology: one manager, many workers

The fleet has exactly two roles, declared in
your project's `fleet.json` (version 3, checked by [the schema](../schema/fleet.schema.json)) and validated by
[`src/definition.ts`](../src/definition.ts):

| Role        | How many    | Machine                                        | Holds state | Runs                                                                                                                      |
| ----------- | ----------- | ---------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------- |
| **manager** | exactly one | the human's macOS machine (`manager`)          | yes         | `converge` and the T3 desktop that links to every worker                                                                  |
| **workers** | any         | Linux boxes (`workers`, Ubuntu 26.04 or 24.04) | no          | the T3 server (headless, no desktop), agent tools, the Beszel agent; one of them, the **anchor**, every singleton service |

## The anchor

- `anchor` in `fleet.json` names the one always-on worker that hosts every
  **singleton service**: what must run exactly once, and also while the
  manager sleeps, travels or is replaced. Today that is the Beszel hub with
  its public tunnel and its private route, and two jobs: publishing new
  releases and watching the fleet (`src/anchor-jobs/`). Choose a machine that stays on; it
  needs containers and a `network` block.
- It is a part a worker has, like the canary, and not a third role: the
  anchor still runs T3, takes agent work and is rebuilt like any other.
- It converges its services itself, on every pull, with its own secrets login
  (`src/anchor.ts`), so they heal while no manager is awake. `converge` on
  the manager grants its Vault policy the documents of those services, and
  takes them from a worker that is no longer the anchor.
- Its services keep their durable data off the machine. A hub that finds no
  data restores the newest backup of `services.monitoring.backups`, so
  another worker can take over: change `anchor` and run `converge`. The
  former anchor stops its services and sets its data aside. What was recorded
  after the newest backup stays only there.
- The first `converge` after a fleet names an anchor moves the services off
  the manager: it backs its hub up, stops the hub, its tunnel and its route,
  and the anchor restores that backup. Without a declared off-machine backup
  nothing is stopped (`BESZEL_HUB_HANDOVER_INCOMPLETE`). The dashboard is away
  until the anchor has taken the revision.
- It cannot be parked and is never judged idle.
- A new singleton service is declared under `services` and added to the list
  in `src/anchor.ts`; it never names a host.
- A fleet without an `anchor` runs its singleton services on the manager.

### Following releases

- `homelab converge --schedule follow --apply --yes` tells the anchor to follow
  releases (`anchor/schedule.json` in the bucket); `pause` stops it. Every
  `manager.schedule.syncMinutes` its pull agent asks GitHub for the newest
  release, proves its digest and attestation, and publishes that commit with
  the configuration, parked workers and T3 settings of the deployment the
  fleet already has. The canary takes it first, as always.
- A revision you chose with `--revision` or `--rollback` stays until a release
  appears that is newer than the one the anchor last offered.
- The anchor never goes back: when GitHub names a release earlier than the
  newest one the anchor has dealt with, nothing is published.
- The canary of a release it publishes is the declared canary, else the first
  worker, that has reported lately and does not fail by itself. A worker that
  is switched off and not parked never holds the others back, nor does one
  that fails a deployment the fleet is known to run well.
- Looks that fail for hours fail `anchor:releases`, and the watch reports the
  anchor as degraded.
- The manager is not part of this and does not update itself. The next
  `converge` you run there takes the revision the fleet runs when that is
  later than the homelab you started, and brings the manager to it.
- The first `converge` after a fleet names an anchor writes down whether the
  manager's schedule followed releases, and removes that schedule and the
  notify job once the anchor has recorded that it is at work.
- `check` reports both jobs as `anchor:releases` and `anchor:watch`.
- `parking.autoPark` parks nothing in a fleet with an anchor: parking changes
  the fleet state, which only the manager writes.

### Compare releases on one canary

After a pull has installed the new units, the operator can start a
report-only trial on the canary named in the published deployment.
The timer is off by default. For one observation run
`sudo systemctl start homelabd-report.service`. For repeated observations
use `sudo systemctl start homelabd-report.timer`. Stop the trial with
`sudo systemctl stop homelabd-report.timer`. It also stops at reboot.

Read `journalctl -u homelabd-report.service -o cat`. A pass skips other
workers and parked or out-of-scope canaries. The canary checks the newest
GitHub release's digest and attestation in a private temporary directory,
then discards the files. It takes no pull lock, runs no downloaded code,
changes no deployment and writes no worker receipt.

For a `compared` result, `matchesDeployment` compares the release commit
with the bucket's current revision. A difference can be expected while
the fleet is pinned or before the anchor publishes. `deploymentVerified`
requires a fresh, successful pull receipt for the published deployment.
A `superseded` result means the pointer changed during the check. Compare
again on the next pass. Keep the existing pull agent and anchor running
throughout the trial.

## Manager

- A singleton. All control happens from it, by the human: `homelab converge`
  converges the manager **locally** first, then each worker over SSH.
  Started on a worker, `converge` hands the same request to the manager over
  host-key-verified SSH (no agent forwarding, no credentials copied) and prints
  the manager's result; with no SSH route it changes nothing and reports
  `FLEET_NOT_MANAGER` or `FLEET_MANAGER_UNREACHABLE`. The manager runs that
  request from a clean, fleet-owned checkout of the exact revision
  (`bootstrap/fleet-manager-run.sh`, under
  `~/.local/share/personal/fleet/manager-runs`, two kept: the current and the
  previous), so
  fixes in the revision reach the manager without touching the human's
  checkout. The revision must be on the manager or on `origin`.
- Without an anchor it hosts every singleton service, today the Beszel hub
  (`services.monitoring`,
  [`ansible/monitoring`](../ansible/monitoring/README.md)). With one it hosts
  none and needs no Docker Desktop: `converge` turns off Docker Desktop's
  start at login and removes the app and its user data from the manager.
  Either way it runs its own Beszel agent,
  so it is always a system on the hub.
  When `github.runners` is declared, each worker permitted to run `ci`
  runs that fixed count of persistent runners. The manager registers
  them and unloads the old listener.
- Workers depend on it, so it never sleeps on AC power
  (`pmset` in `ansible/macos/policy.json`, checked as `manager:power` and
  applied by `ansible/macos/manager.yml` on every `converge` once an
  administrator has given the one grant `ansible/macos/manager-privilege.yml`;
  the failed check prints the command, and
  [docs/manager-setup.md](manager-setup.md) lists every step only a person
  takes). In a fleet
  without an anchor, workers have no dashboard while the manager is asleep,
  closed or offline; nothing fails over, because a singleton never runs twice.
- The state of a service it hosts (the hub database) is backed up off the
  machine as each service documents, so a replacement manager restores it
  ([replacing the manager](manager-recovery.md)).

## Workers

- Stateless cattle: turn one off, re-image it or add another at will. A worker
  is declared in `workers`, enrolled once (SSH trust, sudo, its own Vault
  token), and then fully rebuilt by `converge` from Git and Vault. What a
  machine must offer before that is listed in
  [worker requirements](worker-requirements.md).
- Only the anchor hosts a singleton service.
- Anything on a worker is disposable: T3 sessions and worktrees, caches,
  checkouts. Durable work lives in Git remotes; credentials come from Vault.
  Work in progress in agent worktrees is pushed to a recovery ref every 15
  minutes; [durability](durability.md) says what a lost machine takes with it.
- One worker is the rollout canary for a revision new to the fleet: the one
  `converge --canary` or `canary` in `fleet.json` names, else the first
  declared worker. When it cannot be reached (powered off, being rebuilt),
  the next reachable worker in declared order proves the revision instead and
  the unreachable one is reported as offline, never as a blocked rollout. A
  canary that was deployed and failed stops promotion to the other workers.
  Each worker's applied revision is kept in the fleet state, so one that
  converged keeps its progress when another did not. Repeating a revision
  that already converged everywhere runs all workers at once. So does
  repeating one the run before took to every worker with the same
  configuration, even when a worker failed a check of its own there (an
  account, a provider): it took the revision, and nothing is left to prove.

## Changing the topology

- **Add or replace a worker:** add it to `workers`, enroll it with
  `converge`, done. Remove it by deleting the entry.
- **Workers an infrastructure tool creates:** `workerRecords` in `fleet.json`
  names a file (relative to `fleet.json`) or a command that returns worker
  records, the provider-neutral description of a machine in
  [`schema/worker-record.schema.json`](../schema/worker-record.schema.json):
  `id`, `tailnetName` or `address`, `user`, `port`, `hostKey` and optional
  `labels` and `billing`. Their workers join the inline list; homelab only
  reads them and never calls a provider or creates a machine. A record that
  appears is a declared worker, enrolled by the next `converge`; one that
  disappears (a file that is gone holds none) is retired by the next
  `converge` exactly as `retire` retires one. A worker listed by
  hand is never retired by itself. An invalid record is refused naming its
  field, such as `$.workerRecords[0].workers[1].hostKey`.
  [`examples/workers-from-infrastructure`](../examples/workers-from-infrastructure/main.tf)
  shows the handoff with a local virtual machine, the seed going in and the
  record coming out. The canary stays the one `canary` names, so the order
  of generated records means nothing.
- **Replace or retire a worker:** `replace` and `retire`
  take everything of the old machine with it: its pinned host key, its
  monitoring system (pointed at the new machine, or deleted), the manager's
  T3 link to its environment, its Vault token and its tailnet device. The
  manager's T3 pairs with the replacement's environment by itself
  (`t3:link`): at once when its T3 runs, otherwise in the next `converge`
  once it does, and the roster records the new environment. The pairing code
  is minted on the worker over SSH and handed to the manager's own T3 server
  in a request body, never on a command line, in a report or in a log. The device is deleted through the
  control plane fleet.json declares under `tailnet`, asked with the secret
  `tailnet-admin` (workers are not registered as ephemeral devices); without
  either, `tailscale:device` is skipped and names the device to remove in the
  admin console. `check --workers` warns about a monitoring system that
  matches no declared worker (`beszel:leftover`), and `check` about a
  device carrying the worker tag that is no declared worker, parked or not,
  and no device the roster binds (`tailscale:leftover`).

## Parked and idle workers

A rented worker costs money while it runs. `homelab park --id ID`
records in the fleet state that it is stopped or destroyed on purpose: from
then on `converge` and `check` list it as parked with the time since
(`worker:parked`, not applicable), never contact it, never make it the
canary, and it never changes an exit code. Parking refuses while agent turns
run on it (`WORKER_BUSY`) unless `--force`. `homelab resume --id
ID` marks it active and runs `converge --node ID`, which converges and
verifies it (`--allow-unmerged` is passed on to that sync). `parking.stop` and `parking.start` in `fleet.json` name commands
(an infrastructure tool, never a provider homelab calls) run with the worker
ID as their last argument. A parked worker found online on the tailnet is a
warning (`worker:parked-online`); one that comes back as a new machine goes
through `replace`.

`check` reports, for every worker it reaches, its uptime, the agent
turns under way and the time of the last agent activity, read from what T3
records (status and times, never a session's content), in its text and as
`workers` in its JSON. With `parking.idleAfterHours`, a worker with no agent
activity for longer is `worker:idle` (a warning whose remedy is to park it);
one with a turn under way never is. Only development workers without
an anchor role, inference pool membership or configured CI runners can be
parked for lack of coding activity. `parking.autoPark: true` enables this
behavior in `watch`. It defaults to off.

`usage` shows how many workers run, how many are idle and what the idle
ones cost per day. The [workload policy](worker-workloads.md) also uses
`billing.hourlyRate` and `billing.currency` to compare rentals and estimate
inference costs.

- **Replace the manager:** follow
  [replacing the manager](manager-recovery.md).
