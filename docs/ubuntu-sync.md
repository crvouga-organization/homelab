> This document was written for the fleet homelab was extracted from. Paths and
> commands were updated; some statements still describe that fleet and are being
> revised. The README is authoritative, and what a machine must offer to be a
> worker is listed only in [worker requirements](worker-requirements.md).

# Developer fleet: one manager (macOS) and stateless workers (Ubuntu)

## Release status

What is proven, and where:

| Evidence                                                                 | Where                                                                                                                                     |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| A bare Ubuntu machine bootstrapped over real SSH, then repeated          | `features/fresh-box/fresh-box.feature`, every night (each accepted release, amd64 and arm64)                                              |
| One run over several machines, one versioned report, no partial receipt  | `features/fresh-box/fleet.feature`                                                                                                        |
| Interrupted checkout, package installation and toolchain setup resumed   | `features/fresh-box/fleet.feature`                                                                                                        |
| Overlapping runs, a dropped connection, a held APT lock, no DNS, no disk | `features/fresh-box/fleet.feature`                                                                                                        |
| A failed canary stops promotion; a changed host key is never touched     | `features/fresh-box/fleet.feature`, `features/orchestration/fleet-sync.feature`                                                           |
| Offline, unapproved and replaced devices                                 | `features/orchestration/fleet-sync.feature` (the tailnet is injected)                                                                     |
| T3 route, origin policy, pairing redaction, service environment          | `features/core/t3-access.feature`                                                                                                         |
| Vault renewal and policy outcomes                                        | `features/core/worker-checks.feature`                                                                                                     |
| Beszel agent privileges, evidence, backups and the stock API             | `features/monitoring/`, and `ansible/monitoring/tests/upstream.py` against the pinned binaries (backup restored into a separate instance) |

A container has no systemd, so the fresh-box runs prove bootstrap,
interruption and fault handling, not a booted system. What only a
live fleet can show is checked by `converge` itself on every run and stays a
failed or skipped required check until it is true; nothing advances a success
receipt before then:

- the private T3 route reached from a separate tailnet client, and a paired
  conversation with a tool action (`t3:manager-endpoint`, `t3:paired-access`,
  `t3:end-to-end`);
- unattended Vault renewal under the fleet's real policy
  (`worker:vault-renewal`);
- private Beszel metrics from every worker and a scheduled off-host hub backup
  (`beszel:*`, `beszel:backup`);
- reboot and crash recovery of the T3 server on a real worker
  (`worker:t3-recovery`, `ubuntu:boot-policy`).

Reproduce the disposable runs with
`HOMELAB_TEST_FRESH_BOX=1 bun test features/fresh-box`; the VM procedure for
a full systemd guest is in [`ansible/ubuntu/tests/README.md`](../ansible/ubuntu/tests/README.md).

## One command, from the manager

```sh
homelab converge
```

`homelab converge` executes the manager-push implementation:

```text
resolve enrolled fleet
→ inspect Tailscale and verified SSH
→ bootstrap missing remote prerequisites
→ apply one approved exact revision
→ establish fresh SSH connections and check readiness
→ report every target, including offline and blocked nodes
```

Bare invocation selects every canonical Linux and macOS node. It does not mean
“this computer,” and the manager is not implicitly a deployment target. Its own
node is targeted only if explicitly declared in Fleet membership. Workers are the
Ubuntu releases the [support matrix](support-matrix.md) lists; it also says what
is refused (macOS and Windows workers, WSL2, containers) and why.
`--node ID` filters troubleshooting/rollout. `--all` is an explicit spelling of the
default. Neither flag authorizes managing arbitrary Tailscale peers.

Roster-level workspace convergence lives in `homelab repair --repair workspace`, which previews until `--apply --yes`.
The new manager report is version **2**, deliberately replacing the unshipped
local-first converge version 1 contract.

## Prerequisites and first enrollment

The manager needs Node/npm (Node `^22.13.0 || >=23.5.0`), an OpenSSH client,
a working Tailscale daemon, and Git for approved source preparation. npx cannot
execute without Node/npm. Existing shared setup remains
[`bootstrap/bootstrap.sh`](../bootstrap/bootstrap.sh); run that tracked
bootstrap on a manager without developer tools, then invoke the same command.
Do not install an unrelated fleet installer. The npm command’s help, catalog and
structured missing-enrollment result require neither Bun nor a checkout.

On first interactive use the command resolves only canonical machines through
existing SSH aliases, tests strict SSH access, and offers one enrollment
confirmation for the verified connections. The apply approval binds a fingerprint
of the selected revision, policy and connection records; changed bindings fail
with `FLEET_PLAN_STALE` before source preparation or remote mutation. It stores private overrides mode 0600. Unknown host keys are never accepted automatically. Compare fingerprints
out of band before enrolling trust. Unreachable machines remain listed; what a machine
needs to be reachable the first time (SSH with a key, a known host key, the
tailnet, or first-boot data that provides them) is listed in
[worker requirements](worker-requirements.md). No software on the manager can
bootstrap a disconnected box.

A previously configured manager uses saved connection bindings and its approved
revision. A changed Tailscale device ID is a replacement gate, even if the old
DNS name and SSH alias still resolve. Enrollment never copies host keys,
Tailscale state, provider OAuth, or another machine’s T3 environment.

Remote developer-tool prerequisites are not required: the initial SSH probe uses
POSIX facilities. Approved application sends a Git bundle of that one commit
(its files, no history; the worker checkout is shallow) and the bootstrap
script extracted from that exact commit over verified SSH. A worker that
already has the revision receives nothing, and the toolchain setup is skipped
while its inputs (`mise.toml`, the locks, `scripts/dev`) are unchanged since a
successful setup within the last day. It installs missing
Ubuntu bootstrap packages through signed APT, then uses the existing mise and
frozen dependency installer. Bootstrap APT packages use the installed Ubuntu
archive configuration, because a new machine cannot reach the HTTPS snapshot
before it has CA certificates; the baseline then pins each of them, Ansible
included, to the exact version in `ansible/ubuntu/policy.json`. The interactive manager flow can request native sudo authorization over a verified SSH terminal after the consolidated apply confirmation. It validates and installs the designated-user sudo policy; passwords are never captured or stored. Missing administrator permission, an unmanaged conflicting sudoers fragment, or unavailable terminal remains action-required. JSON and unattended runs never prompt and require existing noninteractive sudo.

## Policy, ownership and private state

- `fleet.json` and `definition.schema.json`: portable machine
  IDs, aliases, OS, singleton roles and Ubuntu release policy.
- Private manager overrides: `--config PATH`, `PERSONAL_FLEET_CONFIG`, or the
  roster in the [fleet state](state.md), using the existing roster schema.
  Preserve workspace/runtime paths, capabilities and explicit `tailscaleId`
  bindings.
- Workstation network consumers derive their inventory from the fleet
  configuration; conflicts fail rather than silently winning.
- Manager approval: the `enrollment` document in the [fleet state](state.md).
  Manager deployment lock: `~/.local/share/personal/fleet/manager/sync.lock`.
- Remote source: `~/.local/share/personal/fleet/revisions/FULL_SHA`.
  Remote lock file: `~/.local/share/personal/fleet/remote-operation.lock`, held
  with `flock` on Linux and the same descriptor through Python `fcntl` on macOS.
  An operation waits five seconds for it before it is refused, so a manager's
  look at the lock (which takes it for an instant) never refuses one.
  Never repurpose a development checkout or reset dirty worktrees.
