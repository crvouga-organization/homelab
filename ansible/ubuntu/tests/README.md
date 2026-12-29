# Disposable Ubuntu reliability tests

Run from the repository root on Linux amd64 with Docker, KVM, the pinned Bun,
network access to the official release archives, and enough disk for a 24 GiB
sparse guest. The guest is the minimum worker (`sizing.minimumWorker` in
`ansible/ubuntu/policy.json`): 2 CPUs, 4 GiB of memory, a 24 GiB disk. This uses an isolated Ubuntu 26.04 VM; it never targets fleet hosts.
The test image is tooling, not a replacement OS image for development machines.

One command runs each test, the way the Ubuntu VM workflow runs it weekly
and before every release:

```sh
bun ansible/ubuntu/tests/run-vm.ts baseline    # applying the baseline, again and after drift
bun ansible/ubuntu/tests/run-vm.ts runtime     # what runs on a converged worker
bun ansible/ubuntu/tests/run-vm.ts boot        # broken kernels and power cuts, with nobody at the console
bun ansible/ubuntu/tests/run-vm.ts bootstrap   # the full SSH bootstrap of HEAD
```

By hand:

```sh
fleet_test_dir=$(mktemp -d)
mkdir -p "$fleet_test_dir/vm" "$fleet_test_dir/verification"
docker build -t personal-fleet-test-tools ansible/ubuntu/tests
bun build ansible/ubuntu/tests/runtime-check.ts --compile --outfile "$fleet_test_dir/verification/verify"
docker run --rm --device /dev/kvm \
  -v "$PWD:/workspace:ro" \
  -v "$fleet_test_dir/vm:/artifacts" \
  -v "$fleet_test_dir/verification:/verification:ro" \
  personal-fleet-test-tools
```

Add `-e FLEET_TEST_DESKTOP=1` to run the desktop image scenario.
It starts from a converged worker, installs a graphical desktop in the
guest and boots it to its display manager, then converges again and checks
the worker ends headless. The Ubuntu VM workflow's desktop option runs this scenario in a separate
job alongside baseline, runtime, boot and bootstrap, each with a 30-minute limit.
`baseline`, `runtime` and `boot` each converge their own guest: the repeated
applies, the reboots, T3 and pressure tests and the damaged boots do not fit
that limit in one.

The harness downloads the latest nightly T3 server archive and verifies the
Ubuntu image against its pin and the T3 archive against the release digest. It generates
fixture SSH identities, trusts only that explicit host key, and uses QEMU's
private forwarded SSH port. It does not mount host credentials, host networking,
the Docker socket, or production application data. All VM logs and fixture keys
remain under the private temporary directory; do not publish that directory.
The runner keeps private artifacts under `~/homelab-vm-evidence/`, outside
the disposable cache cleaned by worker policy. Remove them after diagnosis.
The quiet memory session runs until the observer cleans it up, so slow reclaim
cannot expire its lifetime and masquerade as a pressure kill. Successful hard-cap
containment records the effective OOM policy and child result in
`memory-containment.log`; availability failures retain separate service/journal evidence.
Every run requires a new artifact directory. A directory with an existing
guest disk is refused before boot: a partially modified guest is not a known
fixture. The immutable Ubuntu base image may be copied into a new directory,
but never the guest disk or seed. VM termination is bounded after a failure.

Commit fixture changes before running. The runner checks the host's Bun
against `mise.toml`, Docker access, Git and KVM, then archives committed HEAD
and records the revision and tooling image ID in `vm/setup.json`. It checks
the compiled observer against that same clean revision. The VM mounts the
archive, rather than the live checkout, and uses an explicit Python
entrypoint. The created container holds the image while isolated setup
tests run, so image pruning cannot replace its tooling.

On the guest, the fixture play checks its disposable marker, disables periodic
APT transactions and waits up to fifteen minutes for existing ones to finish.
The baseline enables both timers. Repeat applies leave them running so the
test can detect drift. The fixture stops the timers again before reboot.
It never removes locks or kills package transactions. The normal baseline
repairs interrupted package state. Immediately before memory
verification, read-only gates require the fixture files and observer, idle
and clean package state, zram, the memory controller, and T3's active service
and responding local API. `memory-readiness.json` records those gates.
A failed gate is a setup failure; no memory workload is started. Fix the
setup and use a new artifact directory instead of retrying that guest.

The tracked test covers:

- Real Ansible baseline application, validated sudoers, sleep masks, lingering,
  fresh SSH after reboot, and preserved work.
- Injected owned SSH/power drift and the overrides of an old resource policy,
  repaired and migrated by one more run of the unchanged source baseline,
  followed by a no-change run. A capacity-policy fault refuses changes without
  filling the disk or killing user work.
