> This document was written for the fleet homelab was extracted from. Paths and
> commands were updated; some statements still describe that fleet and are being
> revised. The README is authoritative, and what a machine must offer to be a
> worker is listed only in [worker requirements](worker-requirements.md).

# Developer fleet

`homelab` diagnoses development computers: SSH, VS Code Remote-SSH,
per-machine authentication, T3 Connect and shared toolchain/dependency drift.
It is a local CLI, not a library, a daemon or a cloud manager. It reuses the
existing mise/workstation owners rather than introducing another installer.

The fleet is one singleton **manager** (the human's macOS machine, which runs
`converge`)
and stateless Linux **workers**, one of which, the anchor, hosts every
singleton service such as the Beszel hub. See [topology](topology.md).

See [Ubuntu converge implementation and operator status](ubuntu-sync.md) for
the manager-driven public command and its outstanding full-machine gates.

## Worker contract

Use `homelab converge` to reconcile all declared workers and
`homelab check --workers` to inspect remaining gaps. See
[worker-contract.md](worker-contract.md) for bootstrap, ownership and the exact
scope of readiness. `check` without flags diagnoses the local roster.
Workers are Ubuntu 26.04 or 24.04; the manager is macOS and never sleeps on AC power
(`ansible/macos/manager.yml`). Machine policy (never sleep, no automatic
logout, always-on Tailscale/SSH/Docker/Beszel, memory and disk safety, per-node
credential renewal) is
declared in Ansible and measured by `check --workers`, which also verifies
the centralized Beszel dashboard. See the
[platform matrix](ubuntu-sync.md#machine-policy-by-platform).

## Quick start

Run from the repository root after `bun install --frozen-lockfile`:

```sh
homelab enroll --id dev-linux --ssh dev-linux --path /home/dev/workspace --json
homelab enroll --id dev-linux --ssh dev-linux --path /home/dev/workspace --apply --yes --json
homelab workers --json                        # validate the roster; no network
homelab workers --onboard --node dev-linux --json
homelab check --json                       # manager + all roster nodes
homelab check --node dev-linux --json
homelab check --local --json               # no roster/SSH needed
# on a worker, check measures that worker; fleet-wide scopes are refused
homelab repair --node dev-linux --repair workspace --json   # plan only
homelab repair --node dev-linux --repair workspace --apply --yes --json
```

homelab is a command with no library API: run it as `npx homelab` from the
project that holds your `fleet.json` (`./homelab` from a checkout of homelab
itself). Schema, roster
listing, onboarding and repair previews do not contact nodes or auth services.
Status never opens a login flow.

## Roster

The roster is kept in the [fleet state](state.md) and replicated to its bucket.
A `.fleet.local.json` found from the current working directory (gitignored), or
`--config PATH`, names a roster file instead (keep it out of Git yourself). This describes
**existing developer computers**, not desired cloud infrastructure. OpenTofu
remains the sole cloud resource owner; fleet creates no networks, hosts or secrets.

```json
{
  "$schema": "./node_modules/@crvouga/homelab/schema/roster.schema.json",
  "version": 1,
  "nodes": [
    {
      "id": "dev-linux",
      "ssh": "dev-linux",
      "workspace": "/home/developer/workspace",
      "runtime": "/home/developer/.local/share/mise/shims/node",
      "required": ["github", "vault", "t3", "toolchain"]
    }
  ]
}
```

- `id`: unique lowercase name, up to 63 characters; 1–64 nodes per roster.
- `ssh`: existing alias/hostname. Put User, Port, IdentityFile, ProxyJump and
  keychain configuration in normal SSH config. user@host/IPv6 should use aliases.
- `workspace`: absolute POSIX checkout path. Spaces/apostrophes work; relative
  paths, tilde expansion and control characters are rejected.
- `runtime`: optional absolute Node/Bun executable or mise shim. Defaults to `node` on
  the **non-login SSH PATH**. Configure explicitly when GUI terminals work but SSH
  cannot find Node. A shim also needs mise's environment/PATH working.
- `required`: `github`, `vault`, `t3`, `vscode`, `toolchain`. Defaults to all except
  vscode. Set vscode on editor/manager machines, not just on headless targets.
  `[]` still checks checkout/dependencies/SSH. Unknown fields fail closed.

The manager reference defaults to where the CLI runs from: the published
package, or the homelab checkout a source run is started in. `--workspace PATH`
changes that reference/local sync target. Nodes are compared to **that checkout**,
including uncommitted lockfile edits, not an implicitly fetched origin/main.
Manager capabilities default to all five; headless managers can pass
`--require github,vault,t3,toolchain` or `--require none`. This does not override
remote nodes' required lists. Run `workers --schema` for editor/agent validation.

## Evidence and diagnosis

| Check                                                                              | Evidence / next action                                                                                                                                                                                                                   |
| ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspace`, `git:clean`                                                           | HEAD, input availability and dirty-tree status; no paths/diffs/file contents logged.                                                                                                                                                     |
| `revision`, `sync:*`                                                               | Compare exact HEAD and SHA-256 of package.json, bun.lock, mise.toml, mise.lock against manager. Missing inputs never pass.                                                                                                               |
| `dependencies`                                                                     | Last successful fleet frozen-sync receipt matches input hashes. Missing receipt is unverified, not in-sync.                                                                                                                              |
| `auth:toolchain`                                                                   | Existing bootstrap/doctor.ts runs in the node checkout with its Bun, bounded to 90s. Run `bun bootstrap/doctor.ts --json` in the node's checkout for individual pins.                                                                    |
| `ssh:agent`                                                                        | Manager agent exposes an identity; missing agent warns because IdentityFile keys may still work.                                                                                                                                         |
| `ssh:session`                                                                      | Fresh batch SSH session actually runs the Node/Bun probe. No reused multiplexed connection or agent forwarding.                                                                                                                          |
| `ssh:host-key`, `ssh:dns`, `ssh:auth`, `ssh:network`, `ssh:runtime`, `ssh:timeout` | Classified failure and targeted remedy, without raw logs.                                                                                                                                                                                |
| `auth:github`                                                                      | gh auth status --active succeeds; the `github:*` checks ([GitHub](github.md)) say which login, token, permissions and expiry.                                                                                                            |
| `auth:vault`                                                                       | Server-side vault token lookup succeeds in this context; not proof of access to every secret path.                                                                                                                                       |
| `auth:vscode`                                                                      | code CLI finds the local Remote-SSH extension. Other profiles/Cursor/GUI PATH/agents can differ.                                                                                                                                         |
| `t3:settings`                                                                      | Checks the Connect settings and revocation state against the worker's declared route.                                                                                                                                                    |
| `t3:api`                                                                           | Read-only t3 environment list --json succeeds against the local API; no pairing/token minting.                                                                                                                                           |
| `t3:relay`                                                                         | An unauthenticated POST to the relay's agent-activity path answers 401 promptly. A slow 401 or a 5xx warns (`T3_RELAY_DEGRADED`) and never fails: it is T3's upstream service, so wait and retry rather than restart or re-pair workers. |
| `t3:end-to-end`, `vscode:forwarding`                                               | SKIP: actual relay/peer authorization and VS Code tunnel/server installation require operator testing.                                                                                                                                   |

### Private T3 access and Connect

`homelab check --workers` checks private HTTPS and the manager's authenticated
link separately. The link must reach the enrolled environment and have an
unexpired authorization. For a missing or expired link, check
`t3:paired-access` and restore access to that environment in T3 Connections
on the manager. For a failed `t3:private-https`, inspect the worker's private
Serve route, certificate and T3 listener.

Only declare `t3ConnectOrigin` when a worker also needs a managed Connect
tunnel. A tailnet address ending in `.ts.net` uses the private route.
With private access alone, Connect may be disabled and the skipped
`t3:connect-https` check is optional. A separate Connect origin requires
Connect to be enabled and the origin to answer for the enrolled environment.
Revoked or unreadable settings still fail. Health checks never create a
tunnel, pair a worker or renew authorization.

### Machine health

| Check                        | Evidence / next action                                                                                                                                                                                                                                                                                                                             |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `worker:capacity:inodes`     | Free inodes on the home filesystem, against `inodeWarnFreePercent`/`inodeFailFreePercent` in `ansible/ubuntu/policy.json`. The disk guard and disk collector act on the same floors.                                                                                                                                                               |
| `worker:clock`               | `timedatectl` says the clock is synchronised and a time service is enabled; with a reference time, the offset is held to `clock` in the policy.                                                                                                                                                                                                    |
| `worker:clock-battery`       | What the clock had at every start the journal still holds: warns when it was set back. See [below](#a-clock-that-starts-in-1970).                                                                                                                                                                                                                  |
| `worker:reboot-pending`      | `/var/run/reboot-required` exists: warns with its age, fails after `rebootPendingFailDays`. Reboot when no agent turn is running.                                                                                                                                                                                                                  |
| `worker:kernel`              | The kernel GRUB gave up on after two starts that did not come up: warns with its version while an older one runs. See [below](#a-kernel-update-that-does-not-start).                                                                                                                                                                               |
| `worker:mounts`              | Every filesystem of `/etc/fstab` against what is mounted: fails for one that is not, warns when it is marked `nofail`. See [below](#a-disk-that-cannot-be-mounted).                                                                                                                                                                                |
| `worker:units`               | Every systemd unit of the worker and of the user who runs the agents: warns for one that failed, and for a service that restarted `restartLoop.restarts` times without staying up for an hour since. Its journal says why.                                                                                                                         |
| `worker:power-loss-recovery` | The firmware's restore-after-AC-loss setting where Linux can read it. Elsewhere the power-loss test recorded in `fleet.json`: warns without one, and once the firmware was updated since. See [below](#test-that-a-worker-comes-back-after-an-outage).                                                                                             |
| `worker:ups`                 | What the UPS said to the guard of the worker: warns when it runs on its battery, wants a new one, carries too much or does not answer, and while the work is paused. See [below](#a-ups).                                                                                                                                                          |
| `worker:updates-pending`     | Checks the last scheduled package list refresh, even when `apt-get -s dist-upgrade` lists no Ubuntu updates. If updates are pending, also checks the last unattended upgrade. Both use `updates.pendingFailDays`.                                                                                                                                  |
| `tailscale:key-expiry`       | The node key expiry Tailscale reports: warns 14 days ahead, fails 3 days ahead. See [Tailscale key expiry](#tailscale-key-expiry).                                                                                                                                                                                                                 |
| `manager:release`            | `sw_vers` against `minimumMajorVersion` in `ansible/macos/policy.json`.                                                                                                                                                                                                                                                                            |
| `manager:updates`            | `softwareupdate --list --no-scan` (nothing is downloaded): warns on pending updates, and names one that waits for a restart. Names never shown.                                                                                                                                                                                                    |
| `manager:disk`               | Free space on the data volume and the space Docker holds, against `disk` in `ansible/macos/policy.json`.                                                                                                                                                                                                                                           |
| `manager:container-watchdog` | The container watchdog (`ansible/monitoring/container-watchdog.py`, a launch agent `hub-darwin.yml` installs) restarts a labelled container that was unhealthy for `unhealthyChecks` runs, at most `maxRestartsPerHour` times an hour (`containerWatchdog` in `ansible/macos/policy.json`). Warns after a restart; fails once it stops restarting. |

### Tailscale key expiry

A node drops off the tailnet on the day its key expires. Keep workers from
expiring: tag them, or disable key expiry for each in the Tailscale admin
console (tagged nodes do not expire). `tailscale:key-expiry` warns two weeks
ahead and fails three days ahead.

With `tailnet` in `fleet.json` and the secret `tailnet-admin`, nothing needs
renewing: every worker joins with a key that carries the fleet's tag, and a
tagged device has key expiry disabled on the hosted Tailscale. For an enrolled
worker whose key still expires (one that joined before it was tagged),
`converge` disables expiry through the control plane
(`tailscale:key-expiry-policy`); `tailscale:key-expiry` measures the result on
the next run. Headscale gives a node registered with a pre-authorised key no
expiry.

To re-join a worker whose key expired, a person signs it in again, because
only a person's identity can authorise a device:

1. On the worker, [over the local network](#reach-a-worker-while-tailscale-is-down)
   or at its console, run `sudo tailscale up` and open the link it prints,
   signed in to the fleet's tailnet.
2. In the admin console, disable key expiry for the worker, or tag it.
3. From the manager, run `homelab converge`: `ansible/ubuntu/tailscale.yml`
   verifies the login and `tailscale:key-expiry` passes.

### Reach a worker while Tailscale is down

A worker that is signed out, or whose `tailscaled` does not start, cannot be
reached over the tailnet, not even to repair it. Its connectivity watchdog then
lets private networks reach SSH, with a key only: from five minutes after a
start, for `lanSshMinutes` at a time, until Tailscale is back.
`worker:unattended-recovery` warns about a worker that authorises no key. There
`converge`, run on the manager, authorises the manager's
`~/.ssh/id_ed25519.pub`, from those networks only.

From the manager, on the same network as the worker, with the address your
router lists for it and the key that worker authorises:

```sh
ssh -i ~/.ssh/id_ed25519 -o HostKeyAlias=TAILNET_NAME USER@192.168.1.20
```

`HostKeyAlias` makes `ssh` verify the host key it knows for the worker's tailnet
name. For a worker reached from `fleet.json` without an SSH alias, use
`homelab-ID` and add
`-o UserKnownHostsFile=~/.local/share/homelab/ssh/known_hosts`. Never accept an
unknown key here. Then look at `tailscale status` and
[sign the worker in again](#tailscale-key-expiry) if it says so.

### A kernel update that does not start

Kernel updates install and reboot with nobody watching, so GRUB itself decides
when to give up on one (`ansible/ubuntu/grub-fallback.sh`). It counts the
starts since the last one that came up. A start came up once SSH and Tailscale
run and the worker has a network route, which
`personal-fleet-boot-healthy.service` reports. After two starts of the newest
kernel that did not, GRUB starts the last kernel that did, and then the one
before the newest. A kernel that failed twice is skipped until the next kernel
update, and `worker:kernel` warns with its version. A kernel that GRUB cannot
load gives way in the same start.

A kernel panic reboots after `unattendedRecovery.kernelPanicSeconds`, also
before the worker's own settings load. A kernel that freezes before systemd
arms the hardware watchdog still needs its power cut, and each cut counts as a
start. GRUB keeps the count in `/boot/grub/grubenv`. It cannot write to LVM,
btrfs or ZFS: with `/boot` on one of those, only a kernel it cannot load gives
way.

### A disk that cannot be mounted

A worker boots to SSH without a disk of `/etc/fstab` that is missing or
damaged, even the firmware's own `/boot/efi`: `local-fs.target` no longer ends
in emergency mode, which waits for somebody at its console. systemd calls such
a machine healthy, so `worker:mounts` names what is missing. A start that finds
no root filesystem gives up after about three minutes and tries again, with an
older kernel after two.

When the home has a drive of its own and that one is missing, T3, its agents
and the pull wait for it. They do not start in the empty directory under the
mount. Each run of the pull tries the mount again, so a drive that comes late
is in use within a few minutes, without a restart. Until then log in over
Tailscale SSH: `~/.ssh/authorized_keys` is on the missing drive too.

Whatever else ends in emergency mode restarts after
`unattendedRecovery.emergencyMode.rebootAfterMinutes`, unless the boot is
finished by then. The console says so above its prompt. Before a repair that
takes longer, run `systemctl stop personal-fleet-emergency-reboot.timer` there.

### A power cut during an update

A new file reaches the drive up to a minute after it was written. A power cut
in between leaves it empty, and an empty program succeeds without a word. So
an update is written to the drive before anything counts it as installed:
mise, the tools, T3, the packages and the revision a worker switches to.

What a cut left behind is repaired without anybody:

- While it installs, a bootstrap keeps a note
  (`~/.local/share/personal/tools/installing.json`) until the drive holds
  everything. When the next one finds that note and the machine was started
  again since, it installs those tools again.
- It asks each tool for its version and installs again what does not say it.
- The pull bootstraps the worker first when Bun is silent, and once after a
  converge that ended without a report.

### A clock that starts in 1970

A small battery on the mainboard keeps the clock while a machine has no power.
Once it is empty, every outage sets the clock back, and the kernel says so at
the next start: `setting system clock to 1970-01-01`. chrony then goes on from
the last time the worker knew, about an hour before the power went at most,
until a time server answers. Replace the battery all the same. A Mac keeps in
the same memory whether it powers on after an outage, so it can stay off after
the next one.

`worker:clock-battery` warns about it. Network time hides an empty battery while
the worker runs, and a restart keeps the power on, so the check compares every
start the journal still holds with those before. The new battery sets the clock
back once more. The warning ends with a start that has the time, once you made
the [test below](#test-that-a-worker-comes-back-after-an-outage) and recorded
its day.

### Test that a worker comes back after an outage

After an outage a machine waits for its power button, unless its firmware
powers it on. `converge` sets that where the firmware lets Linux. Most does
not, and then Linux cannot read the setting either, so
`worker:power-loss-recovery` warns until you have tried it once on each
physical worker:

1. In the firmware, choose to power on after an AC loss. The setting is called
   “Restore on AC Power Loss”, “AC Back” or “State After G3”. Many AMD boards
   have it under Advanced → AMD CBS → FCH Common Options → Ac Power Loss
   Options → Ac Loss Control. Choose “Power On” or “Always On”, not the last
   state: that leaves a worker off which was shut down before the outage ended.
2. When no agent works on it, shut the worker down
   (`sudo systemctl poweroff`) and unplug it for half a minute.
3. Plug it in and do not touch its power button. It must answer
   `homelab check --workers` within a few minutes.
4. Record the day on that worker in `fleet.json`, as the check prints it, and
   run `homelab converge`:

   ```json
   "powerLossTest": { "date": "2026-12-28", "firmware": "1.03" }
   ```

A firmware update can reset the setting, so the check asks for another test
once the version differs. A Mac has the setting only in macOS
(`sudo pmset -a autorestart 1`), and an [empty clock
battery](#a-clock-that-starts-in-1970) loses it. It is about a power failure,
so unplug a Mac while it runs instead of shutting it down first.

### A UPS

A UPS carries the machines through a short power cut. In a long one each
worker pauses its work before the battery is empty. It saves uncommitted work
off the machine while the battery allows it, then stops the agents, the CI
jobs, the containers and every timer. An idle machine draws less, so the
battery lasts longer, and one that does run empty cuts a machine that is not
writing. Once the mains have been back for `ups.limits.resumeMinutes`, what
worked before goes on by itself. SSH and Tailscale stay up all the time.

No worker switches itself off. Not every UPS turns its outlets off and on again
when the mains return at the wrong moment, and a machine that is off then waits
for its power button. So [the setting that powers it on after an
outage](#test-that-a-worker-comes-back-after-an-outage) matters with a UPS too.

1. Choose a UPS with a USB port that [NUT
   lists](https://networkupstools.org/stable-hcl.html) with the driver
   `usbhid-ups`, for more watts than everything on it draws at full work.
2. Plug the workers into its outlets with a battery. The switch, the router and
   the modem belong there too: the workers ask each other over the network, and
   without it nobody can log in.
3. Plug its USB cable into one worker. Name that worker on each worker the UPS
   feeds, itself included, and run `homelab converge`:

   ```json
   { "id": "worker-one", "ups": "worker-one" },
   { "id": "worker-two", "ups": "worker-one" }
   ```

   The others ask it over the tailnet on TCP port 3493, which the access rules
   of the tailnet have to allow between the workers.

4. `worker:ups` now says what the battery holds. Pull the plug of the UPS out of
   the wall: the check warns with `UPS_ON_BATTERY`, and with `UPS_WORK_PAUSED`
   once the battery is low. Plug it in again and see the work go on.

The battery is low when it holds less than `ups.limits.pausePercent` or lasts
less than `pauseMinutes`, or when the UPS says so. A worker also pauses when a
UPS it last saw on its battery stops answering, because the network may have
lost power first. No pause outlasts a battery: it ends after `unseenMinutes`
without an answer, and after `distrustHours` in which the UPS claims to run on
its battery. A package installation that is under way gets `installMinutes` to
finish before the work stops.

To work during a pause, run `sudo systemctl stop homelab-ups.timer` on the
worker and start what you need. When you are done, run `sudo systemctl start
homelab-ups.timer`: only this guard starts the rest of the work again. A UPS
that claims an outage while there is none ends its pause the same way as one
that is gone: take `ups` off the workers in `fleet.json` and run `homelab
converge`.

### Maintenance reboots

Kernel and library updates apply only after a reboot (`worker:reboot-pending`).
A worker reboots itself for them: `personal-fleet-idle-reboot.timer`
(`ansible/ubuntu/idle-reboot.py`) reboots it when a reboot is pending, it has
been up for `updates.idleReboot.minUptimeMinutes`, no package transaction and
no GitHub Actions job runs (a `Runner.Worker` process, whoever's runner it is),
and T3 has run no agent turn for `idleMinutes`. A worker that is never idle
keeps its reboot pending, and `worker:reboot-pending` fails after
`rebootPendingFailDays`. Once a reboot has waited
`updates.idleReboot.deadlineDays` since the first update that required it, the
check says that it waits for a decision: a reboot ends running agent turns.
With `"updates": { "rebootWhileBusy": true }` in `fleet.json` (off by default)
an overdue worker reboots even while a turn runs or T3 cannot say whether one
does, and never during a package transaction, a fleet operation or a job.

The same timer reboots a worker once when its NVIDIA GPU is gone, does not
answer or asks for a reset
([quiet-operation.md](quiet-operation.md#a-gpu-that-hangs-refuses-or-is-gone)),
under the same conditions. That reboot has no deadline and never ends an agent
turn.

The connectivity watchdog acts when `tailscaled` stops answering or both
IPv4 and IPv6 checks confirm there is no usable default route. A failed
route lookup or loss of the Tailscale coordination server alone leaves
working connections intact. The watchdog measures elapsed time independently
of clock corrections and defers a network reboot while the package manager
holds its lock. Each reboot that fails to restore connectivity doubles the
wait from `rebootAfterMinutes` up to `rebootBackoffMaxMinutes`. A worker that
still has no default route after one reboot waits the longest time at once: the
router is down, and more reboots do not repair it. Inspect
`journalctl -u personal-fleet-connectivity-watchdog.service` for decisions.

`homelab converge --maintenance-reboot` reboots each worker that has one
pending: one at a time, the canary first, only while it runs no agent turn
(`--force` ends them), through `ansible/ubuntu/reboot.yml`. Each worker is
converged again once it answers; a worker that does not come back ready stops
the ones after it. A new worker that was never ready is rebooted once after its
first converge in any `converge`, so it reaches ready in one run; a worker
that was ready before is rebooted only by `--maintenance-reboot`.

A converge never upgrades Tailscale on a worker that is older than its pin
(`TAILSCALE_UPGRADE_PENDING`): restarting tailscaled can drop the SSH session
the converge runs in. `--maintenance-reboot` takes it to the pin first, through
`ansible/ubuntu/tailscale-upgrade.yml`: the worker's own Tailscale play runs in
a detached unit (`homelab-tailscale-upgrade.service`), the manager waits for
the worker to answer again and for the unit to end, then converges it once
more. An upgrade that did not complete (`WORKER_TAILSCALE_UPGRADE_FAILED`)
stops the workers after it.

An SSH shell is not proof that VS Code or T3 Connect works. Diagnostics check
**directed manager → node** connectivity, not all pairs. Run from each intended
manager to check reverse directions. No host-key acceptance, known_hosts edits,
sshd changes, agent forwarding, password retries or credential copying happen.
SSH config/executables/hosts are trusted operator inputs; configured ProxyCommand
or Match commands can execute the operator's own code.

Fingerprints also cover all flat workspace package manifests and the files under
`.mise/locks`, so uncommitted dependency/sidecar edits cannot hide behind an
unchanged root lockfile. Missing/unreadable inputs cannot prove synchronization.

The receipt (`node_modules/.fleet-sync.json`) is historical evidence of completed
frozen setup, **not a full integrity audit**. Manual node_modules edits/deletions
can invalidate that assumption; resync when in doubt. Native package builds still
need normal repository validation. A green install is not a healthy fleet.

## Add a computer

1. Review and run the shared [machine bootstrap](../bootstrap/bootstrap.sh) on
   the new machine. Reopen terminal/editor. Do not invent a second installer.
2. As operator, enable OS SSH access on a trusted private network. Generate a
   distinct machine key, authorize only its public key and verify the server
   fingerprint out of band. Never expose public SSH or copy private keys/auth
   folders. Cloud provisioning remains an OpenTofu task.
3. Configure the manager's SSH alias, append the node to the local roster,
   then run `workers` and `workers --onboard --node ID --json`. Onboarding
   emits a ready-to-edit SSH stanza, VS Code settings and ordered instructions;
   it does not overwrite user config. Test `ssh ALIAS` manually first.
4. Ensure noninteractive shell startup is quiet and Node (or explicit Bun runtime) is reachable. Fleet
   bundles/streams its own dependency-free probe over stdin: the remote computer
   needs Node or Bun, **not a matching installation of this package** or its dependencies.
5. Authenticate separately: GitHub, Git SSH, Vault, coding providers and T3 pairing
   are distinct sessions. Use gh auth login/setup-git, approved vault login and
   operator-driven t3 up --connect as needed. Never put secrets in reports.
   `homelab converge` applies workstation policy. T3 Code manages agent sign-in.
6. In VS Code's local profile install Remote-SSH, select the same SSH binary,
   alias/config, enable its login terminal temporarily and inspect Output →
   Remote - SSH. Restart after PATH/agent changes. Check disk space, remote
   server prerequisites and TCP forwarding policy. Onboarding includes a
   loopback-only forwarding test against a known service, not a public listener.
7. Run `homelab check`, review remedies and converge if needed. Actually open the
   remote workspace in VS Code and test the linked peer in T3 Settings →
   Connections. These are the end-to-end acceptance gates.

Remote nodes require macOS/Linux/WSL and a **POSIX SSH shell**.

## Applying a revision

Run `homelab converge --dry-run` to preview. Review the selected workers,
model placements and removals, then run `homelab converge` to apply the
project’s pinned revision. The manager verifies a canary before promoting
a new revision to the other workers. Use `homelab check --workers` to
verify the result and `homelab converge --rollback` to return to the
previous revision. See [convergence](convergence.md) for rollout details.

## Agent contract

`--json` emits one versioned document on stdout, with no progress/auth/child
output. Bun's script runner may print its command to stderr. Reports have
`version: 1`, command, ok, generatedAt, nodes and pass/warn/fail/skip counts.
Node checks have stable id, status, safe summary and optional remedy.action;
snapshots include platform and revision/hash fingerprints. Preserve skips and
warnings: neither is a pass. A plan is not completed work.

Exit 0: no failing checks (warnings/skips remain visible). Exit 1: health or
operation failure. Exit 2: usage/config error. `check --strict` also fails on
warnings/skips, including intentional end-to-end skips: it is a **coverage gate**,
not a way to certify the whole fleet from one shell. Usage errors use
`code: invalid_usage`; unexpected errors use `operation_failed` without exposing
exception strings. Fleet never prompts; --non-interactive is accepted.

No telemetry or report file is written automatically. Reports still contain
aliases/hashes: review before sharing publicly. Do not schedule automatic
sync/repairs.

## Notifications and the heartbeat

`homelab notify` runs `check --workers`, compares the result with
the previous run and tells what changed:

| Event              | When                                                                                                                                                                                                                                                                                                       |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `degraded`         | A worker fails a required check, or another one while it is degraded                                                                                                                                                                                                                                       |
| `recovered`        | It fails none any more                                                                                                                                                                                                                                                                                     |
| `still-degraded`   | It fails one still, `repeatHours` (default 24) after the last message                                                                                                                                                                                                                                      |
| `warning`          | It works, and somebody has to act: its disk fills up, or `worker:drive-health`, `worker:hardware-health`, `worker:units`, `worker:clock-battery`, `worker:ups` or `manager:battery-health` warns of something else than before. Told again every `repeatHours`; one that comes and goes is told once a day |
| `revision-changed` | The approved revision of the fleet (the node `fleet`) is another one, with the one it replaced and what selected it                                                                                                                                                                                        |

A warning leaves the worker ready, so one that stands for months hides neither
an outage nor its end. What could not be measured is not told.

The Beszel hub shows the same faults of a worker as failed services, and has one
alert for all of them ([monitoring](../ansible/monitoring/README.md#failed-services-of-a-worker)).

Name the targets in `fleet.json`; the address of each is a secret, read through
the secret provider like any other:

```json
"notify": { "targets": ["webhook", "ntfy"], "repeatHours": 24 }
```

| Target    | Secret               | What is sent                                                                                                                                   |
| --------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `webhook` | `notify-webhook-url` | A JSON POST: `source`, `event`, `node`, `checks` (check IDs), `text`, and for a `warning` its `codes`, for a `revision-changed` its `revision` |
| `ntfy`    | `notify-ntfy-url`    | A text POST to the topic URL                                                                                                                   |

A notification that no target took is sent again by the next run. When one
target took it and another did not, the failing check says so and nothing is
sent again. In a fleet with an anchor `anchor:watch` fails while the last watch
could not notify.

A notification carries node and check IDs only. `warning` adds `codes`, which
the [runbooks](runbooks.md) explain, and `revision-changed` adds
`revision` (`approved`, `replaced`, and `selectedBy` in the fixed words of the
fleet state). `homelab notify --test`
sends one test notification to every target.

Every run stores what it saw, and when, as `watch.json` beside the fleet state
in the bucket. That time is the manager's heartbeat. Nobody has to run it:
`converge` installs it on the manager as the launchd job
`dev.homelab.notify` (`ansible/macos/manager.yml`), which runs every
`manager.schedule.watchMinutes` minutes of `fleet.json` (15 by default) from
the checkout `converge` last applied, and `manager:watch` fails when it is
not loaded. It reads the bucket credentials `state --init` saved.

A watcher on the manager notices nothing when the manager itself is off, so
call the reusable `fleet-heartbeat.yml` workflow from the repository that
holds your `fleet.json` (its header shows the one `uses:` line): it fails, and
GitHub notifies you, when the heartbeat is older than `max-age-minutes`
(60 by default). With the watch job every 15 minutes and the workflow every
30, a manager that is turned off fails the workflow within about 90 minutes
(the age limit plus one interval of the workflow's schedule; GitHub may delay
a scheduled run). Keep `max-age-minutes` well above `watchMinutes`.

In a fleet with an anchor, the anchor watches instead, from its pull agent and
at the same interval, and the manager has no such job. It reads what each
worker's last pull reported and asks the tailnet which workers are online; it
logs in to none, and leaves out the manager, which may sleep. `homelab notify`
on the manager then reports the same. The heartbeat is the anchor's, so the
workflow fails when the anchor is off, and `check` says so as `anchor:watch`.
The secrets of the targets are granted to the anchor by `converge`.

### The logs of the manager's scheduled jobs

`converge --schedule` and the watch job write to
`~/.local/share/personal/fleet/manager/logs/<label>.{out,err}.log`. newsyslog
rotates each once it passes `jobLogs.maxKiB` of `ansible/macos/policy.json`
(1024 KiB) and keeps `jobLogs.keep` compressed archives, from the drop-in
`/etc/newsyslog.d/homelab-USER.conf` that the manager's one administrator
grant (`ansible/macos/manager-privilege.yml`) installs. `manager:job-logs`
warns when the drop-in is missing, or a log has grown past twice that size.

`bun run health` remains the separate single read-only **cloud platform**
report.

## Development

```sh
bun run tc
bun run lint
bun test
```

Tests inject results/use temporary fixtures; they do not contact nodes, login or
change global config. The transport smoke test runs the bundled probe locally
against a temporary checkout, not an SSH server.

## Tailscale check --tailnet in the public CLI

`homelab tailnet --json` lists computers visible to the local signed-in
Tailscale daemon, including offline devices, while explicitly excluding iOS,
Android and tvOS. `homelab check --tailnet --json` checks them all and reports
unregistered/ambiguous computers and registered nodes missing from the inventory.
Register actual SSH aliases and checkout paths; the checker does not guess them.
Existing verified-host-key SSH policy and bounded probes apply. Tailscale daemon
health errors invalidate complete discovery. ACL-hidden devices cannot be certified.

Health probes each registered remote node's declared `required` capabilities; it
no longer adds cloud-service logins or direct provider authentication implicitly.
The manager default covers T3, toolchain and workstation configuration.
Explicit `services` requirements retain Railway, Vercel, Cloudflare, AWS and npm
checks. No raw account/auth output is retained. Version checks keep
per-tool results, including the expected pinned version when available, and require
Docker Engine/Compose/Buildx readiness. `workstation` delegates to read-only
the checkout's `bootstrap/doctor.ts --json`; provider configuration presence is not live
authorization. Warnings/skips fail the strict whole-tailnet health coverage gate.

## Repair planning and shared access

The public CLI exposes `homelab repair --list` (static catalog) and
`homelab repair` (read-only inspection/plan by default). The repair library
in this package only executes allowlisted existing owner commands. Native
account logins and unknown/manual checks always remain operator steps.

Every check ID has an owner in `src/check-owners.ts`: a recipe, or the reason
only a person can repair it, which the plan prints beside the check
(`manual`). Machine repairs are one tag of a playbook the worker already
applies: `recovery` (`worker:service-recovery`), `disk`
(`worker:capacity:*`), `monitoring` (the Beszel agent) and `network` (the
Tailscale daemon). `state:*` checks take the fleet state from the bucket
again. A feature fails when a check is reported that has no owner.

Use `--apply --yes` only after review; `--plan-hash` binds application to the
previewed steps, targets and checkout/shared-input fingerprints. The remote
protocol independently requires explicit apply, a supported repair action and
expected input fingerprints. It preserves verified SSH and disables forwarding.
After owner commands, the manager obtains fresh health checks. Successful
installation never substitutes for authentication or resource authorization.

The workstation owner reads permitted shared provider keys from each machine's
existing Vault session. For process-scoped shared secret access, use the existing
`vault` session on that machine with its intended
project/config. Infrastructure, access policy and secret seeding remain owned by
OpenTofu. No OAuth/session/keychain/SSH credential transfer is implemented.

All commands are in the `homelab` entry point.

## Rolling out a revision

`homelab converge --revision FULL_SHA` rolls a reviewed revision out to the
enrolled fleet. It delegates installation to mise and `bootstrap/setup.ts`,
never resets the developer checkout and transfers no credentials.