- Fleet owns `ubuntu/`, `macos/` and `monitoring/`; mise manifests, locks and
  `scripts/dev` own developer tools. Cloud resources, DNS, Vault policy and tailnet access
  policy stay with OpenTofu and are not modified by this command.

The repository is public. Existing portable host metadata was retained during
migration; do not publish device IDs, private keys, manager-specific secrets,
credentials, backups or runtime databases. Intentional persistent policy changes
must be reviewed in Git. Emergency service restarts do not authorize permanent
untracked configuration edits.

## Preview, approval and results

```sh
homelab converge --dry-run --json
homelab converge --revision FULL_40_CHARACTER_SHA --dry-run --json
homelab converge --revision FULL_40_CHARACTER_SHA --non-interactive --json
```

Preview can query Tailscale and establish read-only SSH sessions. It never enrolls,
authenticates to a provider, installs, creates pairing material, schedules work or
writes configuration. JSON/noninteractive modes never prompt or open a browser.
`converge` applies on invocation. Use `--dry-run` to preview. Schedule
changes require `--apply --yes`. On a full converge, either flag suppresses
interactive enrollment prompts.

Select one full lowercase commit SHA. Approval is saved on the manager and
retained throughout the run. New package versions do not silently replace saved
approval. Promote a reviewed release with the explicit `--revision SHA` invocation.
Use `homelab@VERSION converge ...` for automation; unversioned npx
is convenience, not a reproducibility guarantee. Dirty review artifacts have no
automatically approved source SHA.

Version 2 JSON contains `execution: manager-push`, desired revision, per-node
reachability, applied revision (null when not verified), checks, durations,
candidate count and the private dashboard URL when the enrolled hub resolves.
An absent applied revision is not “unchanged.” Every required skip/failure keeps
readiness incomplete. Exit 0 means the requested read-only inspection or required
checks passed; 1 means incomplete/action-required/failed; 2 means invalid usage or
refused configuration. JSON is one document on stdout, with no child process logs.

These are distinct facts: configuration applied; local services healthy; fresh
manager connection verified; authenticated IDE/T3 tool execution verified.
Neither an HTTP 200 nor a successful installer establishes the last fact.

## Machine policy by platform

Every machine-level setting is declared in Ansible using only `ansible.builtin`
modules, applied by `node-converge` after source bootstrap, and then measured
independently. Bespoke TypeScript remains only where a native CLI or API has no
declarative owner: T3 service lifecycle and Beszel enrollment tokens.

| Policy                      | Workers (Ubuntu 26.04 or 24.04, stateless)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Manager (macOS, singleton)                                                                                                          |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Never sleep                 | systemd sleep targets masked; logind lid/idle policy; GNOME power plugin set to `nothing` where its schema is installed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | never sleeps on AC power (`pmset -c sleep 0`, `macos/manager.yml`, verified as `manager:power`); battery sleep is left to the human |
| No automatic logout or lock | designated-user lingering; GNOME `lock-enabled false`, `idle-delay 0` where its schemas are installed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | not managed (the human uses it)                                                                                                     |
| Always-on services          | systemd retries ssh, tailscaled, docker and beszel-agent after 5 seconds, backing off to 60 seconds over four steps and continuing indefinitely                                                                                                                                                                                                                                                                                                                                                                                                                                                                | singleton services under launchd and Docker Desktop (see the last row)                                                              |
| T3 health and connection    | `converge` and `check --workers` require `worker:t3-health` (local API answers), `t3:manager-endpoint` (manager HTTPS over Tailscale) and `t3:paired-access` (manager T3 link reachable)                                                                                                                                                                                                                                                                                                                                                                                                                       | the human's T3 desktop holds the links to every worker (`t3:paired-access`)                                                         |
| Memory safety               | `systemd-oomd` (swap 90%; no aggregate agent PSI kills); `user.slice` `MemoryMax=90%`; T3 reserves memory and CPU/I/O weight in its service; each `t3code-*.scope` agent `MemoryMax=30%`, `OOMPolicy=continue`, `IOAccounting=yes`; zram at priority 100 (25% of memory up to 8 GiB), with disk swap retained for overflow; the pressure monitor reports stalls and requests settled-worktree cleanup                                                                                                                                                                                                          | not managed                                                                                                                         |
| Disk safety                 | `personal-fleet-disk-guard` kills only the top user-cgroup writer below 3 GiB free, never deletes files; hourly (every 15 minutes with `storage.disposable`) `personal-fleet-disk-gc.timer` deletes git-ignored build output (`node_modules`, `.cache`, `dist`, ...) in checkouts idle 7d (12h under 15 GiB free) with no process inside, plus unused Docker images and build cache, never source, worktrees or volumes; journal 1G; `/tmp` 25% of RAM, aged 2d hourly, a measured write probe (`TMP_QUOTA_EXHAUSTED`), and T3 agents use disk-backed `/var/tmp` (`TMPDIR`, aged 14d); Docker log rotation     | not managed                                                                                                                         |
| Tailscale                   | pinned APT package, `tailscaled` enabled, native login required                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Tailscale app, human login                                                                                                          |
| Dashboard agent             | pinned native binary, hardened `beszel-agent` systemd unit as user `beszel`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | not installed                                                                                                                       |
| Credential renewal          | user timer `personal-worker-auth` renews the node's own Vault token every 10min; `personal-worker-github` signs it in to GitHub from the stored token ([GitHub](github.md))                                                                                                                                                                                                                                                                                                                                                                                                                                    | the human's own Vault and GitHub sessions                                                                                           |
| Noninteractive sudo         | validated `/etc/sudoers.d/personal-fleet-USER`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | only `pmset -c`, granted once by `manager-privilege.yml` (`-K`)                                                                     |
| T3 worker app               | the verified server as the lingering user unit `t3code-headless.service` is the only T3 process, started at boot with no session waited for and `Restart=always`; `personal-worker-recovery` runs a copy of `t3-health.sh` installed in `/usr/local/lib/personal-fleet` every minute: it reports a conflicting upstream `t3code.service`, starts a stopped managed service after `reset-failed`, restarts a managed service whose local API missed three checks, and restarts one on another release than the installed one or with a deferred policy restart once it runs no agent turn; administrator policy | not a worker                                                                                                                        |
| Singleton services          | never; clients of the manager's services only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | every singleton runs here: Beszel hub (`ansible/monitoring`)                                                                        |

Under sustained memory, I/O or agent CPU pressure the guard starts the same worktree reaper
as the five-minute timer. The reaper reads the local T3 thread and run
projections, including deleted threads. Every thread sharing a worktree must
have been settled or deleted for at least 30 minutes, or 10 minutes under
sustained pressure. Each run targets at most 256 processes. The reaper signals
individual processes that were already running there before settlement and
checks ownership again before escalating to SIGKILL. It skips provider daemons
and leaves processes running when it cannot establish ownership.

A session over SSH gets as much memory and swap as all agents together, and
so does Docker: its engine, its containers and its builds share
`user-docker.slice`. At that limit the kernel ends a process of the job.
Without it a runaway job would first fill all memory and swap, and slow
everything else down for as long. The system services keep 512 MiB of memory
while other work gives some back. SSH and Tailscale each claim 128 MiB of it.