- A tailnet-only port (`exposure.tailnetOnlyPorts`) declared to the baseline
  beside a public one: the table the play loaded, and the one
  `personal-fleet-firewall.service` loaded after the reboot, drops that port
  under the `tailnet-only` mark. With a fixture service listening on every
  address, the production `worker:exposure` check passes and names the
  listener; it warns of the same listener when the port is not declared, and
  fails with `WORKER_TAILNET_ONLY_RULE_MISSING` for a declared port no loaded
  rule holds. The guest has no tailnet and keeps SSH open, so the check is
  told `publicSsh` to pass and fails with only `WORKER_PUBLIC_SSH_UNDECLARED`
  otherwise. Loopback reaches the service, and a connection that arrives on
  the guest's network interface does not, while the public port beside it
  answers. The table's default policy would close the port there alone: that
  the rule also closes it to containers, and that the tailnet reaches it, are
  **not** shown here.
- The T3 server on a stock server image with no display manager:
  `t3-headless.yml` runs the verified T3 server as a lingering user service, a
  second run changes nothing and keeps its PID, a killed server process is
  restarted by its unit, a stopped server is started by the recovery timer
  within its bound (one minute plus one run of the health script), and after
  a reboot the server was started before anyone logged in, with `~/.t3` kept
  and the administrator policy loaded. The listener sits in the unit's own
  cgroup with its CPU, I/O (after a boot) and memory reserve. A scope started
  with the environment of the server's own process (`systemd-run --user
--scope --slice=app-t3code-agents.slice`, as T3 starts an agent) lands in
  the agents slice the pressure guard watches, under the managed `memory.high`,
  and survives a restart of the server. The baseline apply selects the `web`
  tool profile, and the pinned headless browser it installs loads a page with
  the server's environment and no display. The pinned CLI mints a pairing code
  for the manager, as `homelab` asks it over SSH. The idle probe reads the
  server's state database. After an unclean power cycle on the same disk,
  the loopback API answers on a new boot, the production readiness probe
  records a time within the declared boot limit, and T3 state is preserved.
- With `runtime`, a package installation of somebody else, which holds the lock.
  The package step of the baseline goes on once it ends, and stops with
  `APT_LOCK_CONTENDED` when it does not, without ending it.
- With `runtime` (`job_fixture.py`), jobs no agent started. The kernel ends one
  over SSH that outgrows its limit, and its session goes on. A container and a
  step of `docker build` run in the slice of the Docker engine, with the score
  of an agent. A container has its own limit, or the one it was given, also
  after systemd reloads. Five in a row outgrow the slice and end, while the
  engine and T3 keep their PIDs.
- With `boot` (`boot_fixture.py`), a converged guest that loses what it boots
  from. It boots to SSH with a missing and an unreadable disk in `/etc/fstab`,
  goes on from the last time it knew when its clock starts in 1970,
  restarts out of emergency mode unless somebody left it before, starts
  nothing for the user while the home's own drive is missing and everything
  once it comes, and restarts when a start finds no root filesystem. Then its
  power is cut after each kernel update. One that panics at every start gives
  way after two starts to the last kernel that came up, and is skipped at the
  next power cut; the update after it is tried; and one GRUB cannot load gives
  way in the same start. A stand-in service replaces Tailscale.
- With `boot`, before that (`ups_fixture.py`), a worker on a UPS, which NUT's own
  driver simulates. A second converge changes nothing while no UPS is plugged
  in. A low battery saves uncommitted work, then stops the user's services,
  Docker, a CI job and every timer but the guard's own, the connectivity
  watchdog's and a one-time timer, while SSH goes on. All of it starts again,
  with the unit that systemd stops along with the user's services, although the
  mains come back while the job still stops. A battery that then runs empty
  leaves a guest that starts with all of its work. A UPS that is taken out of
  the declaration during a pause ends it, and nothing of it stays.
- With `FLEET_TEST_DESKTOP=1`, a worker from a Desktop image: the guest
  installs `ubuntu-desktop-minimal` and boots to its display manager with the
  T3 server answering. The baseline then boots it to `multi-user.target`,
  stops the display manager and removes the desktop packages, keeps SSH and
  `cloud-init` (marked manually installed), and the T3 server keeps
  answering. A second apply changes nothing, and after a reboot the worker is
  still headless with the server started before anyone logged in.
- The services that show a fault (`fault-verdict.py`): their timers start each at
  once, one fails and names the fault while the record holds it, and one that
  finds nothing logs nothing. That the hub alerts on it is shown with the pinned
  hub and agent in `features/monitoring/fault-alerts.feature`.
- Pinned stock Beszel hub, missing native Docker/Compose installation, repeated
  no-op, and container restart after reboot.
- Native Beszel agent installation through the production private-variable-file
  adapter, repeated no-op with unchanged PID, bounded crash recovery, and reboot.
  Injected nonsecret connection-setting drift is repaired by the production owner,
  followed by another no-change application.
  Its fixture hub deliberately resolves to guest loopback with no HTTPS listener.
  This proves failure isolation and service lifecycle, **not** authenticated metrics.
- The production boot-policy observer compiled into a disposable test executable
  and run after the guest reboot. That executable is never a deployed service.

Separately, `python3 ansible/monitoring/tests/upstream.py` runs real
pinned Beszel binaries with a disposable loopback hub. It checks supported account
and enrollment APIs, authenticated metrics, preserved registration/fingerprint,
and the supported backup/restore API. It uses no production accounts.

These tests do not prove multi-target manager bootstrap, intended-tailnet
connectivity, private TLS reachability, paired T3 execution, live provider accounts,
off-host disaster recovery, or every hardware/desktop configuration. Track those
separately in Fleet's acceptance issues. Never replace missing evidence with a
mocked pass, or run destructive fault injection against a live development box.

## Full SSH source/tool bootstrap

This opt-in variant calls the production `bootstrapRemote` transport against a
fresh guest. It removes the image's preinstalled Git **inside the disposable VM**
and asserts that Node, Bun, mise and Git are absent. It transfers a Git bundle at
one exact commit, runs the shared installer, requires a passing Ubuntu baseline,
and checks that a missing account roster prevents T3 installation while Git
converges. A local HTTPS roster unblocks the retry. Repeat, drift repair and
post-repair applies check the T3 process, installed Bun, Git signing identity,
SSH identity, managed files and preserved work.
Missing Tailscale/provider credentials and paired T3 acceptance remain incomplete.
The test does not convert those failures into full fleet readiness.

Use a fresh private directory on a disk with at least 20 GiB free (the guest is a
64 GiB sparse disk; do not use a small `/tmp` tmpfs). The tested commit must contain
the implementation. Uncommitted edits are not included in the bundle.

```sh
fleet_test_dir=$(mktemp -d "$HOME/.cache/fleet-bootstrap.XXXXXX")
mkdir -p "$fleet_test_dir/vm" "$fleet_test_dir/source" "$fleet_test_dir/verification"
git rev-parse HEAD > "$fleet_test_dir/source/revision"
git bundle create "$fleet_test_dir/source/source.bundle" HEAD
git show HEAD:bootstrap/fleet-remote-bootstrap.sh > "$fleet_test_dir/source/bootstrap.sh"
bun build ansible/ubuntu/tests/bootstrap-check.ts --compile --outfile "$fleet_test_dir/verification/bootstrap"
docker run --rm --device /dev/kvm \
  -v "$PWD:/workspace:ro" \
  -v "$fleet_test_dir/vm:/artifacts" \
  -v "$fleet_test_dir/source:/bootstrap:ro" \
  -v "$fleet_test_dir/verification:/verification:ro" \
  personal-fleet-test-tools
```

Inspect `bootstrap-result.json` and `bootstrap-repeat-result.json` for redacted
phase evidence. A failed assertion preserves the guest disk for diagnosis and
terminates the VM. Keep fixture keys and raw diagnostic logs private. This is a
single-target production transport test; multi-target promotion and manager
restart/interruption scenarios remain separate gates.

## A fresh machine over SSH (any host with Docker)

The fastest check that a brand-new worker needs nothing but SSH and sudo is a
feature, [`features/fresh-box`](../../../features/fresh-box/fresh-box.feature).
It runs on amd64 and arm64 (including a Mac with Docker Desktop), needs no KVM,
takes about three minutes, and runs on every pull request:

```sh
HOMELAB_TEST_FRESH_BOX=1 bun test features/fresh-box
```

It starts a disposable Ubuntu 26.04 container whose only extras are an SSH
server, a non-root user and `sudo` (it asserts Git, curl, Python, Ansible,
mise, Bun and Node are absent). It authorizes a new key, trusts the machine's
host key, and sends the committed `HEAD` through the production
`prepareBootstrap` and `bootstrapRemote` code over a real SSH connection with
the production options. It passes when the machine reaches node convergence
with the commit, the pinned toolchain, the exact operating system packages and
the fleet configuration in place, and when a second run transfers nothing and
finishes within two minutes. `HOMELAB_TEST_FRESH_BOX=keep` leaves the
container for inspection.

A container has no systemd, Tailscale or Vault login, so the
node checks that need them (baseline services, T3, provider accounts) are
printed, not asserted; the VM tests above cover the OS baseline and T3.
Uncommitted edits are not part of the tested revision.

## Load soak

`FLEET_SOAK_SECONDS=1200 bun ansible/ubuntu/tests/run-vm.ts baseline` replaces
the rest of the baseline run with the load soak: after the T3 server is
installed, agent scopes
start heavy CPU, memory and I/O jobs over 72 worktrees (some with large
untracked trees) while `wip-guard`, the disk GC and the recovery timer run, and
the T3 local API is probed every second. It fails on an unanswered probe or one
above two seconds, a restart by the watchdog, or a stop that needed SIGKILL.
The probe series and the pressure are saved as `soak-*.ndjson` in the artifact
directory. `.github/workflows/soak.yml` runs it every night and for a change
under `ansible/ubuntu/`. `soak_fixture.py` holds what runs in the guest and how
the result is judged, and is tested without a machine (`test_vm_fixture.py`).