One container gets at most 70% of the memory
(`resourceSafety.containerMemoryMax`), so it meets its own limit before it
takes the memory of the others. A limit given with `docker run --memory`
stays. A build has no limit of its own. The engine keeps 256 MiB
(`dockerReservedMiB`): a job that fills the slice would otherwise push out the
engine's program as fast as the engine reads it in again, and stall it for
minutes before the kernel ends the job.

Converge adds the slice to `/etc/docker/daemon.json` as `cgroup-parent`, unless
the file names another one, and leaves the other settings there alone. A build
runs beside the engine, so the engine is in the slice too. It moves there when
it starts. Converge restarts it for that once, when it runs no container and
no build.

The pressure service has read-only access to cgroups. It samples host memory
and I/O stalls and the agent slice's CPU stalls. Sustained pressure sets a
marker for T3 recovery and logs the largest memory consumer. It cannot stop
a workload. The disk guard and systemd-oomd remain separate.

The same service decides whom the kernel ends when memory runs out, by the
`oom_score_adj` of a process. T3 has 100 and its agents have 300. SSH,
Tailscale and the Docker engine have -1000, so that they always stay, and what
they start inherits that. Within five seconds the service gives a job from
SSH, a container and a build the 300 of an agent
(`resourceSafety.jobOomScoreAdjust`). Another score a process outside Docker
was given stays.

The same service slows a warm worker down, only as far as its cooling needs.
Every five seconds each sensor allows a share of full speed, and the lowest
counts:

| Sensor            | Full speed up to | Half way | Slowest from |
| ----------------- | ---------------- | -------- | ------------ |
| CPU               | 60 °C            | 65 °C    | 70 °C        |
| NVMe drives       | 55 °C            | 60 °C    | 65 °C        |
| Memory modules    | 60 °C            | 65 °C    | 70 °C        |
| Fans of a Mac (1) | lowest speed     | half way | full speed   |

(1) Linux gets no CPU temperature from a Mac, but Apple's controller does and
sets the fans by it.

The slowest is 12%. A worker reaches it within 90 seconds and needs about seven
minutes back to full speed, so its temperature settles instead of swinging.
`resourceSafety.pressureGuard.cooling` in `ansible/ubuntu/policy.json` holds
these values. A worker that stays at the slowest while it has little to do
needs better cooling, not another value.

The clock goes down first, to 75% of its declared ceiling. That reaches every
job on the worker, also those of SSH, containers and CI, and none has to stop
for it. Its floor keeps SSH, T3 and repairs quick. Whatever is still missing
all agents together give up by using fewer CPUs: at 65 °C the clock is at 75%
and agents get 74% of the CPUs. That limit moves in steps of 15 points or more.
A machine whose clock homelab does not set, such as a virtual one, slows its
agents only. A sensor that disappears never makes a warm worker faster.

All agents together get at most 25% of the CPUs after 30 seconds of host memory
or I/O full stalls at 20% or agent CPU full stalls at 50%, and until a minute
has passed without them. The guard ignores agent CPU stalls while it limits
agents, because the limit itself can cause them. On a machine that shows neither
a CPU temperature nor the speed of a Mac's fans, agents that use 65% of all CPUs
for 30 seconds get the same limit until they need less than 15%.

`/run/personal-fleet-pressure-guard/clock` holds the percentage of the clock's
ceiling and `target` that of the CPUs for agents. A worker at full speed has
neither file. The clock is set through `homelab-quiet-cpu.py`, which owns it
([quiet operation](quiet-operation.md)). For agents the guard asks
`personal-fleet-agent-cooling.service` to update only the live `cpu.max` of
`app-t3code-agents.slice`. This oneshot preserves the period and any lower
quota. It leaves systemd `CPUQuota` settings alone. Stopping the guard gives
the clock its ceiling back, and agents their previous budget if the same slice
still holds the guard's value.

The worker's designated `user@<uid>.service`, and agent and thread slices, use `ManagedOOMMemoryPressure=auto`: reclaim at
`MemoryHigh` is throttling, not evidence that a whole session must die.
This overrides Ubuntu's vendor pressure killer on that user service as well
as the former nested slice policy. The combined agents begin reclaim at 72% of
worker RAM and have a hard cap of 80%. Each thread slice uses 70% and 78%
respectively. Both share an 8 GiB swap budget with their ancestor `app.slice`,
whose memory thresholds are 80% and 85%. Host-wide pressure or exhausted swap can still stop a workload.

Converge migrates the existing slice drop-ins and removes persistent and
runtime `systemctl set-property` overrides for the declared agent slice
properties, including pressure mode and its old threshold, on both aggregate
and existing thread slices. It clears swap-cap overrides on `app.slice`
and watches for the aggregate memory and parent task overrides that T3 writes
when its server starts or its memory budget changes. The watcher starts
after the user manager so it watches the mounted runtime directory even
after a reboot. It removes those runtime overrides as the worker user and
reloads the user manager.
Converge also removes the task cap and any memory, swap, `CPUQuota` and
`AllowedCPUs` limit that `set-property` left on `app-t3code.slice`, on the
designated user's `user-<uid>.slice` and `user@<uid>.service`, and on
`user.slice`, and a `CPUWeight`, `IOWeight` or `MemoryLow` set there, on
`system.slice` or on `session.slice` (a stale `TasksMax` there rejects forks for the whole login; a
stale memory or CPU limit makes the worker reclaim or queue with room to
spare). `AGENT_LIMIT_OVERRIDDEN` names the property, its value and its file. It writes the declared per-user task cap
in `user-.slice.d` and removes the `system.control` task cap, which would
otherwise outrank that drop-in and return on the next `set-property`.
Reloading applies the cap to the running slice. It removes pressure-property
overrides for the designated worker user service from system.control.
Reloading the user manager applies the policy to the active user service and
slices without restarting T3 or agents. Overrides on unrelated units are
preserved. Custom higher-priority drop-ins and ancestor policies remain
administrator-owned: inspect them if pressure kills persist.
`ubuntu:resource-safety` refuses an aggregate slice still using pressure
killing, and an aggregate slice, per-server slice, `app-t3code.slice` or
per-user slice whose task or memory cap is below the policy.
`worker:pressure-events` reports recent systemd-oomd agent kills
separately from historical pressure-guard interventions.

The disposable VM checks this migration with active slices and both forms
of override, verifies the session PID survives, then checks a repeat apply
is unchanged. Concurrent compilation and tests share a session with paced
reclaim targeting 75% local full PSI; the observed pressure depends on the
guest and storage. A separate runaway allocation
must trigger the kernel's per-agent OOM cap while its supervising session,
a quiet session, T3 and SSH survive (`ansible/ubuntu/tests/vm.py`).

Credential sync is deliberately indirect: no secret is copied between machines.
Each worker has a Vault token of its own, kept in a document of its own,
`<mount>/<project>/workers/<id>` (fields `token` and `accessor`; `<project>`
is the first segment of `secrets.document`). The manager issues it
with `homelab replace --id ID --apply --yes`: a periodic orphan
token under the policy `fleet-worker-<id>`, which reads the fleet's shared
document and the worker's own document and nothing else, so one worker's
token cannot read another's (`features/fleet-sync/worker-credentials.feature`
proves it against a Vault development server). The manager's own login needs
to write policies, create tokens and write the mount.

`homelab converge` delivers each node's token over SSH stdin (never as an
argument) whenever that node has no working Vault session. A password login with
the fleet's shared Vault user on the worker's own terminal happens only with
`converge --vault-password-login`. Without a token the node reports
`VAULT_LOGIN_REQUIRED` and cannot read its secrets. A node
Vault does not answer reports `VAULT_UNREACHABLE` instead and is given no
token and no prompt: neither would log it in.
`homelab retire --id ID --apply --yes` revokes a worker's token by
its accessor and removes its document and policy. `homelab rename` issues the
worker a token under its new id, and revokes the old one the same way only
after the worker itself answered with the new token's accessor.

From then on the node's `personal-worker-auth` timer renews that token and its
`personal-worker-github` timer keeps its GitHub sign-in current
([GitHub](github.md)). T3 Code manages agent sign-in. See [Authentication and accounts](authentication.md).

## Ubuntu and remote-work safety

The accepted releases are named once, in `ansible/ubuntu/policy.json`, and
listed in the [support matrix](support-matrix.md). Other releases receive
`UBUNTU_BASELINE_MISMATCH`, and WSL2 and containers
`WORKER_ENVIRONMENT_UNSUPPORTED`; there is no automatic release upgrade or
package downgrade. Package pins are minimums: see the
[worker contract](worker-contract.md#package-pins-and-security-updates). Fleet audits release, packages, service state and dpkg
consistency, declares snapshot sources for managed transactions, and pins its
selected APT packages. Unrelated applications and package sources are preserved.

Power policy masks sleep/hibernate targets and declares logind sleep/lid defaults.
On a physical worker it also sets the recognized restore-after-AC-loss
firmware setting when the firmware exposes one (`powerLossRecovery` in
`ansible/ubuntu/policy.json`, applied by `tasks/power.yml`). The firmware
applies the value at the next boot; the play never reboots. Where the firmware
exposes none, [test it once](operations.md#test-that-a-worker-comes-back-after-an-outage).
A virtual machine is left to its provider. GRUB starts an older kernel when the newest
[does not come up](operations.md#a-kernel-update-that-does-not-start), and a
worker boots to SSH without
[a disk that cannot be mounted](operations.md#a-disk-that-cannot-be-mounted).
GNOME lock/idle changes apply to the designated user only. Effective running
session/logind behavior still needs a maintenance/reboot acceptance check; writing
a file does not prove logout/reboot survival. The sudoers fragment is validated
with visudo before installation; this user and its agents can administer the
machine.

SSH changes validate the complete configuration before reload and restore the
previous fragments on validation failure. sshd takes keys only and refuses
root (`10-personal-fleet-exposure.conf`, which sorts before an image's own
fragments; `SSH_HARDENING_OVERRIDDEN` when `sshd -T` still shows otherwise).
Existing listeners and socket activation are preserved; unmanaged fragments
require review. The manager makes a **new** strict SSH connection after apply.

### Exposure

Every worker, with a public address or without one, admits inbound traffic
only over loopback and the tailnet (`ansible/ubuntu/tasks/firewall.yml`, the
`inet personal_fleet` nftables table, loaded at boot by
`personal-fleet-firewall.service`). Open beyond it: tailscaled's UDP port,
DHCP replies, ICMP, what the exposure policy opens, and
[SSH from private networks while Tailscale is down](operations.md#reach-a-worker-while-tailscale-is-down).
Where Docker is
installed, a published container port is dropped from outside the tailnet
before Docker's own chains see it. Docker's and Tailscale's tables are left to
their owners.

The policy is `exposure` in `fleet.json`, fleet-wide under `worker` and per
worker beside `network`; a field a worker names replaces the fleet-wide one:

```json
"exposure": {
  "publicSsh": false,
  "publicPorts": [{ "protocol": "udp", "port": 51820 }],
  "tailnetOnlyPorts": [{ "protocol": "tcp", "port": 8080 }],
  "otherListeners": "warn"
}
```

`publicSsh` is break-glass access: SSH stays open beyond the tailnet.
Without it the public SSH port closes only when the session running the sync
arrived over the tailnet, after the tailnet path answers a new probe and sshd
a new connection on the tailnet address; a failed verification restores the
previous rules (`FIREWALL_TAILNET_UNVERIFIED`). A session from a public
address, a tailnet that is not up, or a run without a session that finds the
port open keeps it open, and `worker:exposure` reports
`WORKER_PUBLIC_SSH_UNDECLARED` until the manager's SSH alias names the
worker's tailnet name.

`tailnetOnlyPorts` is for a service that cannot bind one address and listens
on every address or not at all. It opens
nothing: the rules already drop the port from outside the tailnet. Each port
gets a rule of its own, marked `tailnet-only`, that drops it for everything
loopback and the tailnet did not accept, the container bridges included, and
that `worker:exposure` reads back from the loaded table. The rule stands
after what the fleet itself needs (tailscaled, DHCP, the SSH port while it
stays open), so naming one of those closes nothing the manager relies on. A
port in both `publicPorts` and `tailnetOnlyPorts` is refused when `fleet.json`
is read, also when one list is the worker's and the other fleet-wide.

`worker:exposure` (on the worker) lists listening sockets and fails on one
bound beyond loopback and the tailnet outside the allow-list (sshd, tailscaled,
the system's DHCP and name-resolution listeners, `publicPorts`), naming the
port and its unit. A fleet service there always fails; anything else warns or
fails by `otherListeners`. What an agent started, such as a development
server, is named apart (`WORKER_AGENT_LISTENER_UNRESTRICTED`, by the
`t3code-<agent>-<id>.scope` T3 starts each agent in), with its own remedy: it
is no fault of a fleet unit and converge does not change it. Nothing the
fleet declares keeps an agent from binding every address; the firewall admits
such a listener only over the tailnet. A listener on a port of
`tailnetOnlyPorts`, whoever started it, passes only while the loaded table
holds the `tailnet-only` rule for that port, and is named in the summary;
without the rule it fails as `WORKER_TAILNET_ONLY_RULE_MISSING`, whatever
`otherListeners` says, until converge has loaded it. The T3
server counts as a fleet service in `t3code-headless.service`. It serves on
127.0.0.1 only: the unit starts it with `--host 127.0.0.1`.
`worker:public-reachability` (from the manager, in `check --workers`)
tries the SSH, T3 and monitoring ports on the public address Tailscale knows
for the worker; it never blocks readiness, because the manager may share the
worker's network. Both are not applicable without an address outside the
tailnet. Closing the public path on a machine with two interfaces still needs
the disposable VM or a real machine to prove.

The manager is the only configuration coordinator. In a fleet with an anchor
the schedule is the anchor's and `enable` is refused: see
[following releases](topology.md#following-releases). No per-node pull timer is
installed. Manager schedule controls use the existing platform adapter:

```sh
homelab converge --schedule status --json
homelab converge --schedule enable --revision FULL_40_CHARACTER_SHA --apply --yes
homelab converge --schedule pause --apply --yes
homelab converge --schedule resume --revision FULL_40_CHARACTER_SHA --apply --yes
homelab converge --schedule disable --apply --yes
```

These are manager setup/maintenance operations, not per-node commands. Enable
and resume install the exact published CLI version in the managed manager
runtime and start the job in the project that holds `fleet.json`, so each run
follows that project's homelab pin. The interval is `manager.schedule.syncMinutes`,
or 30 minutes. They refuse dirty artifacts and a directory that holds no
`fleet.json`. Pause/disable remove only the manager schedule. Update the
project's pin and run converge once; the next scheduled run follows it.
A scheduled run also reboots a worker whose installed updates are waiting,
and only while that worker runs no agent turn. A run that finds another
sync already going exits without changing anything (`FLEET_SCHEDULE_OVERLAP`).
Linux user scheduling requires lingering; macOS uses
the existing LaunchAgent and requires a user session. Unattended manager boot
acceptance and log-retention configuration remain gates. No node pull scheduler
is installed or necessary.

A deploy restarts T3 once. `t3-policy.yml` leaves the
restart to `t3-headless.yml` while the unit still names another release, so
the old release is not started before the new one; every restart that a play
makes is logged to the worker's journal (`journalctl -t homelab-t3`)
with its reason. Timer units are reloaded only when their unit files changed.

Sync never reboots a box and never ends a running agent turn. A worker's T3
that must restart for a new provider policy or release is restarted only while
it runs no agent turn; otherwise the restart is pending
(`T3_POLICY_RESTART_PENDING`, `T3_RESTART_PENDING`) and the recovery timer
applies it at the first idle check, or at its deadline (below), which does
end the turns still running. Explicit
maintenance reboot/reconnect orchestration remains an acceptance gate. Kernel,
driver, firmware, hardware and power failures are outside any “never freezes”
promise. Inspect disk/inodes, swap/memory pressure, `systemctl --failed`, and prior
boot journal evidence locally; sanitize it before sharing. Do not enable automatic
reboot-on-pressure or kill active work to obtain a green report.

T3's supported administrator policy at `/etc/t3code/policy.json`
disables independent updates and turns linked environments on. It names no
provider: T3 manages its own. Fleet does not edit the live settings database.
Native `t3 policy check` validates before installation, and `t3 policy show`
compares staged policy with the running server. A staged policy the running
server has not loaded restarts the T3 server in the same sync;
`T3_POLICY_RESTART_FAILED` means it still did not load afterwards.
Unrelated administrator policy is a conflict requiring a reviewed merge.

## Agents on every node

Coding agents are not homelab's: T3 Code installs, updates and signs in each
one on the machine it runs on, and homelab pins no agent CLI.

**Ansible applies, TypeScript measures.** On a worker the T3 lifecycle is
declared in playbooks: `t3-policy.yml` stages the managed policy and restarts
a running T3 that has not loaded it, `t3-headless.yml` installs the verified
server, retires the desktop app a worker ran before and starts the server, and `t3-route.yml` publishes the
private tailnet route when port 443 has no owner. Tailscale keeps a route
under the name the machine had when it was published, so after a tailnet name
changed the same route is published again for the current one, at the next
converge or pull. The old entry stays in `tailscale serve status`; nothing
reaches it. The TypeScript around them
only refuses conflicts and reports what it observes afterwards. Each sync also
prunes old revision checkouts on the worker, keeping two: the new one and the
one T3 launches from, or the most recent other when they are the same.

Full sync immediately restarts a worker's T3 server to load updated policy or
a new release, even during an agent turn. The recovery timer still
applies its idle and deadline policy between syncs. The manager finishes
before the workers start. `--dry-run` previews.

### Checkout project actions

`bash bootstrap/project-action.sh converge` warms the shared toolchain
and passes the current checkout HEAD as the exact revision to the existing approval
flow. Extra arguments such as `--dry-run` are forwarded. The manager can bundle
committed objects from this canonical local repository, including unpublished
commits; dirty working files are never transferred. Review and commit desired
changes before approving deployment. The Ubuntu baseline now owns the native
Docker engine, Compose and Buildx on every enrolled Linux workstation, preserving
third-party engine ownership conflicts and existing running workloads. Workstation
launcher/link convergence is part of the node apply, with credentials still checked
separately. A dependency receipt proves frozen installation inputs only.

### Disk GC

Every node runs the same collector, `ansible/ubuntu/disk-gc.py`, with the
values of `resourceSafety` in `ansible/ubuntu/policy.json`: a worker as
`personal-fleet-disk-gc.timer` (as root, acting as the development user where
it touches the user's files), the manager as the launchd job
`dev.homelab.disk-gc` that `ansible/macos/manager.yml` installs (as the user,
from a copy outside every revision; macOS has no `/proc`, so `lsof` names the
directories processes run in, and a run that cannot list them removes nothing
a process could be using). On the manager it also trims `~/Library/Caches`,
and its pressure mode starts where `manager:disk` warns
(`disk.warnFreeMiB` in `ansible/macos/policy.json`).

On workers the collector recognizes Bun’s native-package extraction layout under
the host temporary directories. It requires the nonce and package-name suffix,
a matching package manifest and an executable ELF file. Recent, open, mounted,
linked or foreign-owned entries are kept. The GC report includes the reclaimed
space in `categoriesMiB.package_staging`. Its `pnpmStores` field records the
native prune result for each store generation, including generations for which
no compatible installed pnpm was found.

It limits Docker build cache to a share of the root disk. Under pressure it
also prunes unused images, build cache and anonymous dangling volumes. It
trims older children of the development user's cache directories, excluding
the fleet, mise and package stores. pnpm, npm, Bun and uv prune their own
stores when over budget or under pressure. Bun's and npm's commands empty the
whole cache, so under budget they run only when free space or inodes are low,
not when the disk is merely above `storage.targetUsedPercent`. `mise prune --configs` forgets
the records of deleted projects and preserves installed tools, including any harness
installation still awaiting handoff. It runs outside the service's private `/tmp` and
`/var/tmp`: from there mise would find no project of the machine's own and forget that it
trusts them. GC keeps two homelab checkouts under
`revisions/` and `manager-runs/` (`diskGcCheckoutsKept`): the one
`fleet/current` points at and the most recently used other, never one a
process runs in. Of the T3 releases under `~/.local/share/personal/tools`,
each about 650 MB with its archive, it keeps the two installed last
(`diskGcReleasesKept`), the one a running program comes from and the one
`t3-release.json`, the T3 service or its launcher names
(`diskGcReleaseRecords`). When running programs or one of these files can't be
read, every release stays. The desktop apps under `~/Applications/homelab` on
the manager are not touched. Entries of `~/.t3/scratch` nothing was written in for 24
hours go (`diskGcExpireHours`). Whole agent scratch directories in the host
`/var/tmp` (`verify-run-*` and agent session scratchpads under
`claude-<uid>/`; `diskGcScratch`) go once nothing in them was written for
24 hours, never one a process uses; the rest of `/var/tmp` keeps its
`varTmpAge`. Idle worktrees qualify sooner under pressure
and Git still verifies that their work is saved. The final journal event
reports reclaimed MiB by category, and the run leaves a report
(`diskGcReport` on a worker, `diskGc.report` on the manager) that
`ubuntu:disk-gc` and `manager:disk-gc` read: the last run, what it reclaimed
by category, and what the worktrees, the package stores and the tool installs
hold, with the share that is hardlinked. Counting that reads the size of every
file, over a minute's work for millions of them. So it happens once a day, for
at most 15 minutes, and stops when other work waits for the drive; until a
count is complete, the report keeps the one before. Both checks warn
`WORKTREE_OVERSIZED` when one worktree holds a quarter of its disk
(`diskGcWorktreeWarnPercent`), without its name.

On workers the timer also expires old files in recognized Jest, Node compile,
Metro and tsx caches under the host `/var/tmp`. The process checks open files,
working directories and memory mappings before the development user removes
files. The usual idle period shortens under disk pressure. When mise’s cache
exceeds `diskGcMiseCacheMiB` or the disk is under pressure, mise prunes
its own cache using that idle period. The report records these passes under
`host_temp` and `mise_cache`.

`storage.disposable` in `fleet.json` chooses the policy of every node, workers
and manager:

| What                                     | Default (`false`)                                    | Disposable (`true`, `diskGcDisposable`)                                                                                        |
| ---------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Runs                                     | hourly                                               | every 15 minutes                                                                                                               |
| Agent worktree removed after             | 30 days idle (`diskGcWorktreeIdleDays`)              | 6 hours idle                                                                                                                   |
| Uncommitted, untracked or unpushed work  | keeps the worktree                                   | keeps it only until the WIP guard saved it to a recovery ref after the worktree's last change                                  |
| Branch deleted on its remote, or merged  | no effect                                            | the worktree goes at once, whatever its age (deleted: every commit was on the remote branch; merged: work was committed on it) |
| Ignored build output of an idle checkout | after 7 days (`diskGcIdleDays`)                      | after 6 hours                                                                                                                  |
| Unused Docker images and build cache     | older than 168 hours; build cache kept to 5% of disk | all of it, every run                                                                                                           |
| Pressure mode                            | below the `diskGcPressure` threshold of the disk     | also above `storage.targetUsedPercent` effective disk use (default 60%, excluding reserved blocks from available capacity)     |

A worktree a process runs in is kept by both, and so is its branch: only the
worktree goes. A pull request closed without its branch being deleted is not
detected; the worktree goes once it is idle and its work is saved. The same
holds for every worktree of a repository whose fetch failed or was refused for
lack of space: whether its branch is done with is unknown.

### Shared package stores

Installs link packages from one store per machine instead of copying them:
the global mise configuration (`[env]` in `mise.toml`) sets pnpm's
`store-dir` to `~/.local/share/pnpm/store` with `package-import-method=auto`
(hardlinks on ext4, clones on APFS) and `prefer-offline`, so installing into
a new worktree takes what the store holds without a download; Bun keeps one
cache at `~/.bun/install/cache` and links from it by default (hardlinks on
Linux, clonefile on macOS). npm cannot link, so it is left alone. Hardlinks
cannot cross filesystems: `ubuntu:disk-gc` and `manager:disk-gc` warn
`PACKAGE_STORE_OTHER_FILESYSTEM` when a store and the worktrees are on
different ones.

Homelab's own packages on a worker come from a cache of their own,
`~/.local/share/personal/fleet/packages`, which each bootstrap fills anew. Bun
does not look again at what its cache holds: a file that a power cut emptied
there would go into every later checkout.

Turborepo keeps one cache per machine too: `TURBO_CACHE_DIR` is
`~/.cache/turbo` instead of `.turbo/cache` in each checkout, so a build, test
or type check that another worktree of the same repository already ran with
the same inputs is replayed from it instead of run again. Entries are keyed by
the hash of a task's inputs, so sharing never replays a different task. The
variable outranks a project's own `cacheDir` in `turbo.json`; a project that
needs its own cache sets `TURBO_CACHE_DIR` in its `mise.toml`. The disk GC removes the oldest entries above
`diskGcCacheCapsMiB` (16 GiB).

### Manager keychain

When a worker starts a sync and the macOS login keychain requires interaction,
the Git and GitHub checks fail with `GITHUB_KEYCHAIN_INACCESSIBLE`. A
configured helper without a usable credential reports
`GIT_CREDENTIAL_UNAVAILABLE`.

For a worker-initiated sync with the manager's desktop credentials, first run
`homelab converge --schedule enable --apply --yes` in the signed-in manager
session with the desired release. Confirm its scheduled run can read the fleet
state and passes both the GitHub principal and Git credential checks. From a
worker with verified SSH access, trigger that same manager-owned job:

```sh
ssh -o BatchMode=yes -o StrictHostKeyChecking=yes "$manager" \
  'launchctl kickstart "gui/$(id -u)/personal-fleet-sync"'
```

Here `manager` names the enrolled manager account and tailnet address.
`kickstart` starts the job asynchronously. Check the new run's timestamp,
revision and result with `homelab converge --schedule status`. The schedule
uses its installed revision and options. Keep the manager desktop signed in.

### Native Tailscale SSH

Set `nativeSsh` to true for a fleet with an open-source macOS tailscaled
manager, passwordless authorization for changing its Tailscale preferences,
and explicit tailnet SSH accept rules in both directions. Enroll with ordinary
verified OpenSSH first. The first adoption checks the existing account and
host key in each direction, then verifies port 22 with SSH authentication
methods disabled so only native tailnet authorization can succeed. A worker
arms a local rollback timer during adoption. Each sync repeats the checks.

### Shared Codex providers and shell tool memory

A Codex app-server can serve many T3 threads. Its 1 GiB reserve protects its
working memory. The combined agent slice limits memory and swap for both
providers and shell tools.

The T3 unit sets `BASH_ENV` to
`/usr/local/lib/personal-fleet-agent-tool/agent-tool.bash`. Each noninteractive
agent Bash command starts in its own `homelab-tool-*.scope` for cancellation,
accounting and a CPU share. Nested shells stay in that scope. Terminals and
shells outside the agent slice run unchanged.

Tools have no individual `MemoryHigh` or `MemoryMax`. Converge lifts the old
memory cap from running tool scopes without restarting them. Each tool still
has a 512 MiB swap limit and `OOMPolicy=stop`. A large build can exhaust the
shared budget and affect other work. If a scope cannot be created, the
wrapper reports `AGENT_TOOL_REFUSED` and exits with status 75.

Recognized test and build commands first pass [worker job admission](#worker-job-admission).
During sustained pressure, new managed shell tools
default Cargo, CMake, Turbo, Rayon and Go to two parallel jobs or threads.
Explicit environment settings win. These hints cannot limit unrelated tools
or coordinate simultaneous starts across projects. Older
scripts can still run `homelab-heavy [--memory large] COMMAND`. It executes
the command directly. Existing processes retain their environment until they
exit.

Agents, tools and detached jobs can use every idle CPU. Under contention
the T3 server, SSH and Tailscale have a CPU weight of 1000 and all agents
together have `agentSlice.weight` (50). Each agent, tool and detached job
has an equal weight within that slice.

The reclaim line of an agent scope follows the size of the worker: the last
tier of `agentMemoryHighTiers` the worker's memory reaches (22% below 24 GiB,
25% from 24 GiB, 28% from 48 GiB). A full development stack and a mobile
bundler in one Claude scope next to shared Codex jobs reclaimed constantly
under 22% of a 64 GB worker, with memory available and nothing killed. The
hard cap (30%) and the swap cap (2 GiB) are the same on every worker, so a
larger line only shortens the stretch where reclaim throttles a scope. The
drop-in, the sized line and the scopes the user manager is running are
checked by `homelab check --workers` (`AGENT_LIMIT_OVERRIDDEN` names the scope,
the property and the measured value), so a scope created before a converge
or still under a local override shows until it is replaced.

**Local overrides of agent scope limits.** A drop-in a person put under
`~/.config/systemd/user/t3code-.scope.d/` or
`/etc/systemd/user/t3code-.scope.d/` (a `MemoryHigh=` trial, say) outranks the
managed `60-personal-fleet.conf` when it sorts later and keeps the old line
after converge. To move to the declared line, delete the drop-in and run
`systemctl --user daemon-reload`, then `homelab converge`; a scope that is
already running takes the new line at the reload. `converge` itself removes
the runtime `set-property` overrides (`50-MemoryHigh.conf`,
`50-MemoryMax.conf`, `50-MemorySwapMax.conf` under `user.control`) of agent
scopes, slices and the shared provider scope. To change the line for every
worker of a size, change `agentMemoryHighTiers` in
`ansible/ubuntu/policy.json` and keep each percentage below `agentMemoryMax`.

A tool that is killed for memory is reported to the
agent, which reads one of these lines on its stderr, and the kill is recorded in
`~/.local/state/personal/agent-oom.ndjson` (time, program name and outcome, never the
arguments):

- `AGENT_TOOL_OOM_KILLED`: the scope recorded a kernel OOM kill. The line
  names the tool. Start fewer
  parallel jobs (`TURBO_CONCURRENCY`, `gradle --max-workers`, `bun test --concurrency`)
  and run it again.
- `AGENT_TOOL_KILLED`: the tool ended with SIGKILL or status 137 without
  evidence of an OOM kill. The scope may already have been collected.

### Worker cleanup

The five-minute worktree timer also starts `personal-fleet-worker-sweep.service`.
The pressure guard requests both services after 30 seconds at 50% full memory,
I/O or agent CPU stalls, at most once every two minutes. The sweep uses the
shorter ages while that marker exists or when free disk or inodes fall below
the worker GC thresholds. The regular collector still handles Docker, package
stores, nested build output and the disposable fleet recovery policy.

| Worker sweep target                                          | Normal idle age | Under pressure |
| ------------------------------------------------------------ | --------------- | -------------- |
| Unopened Git `tmp_pack_*` files                              | 1 hour          | 20 minutes     |
| Bun Chrome profiles, verification and Claude session scratch | 6 hours         | 2 hours        |
| Ignored top-level dependency and build caches                | 24 hours        | 4 hours        |
| Clean T3 worktrees with remote-reachable HEAD                | 72 hours        | 12 hours       |

The sweep checks working directories, executables, file descriptors, mapped
files and Chrome profile arguments before dropping privileges to the worker
account. If inspection fails it leaves everything alone. The snapshot can
race a new open. An open temporary pack protects the entire store. An open
completed pack alone does not. Both `/tmp` and `/var/tmp` qualify for named
scratch under `diskGcScratch` and numeric `bun-chrome-PID-N` profiles with a
Default directory and no surviving owner PID. The sweep also recognizes
hidden Bun profiles named with a dot, 16 lowercase hex digits, a hyphen,
8 lowercase hex digits and `.bun-chrome`. It accepts an empty directory,
a profile with `Local State` and `Default`, or a leftover `Default` directory
with both code and GPU caches. It preserves bookmarks, downloads and profiles
with live or unrecognized browser locks. Generic `tmp.*` directories follow
the operating system's aging policy.

Only the worker sweep can look past stale search and editor lock files
when expiring temporary packs. Known markers must be unopened and at least
12 hours old. For `gc.pid` the recorded process must also be gone, and a
different hostname requires a local block device. The sweep leaves these
markers intact. Git locks such as `index.lock`, unknown locks and Git
operations still protect the store. Checkout removal keeps all lock checks.
Before all this the regular collector removes
[the locks a power loss left behind](worker-contract.md#package-pins-and-security-updates).

T3 cleanup requires old terminal evidence for every owner. Cache cleanup
covers ignored `node_modules`, `.turbo`, `.next`, `.vite` and `.parcel-cache`
in linked T3 and Claude worktrees. Claude has no T3 settlement evidence,
so the sweep leaves its worktrees registered and uses age and process evidence
only for those rebuildable caches. Keep personal data outside generated
directories. The sweep uses ordinary Git removal for clean T3 worktrees,
preserves branches and skips locked, dirty, untracked, ignored or unique work.
The regular worker collector also requires settled T3 evidence and preserves
ignored local data. Its existing disposable policy can still retire work saved
in a recovery ref.

Each pass samples up to 64 trees and 64 scratch candidates per temporary
directory and removes up to 64 packs. It has 180 seconds, half a CPU, idle I/O
priority and the GC memory budget. Inspect
`journalctl -u personal-fleet-worker-sweep.service` for aggregate file counts,
estimated allocated bytes by category, pressure and inspection failures.
The hourly GC report covers its own pass separately.

Projects can launch a foreground server with `homelab-dev bun run dev`.
The advisory directory lock rejects a second participating launch in the
same checkout with exit 75. Keep the command in the foreground and preserve
the lock descriptor. Direct starts and separate checkouts are independent.
The reaper can stop dev servers and their attributed helpers after settlement.
A matching command name, age or high resource use alone never qualifies.
T3 owns thread settlement, admission and placement. Clients must consume
`homelab check --placement --json` before a new turn and retry if capacity
changes. Existing sessions stay where they started.

## Worker job admission

Managed T3 agent Bash tools automatically reserve capacity before starting
a recognized test or build. Examples include `bun test`, `npm run build`,
`cargo test`, `pnpm exec tsx scripts/backend-contracts.ts` and
`node --import tsx scripts/backend-contracts.ts`. The wrapper checks the
literal Bash `-c` command, including common pipelines and command lists.
It passes the original arguments to Bash unchanged. A refusal skips the
entire command, including setup before the test. Diagnostics such as
`git diff` and `homelab-admit --status` can run while jobs wait.

Each recognized shell reserves four CPUs (or all available to a smaller
worker), 4096 MiB RAM and zero additional scratch space for its foreground
lifetime. It waits up to five seconds. Two running reservations, including
explicit jobs, block further automatic starts even on a large idle worker.
The status field `automaticSlots` gives the remaining count under this
ceiling. Check resource availability and pressure separately.

Recognition is best effort. A single shell gets one reservation even when
it starts several suites. Script bodies, commands supplied through file
descriptors, dynamic shell expansions and commands after a here-document
can escape detection. Use one foreground shell per job. For other commands,
terminals or a different estimate, wrap the whole job in `homelab-admit`.
A recognized explicit invocation suppresses automatic admission for that
shell to avoid reserving twice. Have the build use the parallelism you
request. For example, from the checkout on an Ubuntu worker run

```sh
homelab-admit --status --cpus 2 --memory-mib 4096 --disk-mib 1024
homelab-admit --kind build --cpus 2 --memory-mib 4096 --disk-mib 1024 --wait 30 -- cargo build -j 2
```

All cooperating projects under the development account share one budget,
including separate checkouts. Explicit defaults are one CPU, 2048 MiB RAM, zero
additional scratch MiB and no wait. Choose a peak estimate for the whole
process tree. These are reservations. Enforcement stays with the worker's
existing cgroups. Explicit requests use the shared resource budget without
the automatic job ceiling. Avoid nesting reservations.
Keep the command in the foreground until its children finish. Detached
children outlive the reservation.

T3 still selects environments and admits turns. Keep using
`homelab check --placement --json` for that decision. For an authorized
heavy command, run the wrapper in its intended worker scope and directory.
The read-only JSON status is a snapshot for that request. Only the wrapper
can reserve the measured capacity. It rechecks under a lock and either
executes the command with its original arguments, environment, streams and
exit status or reports a launcher failure. On exit 75 with the launcher's
`ADMISSION_DEFERRED` or `ADMISSION_UNAVAILABLE` JSON on stderr, wait or
resample eligible workers for independent work. A command can itself exit 75. Never replay a started job based on its exit code alone. Keep explicit
targets and existing sessions in place.

The worker admits up to 16 waiting requests for up to 300 seconds each.
Requests retry with jitter starting at 50–100 ms and backing off to five
seconds. The lock is nonblocking and contenders can time out too. There is
no FIFO guarantee. A smaller job can fit while a large job waits. A missing required
measurement or unreadable reservation file fails closed. Retry after the
worker's runtime directory, cgroup controllers and pressure data are available.

Status includes the measured `sample`, remaining `available` budget, blocking
`reasons` and live `jobs`. Attribute reservations using the foreground PID,
kernel start ticks and `--kind` (build, test, analysis, dev or other).
RSS and cumulative CPU seconds describe that process alone. The report
excludes command lines, repository paths and environment values.

- Memory is limited by host availability and the smallest remaining
  `memory.high` or `memory.max` along the caller's cgroup ancestry. File
  cache and reclaimable kernel memory count as free, as they do in the host's
  `MemAvailable`: the kernel takes them back when a job needs them. CPU
  capacity uses affinity and whole CPUs within ancestor quotas. Disk uses
  the working filesystem. Leave 1024 MiB RAM and 4096 MiB disk free. Subtract
  all running requests from the host's memory, CPUs and disk, but from a
  cgroup's limit only those of jobs inside that cgroup: a job elsewhere can't
  use it up. The estimate stays conservative: what a running job has already
  used counts twice, as used and as requested, and disk even across mounts.
- Both launchers defer at 75 °C or higher on a supported CPU sensor.
  `sample.cpuMaxC` is the hottest valid hwmon CPU reading in Celsius or
  `null` when unavailable. Missing temperature alone does not block work.
- The worker defers at 20% ten-second memory or I/O `some` PSI on the host
  or any ancestor, or 95% host CPU `some`. Ordinary CPU contention can leave
  some threads waiting while others make progress.
- A warm worker holds its agents at a CPU limit, for hours if need be. While
  another job runs, a job under that limit defers when the agents stall at it
  for 20% of ten seconds (`cgroupPSI.cpu`, CPU `full` of the ancestor with the
  limit). A single job always gets its turn, and a job elsewhere, such as in
  an SSH session, does not have the limit at all.
  I/O also defers when the same scope has at least 20% over 60 seconds
  and at least half that threshold over ten seconds. This holds back new
  jobs through brief dips and lets them resume once recent stalls subside.
- The account's `app.slice`, when present, gets the same memory and I/O
  pressure checks even for callers in separate SSH scopes. When its programs
  (`currentBytes` without `cacheBytes`) reach its finite `memory.high`, new
  jobs defer with `appSlice.memoryHigh`.
  The slice does not consume a sibling's reservation budget. In `sample`,
  `appSlice.io` and each entry in `cgroupIOWindows` pair ten-second and
  sixty-second percentages. Compare `appSlice.highEvents` and
  `appSlice.refaultFilePages` across snapshots of the same slice to spot
  reclaim and cache churn. Multiply the page delta by `pageBytes` and
  divide by elapsed seconds for bytes per second. Historical counts alone
  never block work.
  See `resourceSafety.admission` in `ansible/ubuntu/policy.json`.
- The private directory under `/run/user/$UID/homelab-admit` holds only
  volatile reservations. The launcher atomically replaces the list before
  exec. Every reader ignores exited processes, zombies and reused PIDs by
  checking kernel start ticks. The next write drops stale entries. No
  timer, heartbeat or age limit can evict a live job. Do not remove the
  directory while jobs are active.

## Manual worker maintenance

Run as the development user during an idle window, never with sudo. No timer
runs this helper. It is independent of process reaping and existing disk GC.
Choose one trusted repository and one absolute agent checkout, or one Gradle
local build-cache key. Preview first, review `status`, `reason` when skipped,
and `estimatedBytes`, then repeat **the same command** with `--apply`:

```sh
homelab-maintenance --repo "$repo" --tree "$tree"
homelab-maintenance --repo "$repo" --tree "$tree" --apply
homelab-maintenance --gradle-key "$key" --cache-days 30 --idle-hours 24
homelab-maintenance --gradle-key "$key" --cache-days 30 --idle-hours 24 --apply
```

Only detached, registered `.t3/worktrees/<project>/t3-*` checkouts with old
settled T3 evidence qualify. Never designate a deployment checkout. Missing,
locked, incomplete, dirty, ignored, linked, recently modified or open content
is skipped. The default age is 30 days. Each apply checks again immediately
before ordinary `git worktree remove`. It never forces removal, deletes a
branch or prunes registrations. For a missing checkout, inspect `git worktree
list --porcelain` and the matching Git admin directory. Preserve its index and
HEAD, anchor any unique commit with `git branch recovery-name <commit>`, and
restore the checkout or use `git worktree repair` if it moved. Do not prune
while staged or detached work might still need recovery.

Prefer Gradle's own cleanup. The manual exception is a single 32-hex key
under `~/.gradle/caches/build-cache-1` with a Gradle archive header, old
modification and access times, an idle directory and no detected JVM/build
or open file. It never traverses dependency stores or volumes. Stop if other
users or containers share the paths: process evidence covers this user on
the worker, not other namespaces. Checks are not a transaction with new
jobs. `freedBytes` is the observed increase in free filesystem bytes, which
can be zero or include concurrent writes; the preview estimates allocated
blocks, not guaranteed savings.

`homelab converge --no-restart-busy` defers a T3 restart until idle, subject
to the existing 24 hour recovery deadline. Use it when running a rollout from
a T3 session. The flag survives worker-to-manager hand-off.

Convergence removes stale Codex scope property overrides and reloads the user
manager without restarting providers. Each new agent Bash command reads the installed hook. Do not restart T3 while relying on an agent inside it. Confirm a new
shell command's `/proc/self/cgroup` names a `homelab-tool-*.scope` before resuming
heavy work. The isolation covers Bash shell tools; explicit alternative shells
and non-shell native operations are outside that hook. Keep those separately
bounded. What a tool detaches stays in the agents' combined budget: units
systemd named and the scopes a browser makes for itself
(`resourceSafety.detachedUnits`) get the limits of one agent, and a unit an
agent named itself (`systemd-run --user --unit=NAME`) is placed in
`app-t3code-agents.slice` by `/usr/local/bin/systemd-run` without a cap of its
own, because a full development stack needs more than one agent may use. A call
to `/usr/bin/systemd-run` by its path, or with its own `--slice`, escapes this;
`worker:unbudgeted-units` names what holds 2 GiB or more outside the budget. `worker:pressure-events` reports
kernel shared-provider OOM kills, sustained pressure and oomd activity.

Run `HOMELAB_TEST_SYSTEMD=1 python3 -B -m unittest discover -s
ansible/ubuntu/tests -p test_agent_tool.py` on a Linux development worker for a
small disposable-scope check of arguments, exit status, cancellation, shared
memory and provider survival. No production unit is stopped by that check.
