# Runbooks

One entry for every failure code homelab reports: as a check's summary or
the code that opens it, at the start of a refusal, in a bootstrap phase, in
what a script on a machine says, in an Ansible message or in the error of a
workflow a fleet's repository calls. A few are warnings or notes rather than
failures; their entries say so. Each family says what its codes
mean, how to confirm one, the fix (a command or a `converge` that applies
the playbook that owns it) and when to escalate. A code whose fix needs a
person (a login, an approval, a choice) is marked **needs a person**.
`features/rules/runbooks.feature` fails when a code in the source has no
entry here, or a `homelab` command quoted in the documents does not exist.
It reads a code by where it stands, never by the word it ends with.

There are 667 codes; 161 need a person.

## Bootstrap of a new or returning worker

- **Meaning:** The remote bootstrap (`bootstrap/fleet-remote-bootstrap.sh`) stopped before node convergence. It reports the phase and the code, never its output.
- **Confirm:** Run `homelab converge --dry-run` and read the `bootstrap:*` check of the worker; `ssh WORKER` and look under `~/.local/share/personal/fleet`.
- **Fix:** Follow the remedy the check prints, then run `homelab converge`. The bootstrap resumes where it stopped.
- **Escalate:** A platform or architecture code means the machine must be reinstalled with a release [the support matrix](support-matrix.md) lists, on a machine of its own.

- `BOOTSTRAP_CAPACITY_UNVERIFIED`: bootstrap capacity unverified.
- `BOOTSTRAP_DISK_CAPACITY_REQUIRED`: bootstrap disk capacity required.
- `CONFIGURATION_INSTALL_FAILED`: configuration install failed.
- `FLEET_APPROVED_BOOTSTRAP_UNAVAILABLE`: fleet approved bootstrap unavailable.
- `FLEET_STATE_PATH_UNSAFE`: fleet state path unsafe.
- `PLATFORM_UNSUPPORTED`: platform unsupported. **Needs a person.**
- `REMOTE_BOOTSTRAP_EVIDENCE_INVALID`: remote bootstrap evidence invalid.
- `REMOTE_BOOTSTRAP_EXIT_FAILED`: remote bootstrap exit failed.
- `ROOT_DEVELOPMENT_USER_REJECTED`: root development user rejected.
- `UBUNTU_ARCHITECTURE_UNSUPPORTED`: ubuntu architecture unsupported. **Needs a person.**
- `WORKER_ENVIRONMENT_UNSUPPORTED`: worker environment unsupported: a container or WSL2. **Needs a person.**
- `POWER_LOSS_RECOVERY_UNSET`: the firmware exposes a recognized restore-after-AC-loss setting and it is not set to power on. `homelab converge` sets it; the firmware applies it at the next boot, which `worker:reboot` reports. A virtual machine is restarted by its provider and the check does not apply.
- `POWER_LOSS_RECOVERY_UNTESTED`: a warning: Linux cannot read whether the firmware powers this machine on after an outage, and `fleet.json` records no test. Test it once (`docs/operations.md`, “Test that a worker comes back after an outage”). Until then somebody may have to press its power button. **Needs a person.**
- `POWER_LOSS_RECOVERY_FIRMWARE_UPDATED`: a warning: the firmware is not the version the recorded test was made with, and an update can reset the setting. Look at the setting, repeat the test and record it with the new version. **Needs a person.**
- `HARDWARE_CLOCK_BATTERY_EMPTY`: a warning: at a start the clock of a physical worker was behind what it had at a start before, so the battery on its mainboard keeps it no longer. Every outage sets the clock back then, and a Mac also forgets that it has to power on after one. Replace the battery, test the worker once and record the day (`docs/operations.md`, “A clock that starts in 1970”). **Needs a person.**
- `CLOCK_BATTERY_UNOBSERVED`: the journal does not say what the clock had at a start, so the check is skipped. Nothing is known to be wrong.
- `UPS_ON_BATTERY`: a warning: the mains are out and the UPS carries the worker. Nothing to do: the work pauses before the battery is empty (`docs/operations.md`, “A UPS”).
- `UPS_WORK_PAUSED`: a warning: the battery of the UPS ran low, so the agents, the CI jobs, the containers and the timers of the worker stand still. They go on by themselves once the mains have been back for `ups.limits.resumeMinutes`. To work on the battery all the same, run `sudo systemctl stop homelab-ups.timer` on the worker, start what you need, and start that timer again when you are done.
- `UPS_UNMEASURED`: a warning: the guard of the worker has reported nothing for `ups.silentMinutes`, so its work would not pause. Read `journalctl -u homelab-ups.service` on the worker, then run `homelab converge`, which installs the guard again.
- `HARDWARE_UPS_UNREACHABLE`: a warning: the UPS has not answered for `ups.silentMinutes`, so nobody knows how long its battery lasts. Check its USB cable, and that the worker it is plugged into is up. There, `journalctl -u nut-driver@ups.service` names the fault. When only the other workers cannot read it, look whether the tailnet lets them reach port 3493 of that worker. **Needs a person.**
- `HARDWARE_UPS_BATTERY_WORN`: a warning: the UPS says that its battery holds too little. Most last three to five years. Replace it. **Needs a person.**
- `HARDWARE_UPS_OVERLOADED`: a warning: the machines draw more than the UPS can carry, so it cuts all of them once the mains fail. Plug some into another outlet. **Needs a person.**
- `UNATTENDED_RECOVERY_INCOMPLETE`: one or more unattended remote-server recovery mechanisms are missing on the worker (kernel panic/oops/softlockup auto-reboot, systemd hardware watchdog drop-in, a watchdog device systemd has armed (`hardware-watchdog`: on an AMD worker the `sp5100_tco` driver Ubuntu blacklists, loaded by `personal-fleet-hardware-watchdog.service`), GRUB recordfail timeout, flat menu, `fsck.repair=yes`, `panic=`, `rd.shell=0` and `rd.emergency=reboot` (`grub-unattended-boot`), the start of an older kernel when the newest does not come up (`kernel-fallback`), a boot that goes on without a missing disk and restarts out of emergency mode (`emergency-mode`), connectivity self-healing watchdog timer, `core.fsync` and `core.fsyncMethod` in `/etc/gitconfig` (`git-durability`), or `OOMScoreAdjust=-1000` on `ssh` and `tailscaled`). Run `homelab converge` to apply the Ubuntu baseline, then rerun `homelab check --workers`.
- `WORKER_LAN_KEY_MISSING`: a warning: the worker's `~/.ssh/authorized_keys` holds no key, so nobody could log in over the local network while Tailscale is down (`docs/operations.md`, “Reach a worker while Tailscale is down”). Run `homelab converge` on the manager: it authorises the manager's `~/.ssh/id_ed25519.pub` there. If the manager has no such key, make one first (`ssh-keygen -t ed25519`).
- `WORKER_KERNEL_FALLBACK`: a warning: two starts of the newest kernel did not come up, so GRUB starts an older one (`docs/operations.md`, “A kernel update that does not start”). Nothing is broken now, and the next kernel update is tried by itself. Repeated power cuts during a start can also cause it. To try the skipped kernel again, run `sudo grub-editenv /boot/grub/grubenv unset homelab_failed` on the worker and reboot it when no agent turn is running.
- `WORKER_MOUNT_MISSING`: a filesystem of `/etc/fstab` is not mounted; the worker booted without it so that you can log in. A warning when all of them are marked `nofail`. On the worker, run `lsblk --fs` to see whether the disk is there and `journalctl --boot --priority err` to see why it was not mounted. Repair or replace it, or correct `/etc/fstab`, then run `sudo mount --all` and restart what uses it. T3 needs no restart when its home was missing: it starts with the drive. **Needs a person.**
- `WORKER_MOUNTS_UNMEASURED`: a warning: `findmnt` did not list the filesystems. Run `findmnt --fstab` on the worker, repair what it reports in `/etc/fstab`, then rerun `homelab check --workers`.
- `WORKER_UNITS_FAILED`: a warning: a systemd unit of the worker, or of the user who runs the agents, failed and stays that way. On the worker, read why with `systemctl status NAME` and `journalctl --unit NAME`, both with `--user` for a unit “of the user”. Repair it and start it again, or disable one nobody needs (`systemctl disable --now NAME`). **Needs a person.**
- `WORKER_UNITS_RESTARTING`: a warning: a service has restarted `restartLoop.restarts` times or more and has not stayed up for `restartLoop.settledMinutes` since. systemd calls such a service active, and each start costs power and writes to the drive. Its journal says why it ends (`journalctl --unit NAME`, with `--user` for one “of the user”). Repair or disable it. **Needs a person.**
- `WORKER_UNITS_UNMEASURED`: a warning: systemd did not list the units of the worker or of its user. Run `systemctl --failed` and `systemctl --user --failed` on the worker, then rerun `homelab check --workers`.
- `WIFI_POWERSAVE_UNCONFIGURED`: an active NetworkManager Wi-Fi interface is connected, and `/etc/NetworkManager/conf.d/zz-personal-fleet-wifi-powersave.conf` is absent or does not set `wifi.powersave = 2`. Run `homelab converge` (or `homelab repair`) to write the drop-in and reload NetworkManager.
- `WIFI_POWERSAVE_ENABLED`: an active NetworkManager Wi-Fi interface still reports `Power save: on` at runtime. Run `homelab converge` (or `homelab repair`) to disable runtime Wi-Fi power saving and reload NetworkManager.
- `WIFI_POWERSAVE_UNVERIFIED`: a warning: the NetworkManager drop-in disables Wi-Fi power saving, but `/usr/sbin/iw dev <interface> get power_save` could not be read on an active Wi-Fi interface.
- `WORKER_PERFORMANCE_DRIFT`: one or more declared worker performance, cooling or SSD longevity settings (`sysctl-*`, `tcp-bbr`, `nofile-system`, `nofile-user`, `fstrim-timer`, `smartd-*`, `amd-*`, `intel-*`, `apple-*`, `gpu-power-*`) differ from `ansible/ubuntu/policy.json`. Run `homelab converge` (or `homelab repair`) and inspect higher-priority `/etc/sysctl.d/` overrides if a sysctl remains below policy. Confirm the driver supports `power_save` reporting or reconnect the interface.
- `DRIVE_WEARING_FAST`: a warning: at its average wear so far, an NVMe drive reaches its rated endurance in fewer powered-on days than `driveHealth.warnDaysLeft` in `ansible/ubuntu/policy.json`. Compare `wbytes` in `io.stat` under `/sys/fs/cgroup` to find what writes, and move it to another worker or to the RAM-backed `/tmp`. **Needs a person.**
- `DRIVE_HOT`: a warning: an NVMe or SATA drive reached `longevity.thermal.driveWarnC` or accumulated NVMe warning temperature time. Improve chassis airflow or heatsink contact and check what writes heavily to the drive. **Needs a person.**
- `DRIVE_WORN`: a warning: an NVMe drive has used `driveHealth.warnUsedPercent` of its rated endurance. Order a replacement. **Needs a person.**
- `DRIVE_FAILING`: an NVMe or SATA drive reports a critical warning, failed SMART status, media or sector errors, no spare left, critical temperature time, temperature at or above `longevity.thermal.driveFailC`, or its whole rated endurance used. Push the work it holds and replace it. **Needs a person.**
- `DRIVE_HEALTH_UNMEASURED`: a warning: `sudo -n smartctl` could not read a drive. Confirm `worker:sudo` and `worker:package:smartmontools`, then rerun `homelab check --workers`.
- `HARDWARE_HEALTH_UNMEASURED`: a warning: `/usr/local/lib/homelab-hardware-health.py` could not run or returned unreadable telemetry. Run `homelab converge` to install it, then rerun `homelab check --workers`.
- `HARDWARE_GUARD_STALE`: check the worker's homelab-longevity timer and service journal. Restore sensor access and converge. **Needs a person.**
- `DRIVE_ENDURANCE_TREND`: recent wear projects less than a decade of service. Review drive history and plan replacement. **Needs a person.**
- `DRIVE_WRITE_BUDGET_EXCEEDED`: inspect /run/homelab-longevity/status.json and move disposable writes to another drive. **Needs a person.**
- `DRIVE_UNSAFE_SHUTDOWNS`: compare recent counter increases against power and shutdown logs. Verify UPS operation. **Needs a person.**
- `HARDWARE_RUNNING_HOT`: a warning: a physical worker's CPU, GPU, DIMM or NVMe composite temperature reached the `longevity.thermal` warning threshold. Inspect airflow, dust, fans and rack exhaust. **Needs a person.**
- `HARDWARE_OVERHEATING`: a physical worker's CPU, GPU, DIMM or NVMe composite temperature reached the `longevity.thermal` failure threshold. Move active work off the worker and inspect cooling, heatsinks and thermal paste immediately. **Needs a person.**
- `HARDWARE_THERMAL_THROTTLED`: a warning: the kernel recorded CPU thermal throttle events on a physical worker. Inspect cooling, airflow and dust buildup, and review the worker's longevity power/frequency settings (`docs/quiet-operation.md`). **Needs a person.**
- `HARDWARE_COOLING_WORSE`: a warning: last week the CPU of a physical worker was at least `longevity.cooling.warmerC` degrees warmer than in its best week, in hours in which it used the same power. So more work is not the reason. Remove the dust, check that each fan turns and that nothing warms the air the worker takes in, then renew the thermal paste. The warning ends at the latest two weeks after the cooling is back. If the worker stands in a warmer place for good, delete `/var/lib/homelab-longevity/cooling.json`: it measures anew. **Needs a person.**
- `HARDWARE_MEMORY_ECC_CORRECTED`: a warning: EDAC recorded correctable memory errors. Monitor trends and schedule a maintenance window to inspect or replace the affected DIMM. **Needs a person.**
- `HARDWARE_PCIE_ERRORS`: a warning: a device on PCI Express repeated `longevity.pcie.repeatedWarnPerDay` transfers a day or more, or lost one, since the worker started. A repeated transfer does no harm by itself; many of them announce a bad contact, cable or drive. Switch off the worker, and the power supply of an external GPU, and reseat the device and its data cable. If it is a drive and the errors stay, its model may not bear saving power: name it in `ansible/ubuntu/drives.rules` (`docs/quiet-operation.md`). **Needs a person.**
- `HARDWARE_PCIE_UNSEEN`: a warning: the kernel of a worker was started with `pcie_aspm=off` or `pci=noaer`. It gets no reports of PCI Express errors then, so an ailing drive, cable or GPU stays unseen. homelab sets neither option. Find it with `grep -rE 'pcie_aspm|noaer' /etc/default/grub /etc/default/grub.d`, remove it and run `sudo update-grub`: the errors count from the next start on. For a drive that must not save power use `ansible/ubuntu/drives.rules`. **Needs a person.**
- `HARDWARE_GPU_MISSING`: a warning: NVIDIA's tools are installed on a physical worker, and no NVIDIA GPU is on its PCI bus. An external GPU without power while the worker started looks like this. The worker reboots itself once, when it runs no agent turn. If the GPU stays away: switch off the worker and the GPU's own power supply, check the power and data cables (OCuLink, riser), switch the GPU's supply on first, then the worker. After taking a GPU out for good, remove NVIDIA's packages (`apt list --installed '*nvidia*'`). **Needs a person.**
- `HARDWARE_GPU_UNRESPONSIVE`: a warning: an NVIDIA GPU is on the PCI bus, and `nvidia-smi` fails or does not come back. The worker reboots itself once, when it runs no agent turn. If that does not help, read `journalctl -k -b -g 'NVRM|Xid|nouveau'`: another driver holding the card, a kernel without NVIDIA's module, or a fault of the card. **Needs a person.**
- `HARDWARE_GPU_NEEDS_RESET`: a warning: `nvidia-smi` answers, and the driver says that only a reset or a reboot brings a GPU back (“GPU Recovery Action” of `nvidia-smi -q`). The worker reboots itself once, when it runs no agent turn. If the warning returns, read `journalctl -k -g Xid` on the worker and look the number up in NVIDIA's list of Xid errors: it says whether the program, the driver, the connection or the card is at fault. **Needs a person.**
- `HARDWARE_GPU_MEMORY_ERRORS`: a warning: a GPU with ECC switched on counted uncorrectable memory errors since the worker started. What it computed since then can be wrong. It puts spare memory in place of the faulty part when it is reset: reboot the worker when it runs no agent turn. Replace the card if the errors come again. **Needs a person.**
- `HARDWARE_GPU_MEMORY_FAILING`: a warning: spare memory could not take the place of a faulty part of a GPU's memory (“Remapping Failure Occurred” of `nvidia-smi -q -d ROW_REMAPPER`). The card keeps this mark for life. Take it out of use and replace it. **Needs a person.**
- `HARDWARE_GPU_THROTTLED`: a warning: since the worker started, a GPU slowed itself for `longevity.gpu.slowedWarnSeconds` or longer because its core or its memory was too hot (`nvidia-smi -q -d PERFORMANCE`). When its core never was, it was the memory, whose temperature the driver does not give. Check the card's fan, the dust in its heatsink and the airflow around it. The count starts again with the worker. **Needs a person.**
- `HARDWARE_GPU_POWER_BRAKE`: a warning: since the worker started, its power supply told a GPU for `longevity.gpu.slowedWarnSeconds` or longer to slow down (“HW Power Braking” of `nvidia-smi -q -d PERFORMANCE`). Check that supply, the power cables of the card and what else draws from the supply. **Needs a person.**
- `HARDWARE_GPU_LINK_NARROW`: a warning: a GPU is connected with fewer PCIe lanes than it was before in the same place, so models load slower. Switch off the worker and the GPU's own power supply, then reseat the card and its data cable (OCuLink, riser). If fewer lanes are meant, delete `/var/lib/homelab-longevity-gpu/links.json` on the worker: its next start remembers the new number. **Needs a person.**
- `HARDWARE_MEMORY_ERRORS`: EDAC recorded uncorrectable memory errors on a physical worker. Drain workloads and replace the failing memory module. **Needs a person.**
- `SMARTD_UNMANAGED_CONFIG_CONFLICT`: `/etc/smartd.conf` contains custom unmanaged directives that differ from the distribution default. Review and reconcile `/etc/smartd.conf` before letting `homelab converge` schedule periodic SMART self-tests. **Needs a person.**
- `WORKER_DEFAULT_ROUTE_MISSING`: the worker has no IPv4 default route, so outbound internet traffic, T3 Connect tunnels and provider APIs cannot leave the host. Restore the worker's network configuration and rerun `homelab check --workers`. **Needs a person.**
- `WORKER_DEFAULT_ROUTE_BLACKHOLED`: on a multi-homed worker, the highest-priority (lowest-metric) default route cannot reach the internet while an alternate default-route interface can. Direct LAN Tailscale and SSH may still work while T3 Connect and provider turns time out. Raise the offending interface's route metric or disable the dead interface, then rerun `homelab check --workers`. **Needs a person.**
- `WORKER_DNS_FAILED`: outbound IP reachability works on the worker, but DNS resolution failed over the active default route. Inspect `resolvectl status` on the named interface and restore working DNS servers, then rerun `homelab check --workers`. **Needs a person.**
- `WORKER_EGRESS_UNREACHABLE`: outbound HTTPS failed over the active default route and no alternate default route reached the internet. Check the upstream router, modem and local interface connectivity on the worker, then rerun `homelab check --workers`. **Needs a person.**
- `REMOTE_BOOTSTRAP_INCOMPLETE`: the remote bootstrap ended in the phase the check names without a failure of its own: a command of that phase failed, or the run was cut off. No success receipt advanced. Check that no other operation still holds the worker (`FLEET_REMOTE_LOCKED`), then run `homelab converge`.

## Ubuntu packages

- **Meaning:** A package transaction could not run or the package database is inconsistent.
- **Confirm:** `ssh WORKER sudo dpkg --audit` and `sudo apt-get -o Debug::NoLocking=1 check`.
- **Fix:** Let any running package process finish (it is never killed), free disk under `/var`, then run `homelab converge`.
- **Escalate:** An interrupted package run is finished by the next `homelab converge`: the bootstrap and the baseline each run `dpkg --configure -a` once, bounded. APT_STATE_BROKEN and DPKG_INTERRUPTED mean that repair did not clear `dpkg --audit`: a person repairs the packages it names.

- `APT_DISK_FULL`: apt disk full.
- `APT_DNS_UNAVAILABLE`: apt dns unavailable.
- `APT_LOCK_CONTENDED`: apt lock contended.
- `APT_REPOSITORY_UNAVAILABLE`: apt repository unavailable.
- `APT_STATE_BROKEN`: apt state broken. **Needs a person.**
- `DPKG_INTERRUPTED`: dpkg interrupted. **Needs a person.**
- `DISK_TARGET_UNMET`: the collector finished above its disk-use target. Inspect protected data and available capacity.
- `APT_UPDATE_TIMEOUT`: the worker reached the update deadline while refreshing package indexes. Check archive connectivity and contention before retrying.
- `APT_INSTALL_TIMEOUT`: the worker reached the install deadline while fetching or configuring bootstrap packages. Inspect dpkg and retry converge.
- `APT_UPDATE_FAILED`: `apt-get update` for the bootstrap packages failed, and not for a reason that has a code of its own (a held lock, a full disk, DNS, the archive, an interrupted dpkg). On the worker run `sudo apt-get update` to see the error, correct it, then run `homelab converge`. **Needs a person.**
- `APT_INSTALL_FAILED`: the same for installing the bootstrap packages: install them by hand on the worker to see the error, then run `homelab converge`. **Needs a person.**

## The fleet-owned checkout

- **Meaning:** The checkout of the revision on the machine holds changes converge did not make, or its bundle changed in transit.
- **Confirm:** `ssh WORKER git -C ~/.local/share/personal/fleet/revisions/REVISION status`.
- **Fix:** Remove that revisions directory and run `homelab converge`; it is a cache.
- **Escalate:** A digest mismatch that repeats points at the SSH route.

- `SOURCE_CACHE_CHANGED`: source cache changed.
- `SOURCE_CHECKOUT_CONFLICT`: source checkout conflict.
- `SOURCE_DIGEST_MISMATCH`: source digest mismatch.
- `SOURCE_STATUS_FAILED`: source status failed.

## The pinned toolchain

- **Meaning:** mise, the pinned tools, the global mise configuration or the frozen dependencies did not converge.
- **Confirm:** Run `bun bootstrap/doctor.ts --json --worker` in the checkout on the machine, or read the `tool:*` checks of `homelab check`.
- **Fix:** Run `homelab converge`; it resumes. TOOLCHAIN_CONFIG_CONFLICT means another tool owns `~/.config/mise/config.toml`: move it away. TOOLCHAIN_DOWNGRADE (a warning of `tool:mise`) means the machine runs a newer mise than the revision pins: the bootstrap kept it, because `min_version` is a minimum and a checkout with a newer pin needs it. Nothing is to do after a rollback or beside such a checkout; to install the older pinned mise on purpose, run `homelab converge --allow-mise-downgrade`, which asks the bootstrap of every machine it converges for that (for a revision from before the flag reached the bootstrap, run `bash bootstrap/bootstrap.sh --allow-mise-downgrade` in the revision's checkout on that machine, with `--tools-only` on the manager, `--worker --node ID` on a worker).
- **Escalate:** A tool that fails to download from its pinned artifact needs a new pin in `mise.toml` and `mise.lock` (an issue).

- `LAUNCHER_INSTALLATION_FAILED`: launcher installation failed.
- `TOOLCHAIN_AWS_FAILED`: toolchain aws failed.
- `TOOLCHAIN_CONFIG_CONFLICT`: toolchain config conflict.
- `TOOLCHAIN_CONVERGENCE_FAILED`: toolchain convergence failed.
- `TOOLCHAIN_DOWNGRADE`: the machine runs a newer mise than the revision pins, and it was kept.
- `TOOLCHAIN_FROZEN_DEPENDENCIES_FAILED`: toolchain frozen dependencies failed.
- `TOOLCHAIN_MISE_FAILED`: toolchain mise failed.
- `TOOLCHAIN_PATH_CONFIGURATION_FAILED`: toolchain path configuration failed.
- `TOOLCHAIN_T3_FAILED`: toolchain t3 failed.

## The Ubuntu baseline and its services

- **Meaning:** The Ansible baseline (`ansible/ubuntu/baseline.yml`) did not apply, or what it declares is not what the machine runs.
- **Confirm:** Read the `worker:*` and `ubuntu:*` checks of `homelab check --workers`; on the worker, `systemctl status SERVICE`.
- **Fix:** Run `homelab converge`, which applies the baseline in full when its effect no longer verifies.
- **Escalate:** Ownership conflicts (sudoers, SSH, Docker from another distribution) need a person to migrate the other owner first.

- `DISK_FREE_BELOW_FLOOR`: disk free below floor.
- `DISK_FREE_UNREADABLE`: disk free unreadable.
- `DOCKER_OWNER_CONFLICT`: docker owner conflict. **Needs a person.**
- `MEMORY_RESERVE_MISSING`: memory reserve missing.
- `RESOURCE_CAPACITY_REQUIRED`: resource capacity required.
- `OOMD_INACTIVE`: systemd-oomd has stopped.
- `AGENT_PRESSURE_KILL_ENABLED`: the worker user service, an aggregate slice or an active thread slice still enables pressure killing, or its policy could not be measured. Run `homelab converge`; it migrates existing slices and their property overrides without restarting agents. Inspect higher-priority drop-ins if it persists.
- `WORKTREE_REAPER_INACTIVE`: run `homelab converge` to restore the worker’s worktree cleanup timer.
- `WORKER_SWEEP_FAILED`: the short cleanup pass failed. Inspect `journalctl -u personal-fleet-worker-sweep.service` for a timeout or incomplete process inventory. Restore access to host process evidence and run `homelab converge` to restore the service. The next timer retries.
- `WORKTREE_REAPER_FAILED`: inspect `journalctl -u personal-fleet-worktree-reaper.service` on the worker. An unknown result means the reaper could not verify worktree ownership.
- `PRESSURE_GUARD_INACTIVE`: the pressure guard has stopped.
- `PRESSURE_GUARD_WRITABLE`: the pressure monitor lacks verified read-only cgroup access. Run `homelab converge` and check for `ProtectControlGroups=yes` on `personal-fleet-pressure-guard.service`.
- `DISK_GUARD_INACTIVE`: the disk guard has stopped.
- `DISK_GC_TIMER_MISSING`: the disk GC timer is missing, stopped or disabled.
- `DISK_GC_MEMORY_POLICY_STALE`: the effective collector memory limit differs from the bounded Git-maintenance budget in the Ubuntu policy. Run `homelab converge` and inspect service drop-ins if it remains different; the old 512 MiB limit cannot complete representative large-repository maintenance.
- `DISK_GC_RUN_STALE`: the disk GC failed or its timer has not fired for two hours.
- `DISK_GC_INVENTORY_STALE`: cleanup reported its result, but footprint inventory has been pending for over 15 minutes. Inspect the collector service and storage I/O pressure. The reported reclaimed space and cleanup failure count remain available.
- `DISK_GC_NOT_REPORTED`: the disk GC has left no report (`resourceSafety.diskGcReport` in `ansible/ubuntu/policy.json`) since converge installed it, so `ubuntu:disk-gc` is skipped. It reports after its next run, within the hour; one that never does fails `DISK_GC_RUN_STALE`.
- `PACKAGE_STORE_OTHER_FILESYSTEM`: a package store (`~/.local/share/pnpm/store`, `~/.bun/install/cache`) is on another filesystem than the agent worktrees (`~/.t3/worktrees`), so every install copies its packages instead of linking them, and the disk fills faster. `ubuntu:disk-gc` and `manager:disk-gc` warn. Put the store and the worktrees on one filesystem, or unset an override of `pnpm_config_store_dir` or `BUN_INSTALL_CACHE_DIR`. **Needs a person.**
- `WORKTREE_OVERSIZED`: a warning: one agent worktree held at least `resourceSafety.diskGcWorktreeWarnPercent` of its disk when the disk GC last counted. The disk GC keeps a worktree that an agent uses or that holds something saved nowhere else, files Git ignores included, however large it is. Its name says what somebody works on, so the check leaves it out. Run `du -sm ~/.t3/worktrees/*/* | sort -n | tail -3` on that machine to find it. Look at what fills it, often the output of an agent that ended long ago, and delete what nobody needs. The next daily count ends the warning. **Needs a person.**
- `SERVICE_NOT_ENABLED`: service not enabled.
- `SERVICE_NOT_INSTALLED`: service not installed.
- `SERVICE_NOT_RUNNING`: service not running.
- `SERVICE_RESTART_POLICY`: service restart policy.
- `SSH_UNMANAGED_CONFIG_CONFLICT`: ssh unmanaged config conflict.
- `SUDOERS_OWNERSHIP_CONFLICT`: sudoers ownership conflict. **Needs a person.**
- `SUDO_AUTHORIZATION_REQUIRED`: sudo authorization required. **Needs a person.**
- `SWAP_CAPACITY_REQUIRED`: swap capacity required.
- `ZRAM_PRIORITY_MISMATCH`: verify dev-zram0.swap is active with priority above disk swap and reapply converge.
- `ZRAM_RECLAIM_MISMATCH`: reapply converge to restore the VM reclaim settings.
- `ZRAM_CONFIG_DRIFT`: `/etc/systemd/zram-generator.conf` does not match the declared `resourceSafety.zram` size formula. Run `homelab converge` to update it (if active zram already holds pages below target size, `converge` marks a reboot required).
- `JOURNAL_POLICY_DRIFT`: `/etc/systemd/journald.conf.d/60-personal-fleet.conf` differs from the declared journal cap, compression, sync interval or syslog forwarding settings. Run `homelab converge` to restore it.
- `WORKLOAD_EVIDENCE_INTERVAL_DRIFT`: `personal-fleet-workload-evidence.timer` does not match `resourceSafety.t3Workloads.sampleIntervalSeconds`. Run `homelab converge` to update the timer.
- `SWAP_MISSING`: swap missing.
- `TMP_QUOTA_EXHAUSTED`: tmp quota exhausted.
- `APT_LOCK_HELD`: another package process holds the dpkg lock past the wait (unattended updates may be installing). Wait for the update to finish and run `homelab converge` again; the pull retries on its own. Never remove package lock files. A push waits `aptLockLongTimeoutSeconds` (600 s) for the lock, the pull `aptLockTimeoutSeconds` (120 s).
- `UBUNTU_BASELINE_TIMEOUT`: the Ubuntu baseline reached its thirty-minute installation deadline. Inspect snapshot connectivity and package-manager activity before retrying converge. The earlier fifteen-minute budget could expire during cold snapshot downloads.
- `UBUNTU_BASELINE_INCOMPLETE`: ubuntu baseline incomplete.
- `UBUNTU_BASELINE_MISMATCH`: ubuntu baseline mismatch. **Needs a person.**
- `UBUNTU_LINGER_REQUIRED`: ubuntu linger required.
- `UBUNTU_MAINTENANCE_REBOOT_PENDING`: ubuntu maintenance reboot pending.
- `UBUNTU_SESSION_POLICY_PENDING`: ubuntu session policy pending.
- `UBUNTU_SLEEP_POLICY_DRIFT`: ubuntu sleep policy drift.
- `WORKER_RECOVERY_SCRIPT_MISSING`: worker recovery script missing.
- `WORKER_RECOVERY_SETUP_FAILED`: worker recovery setup failed.
- `WORKER_NOT_CONVERGED`: the last recorded worker apply failed or its receipt differs from the approved revision. Follow the reported check and rerun the worker sync.
- `WORKER_RECOVERY_TIMER_INACTIVE`: worker recovery timer inactive.
- `CLOCK_DRIFTING`: the clock is further from the manager's than the warning offset of `clock` in `ansible/ubuntu/policy.json`. The check names the offset. Enable the time service as the remedy says before it becomes CLOCK_SKEWED.
- `CLOCK_NOT_SYNCHRONISED`: the machine is not synchronised to a time source; it fails when no time service is enabled at all. Run `homelab converge`, which enables the time service the baseline declares.
- `CLOCK_SKEWED`: the clock is further from the manager's than the failing offset. TLS, token validation, apt signatures and Vault logins fail with errors that never mention time. Enable the time service as the remedy says, then run `homelab converge`.
- `CLOCK_UNOBSERVED`: the clock synchronisation could not be read, so the check is skipped. Nothing is known to be wrong.
- `INODES_EXHAUSTED`: the worker's file system has almost no free inodes: every new file fails although bytes are free. The hourly disk collector removes idle dependency trees and worktrees under pressure; delete them by hand when it has not.
- `PACKAGE_BELOW_PIN`: a package is missing or older than the version `ansible/ubuntu/policy.json` pins. Run `homelab converge`, which installs the pinned version.
- `PACKAGE_NEWER_THAN_PIN`: an unattended update moved a package past its pin. It is kept: a warning, never undone. The pin is raised in homelab when the snapshot moves.
- `REBOOT_PENDING`: installed updates apply only after a reboot; it fails once the reboot has waited longer than `rebootPendingFailDays`. Past `updates.idleReboot.deadlineDays` it says the reboot waits for your decision: `updates.rebootWhileBusy` in `fleet.json` lets an overdue worker reboot while an agent turn runs. Reboot the worker when no agent turn is running, then confirm it with `homelab check --workers`.
- `UPDATES_NOT_INSTALLING`: the scheduled package list refresh is overdue or Ubuntu updates are pending without a recent unattended upgrade. Run `homelab converge --node NODE` to restore the timers. Check `journalctl -u apt-daily.service` for refresh failures and `journalctl -u apt-daily-upgrade.service` for installation failures. Both use `updates.pendingFailDays` in `ansible/ubuntu/policy.json`.
- `UPDATES_UNMEASURED`: the worker could not list updates or verify a scheduled refresh. Check `apt-get -s dist-upgrade` and `journalctl -u apt-daily.service`. A new worker may still be waiting for its first refresh.
- `WORKER_MANIFEST_DRIFT`: something was installed, removed or changed on the worker outside converge; the check lists the differences. Rebuild the worker with `homelab replace`, or ask for the change to be declared in homelab. **Needs a person.**
- `WORKER_RECOVERY_LAST_RUN_FAILED`: the last run of `personal-worker-recovery.service` did not succeed; the check names its result. On the worker, `systemctl --user status personal-worker-recovery.service` and `journalctl --user -u personal-worker-recovery.service`, then run `homelab converge`.
- `SSH_CONFIG_REJECTED`: `sshd -t` refused the complete SSH configuration with the fragments converge wrote. The previous fragments were restored and sshd was not reloaded, so the worker serves SSH as before. On the worker `sudo sshd -t` names the line; it is usually another fragment under `/etc/ssh/sshd_config.d` that a person corrects before `homelab converge` is run again. **Needs a person.**

On workers, `systemd-run --user` services and scopes and the browsers agents
start share the T3 agents' memory budget. Sustained memory pressure asks the
worktree reaper to clean up processes left by settled threads. Inspect
`journalctl -u personal-fleet-worktree-reaper.service --since yesterday`
for cleanup decisions. The pressure monitor only reads cgroups. It reports
the largest consumer during sustained stalls. The 24-hour history can still
include workload stops made before an upgrade.
The same check counts systemd-oomd agent kills separately. A kill during a
build can come from the former nested slice pressure policy, even below its
memory cap. Run `homelab converge` to migrate that policy before retrying
sessions; inspect `sudo journalctl -u systemd-oomd --since yesterday` for
remaining ancestor-policy or swap-exhaustion kills. An unavailable journal
warns instead of claiming no kills.

Inspect `journalctl -u personal-fleet-pressure-guard --since yesterday` for
the largest consumer, pressure samples and `worker_cooling` changes. Each names
the hottest sensor, its reading and the speed it leaves.
While a worker is [slowed for its temperature](ubuntu-sync.md#machine-policy-by-platform),
`/run/personal-fleet-pressure-guard/clock` holds the percentage of the clock's
ceiling, and `target` that of the CPUs for all agents together. Check actual changes with
`journalctl -u personal-fleet-agent-cooling --since yesterday` and read
`cpu.max` under the agent slice as the worker user with
`cat "/sys/fs/cgroup$(systemctl --user show app-t3code-agents.slice -p ControlGroup --value)/cpu.max"`.
The two numbers give the CPU time budget and period in microseconds.
A first field of `max` means the slice has no local cap. If adjustment
fails, check the oneshot journal and run `homelab converge` to repair
the service. During a stall,
connect with `ssh -t WORKER bash --noprofile --norc` and inspect
`memory.current` and `cpu.stat` on the T3 agent scopes. To stop a confirmed
runaway, write `1` to that agent scope’s `cgroup.kill`.

## Worker size and features

- **Meaning:** The machine is smaller than the minimum worker (`sizing.minimumWorker` in `ansible/ubuntu/policy.json`), more agent sessions run than its memory policy supports, something homelab installed for a feature that is now off is still there, or the worker is not headless: it boots to a graphical target, runs a display manager or keeps desktop packages (`headless` in `ansible/ubuntu/policy.json`, applied by `ansible/ubuntu/tasks/headless.yml`).
- **Confirm:** `homelab converge --dry-run` shows the `platform:worker-size` check of each worker and, under the plan, what turning a feature off removes; `homelab check --workers` shows `worker:features`, `worker:headless` and `worker:agent-sessions`. On the worker, `systemctl get-default` and `apt-get --simulate remove` of the declared desktop packages show what converge would do.
- **Fix:** Resize a machine below the minimum, then run `homelab converge`; nothing was installed on it. For a feature removal or a desktop that is still there, run `homelab converge` again. For too many sessions, finish some or move work to a larger worker; to have the worker refuse sessions above a number you choose, declare `agentSessionLimit` in `fleet.json`.
- **Escalate:** A package another package depends on stays installed until a person removes that one. A desktop removal apt says would take a protected package is refused and needs a person.

- `AGENTS_OVER_CAPACITY`: the kernel measured a simultaneous agent-slice peak above the worker’s memory budget, or an older probe supplied only a session count above its estimated capacity. Inspect current memory pressure before moving sessions.
- `AGENT_PEAK_PROJECTION`: individual peaks would exceed the budget if repeated together. The probe has no simultaneous measurement. Inspect the enclosing slice’s memory peak before changing capacity.
- `AGENT_SESSION_LIMIT_EXCEEDED`: the number of scopes exceeds the declared session limit. Inspect the counted scopes and finish excess sessions.
- `AGENT_SESSION_LIMIT_INACTIVE`: agent session limit inactive: `fleet.json` declares `agentSessionLimit` for the worker and the worker does not hold it, so it refuses no session. The summary says which: the user unit `personal-fleet-agent-session-limit.service` is not running, runs with another number, or the kernel holds another limit (`cgroup.max.descendants`) on the slice T3 starts agents in. Run `homelab converge`; on the worker, `systemctl --user status personal-fleet-agent-session-limit.service` shows why the unit stopped.
- `ACCOUNT_PASSWORD_HASH_INVALID`: the value stored as `account-password-hash` is not a crypt(3) hash (`$6$…` or `$y$…`), so it was not given to any account. Store a hash, never the password: `openssl passwd -6` reads the password from standard input. Then run `homelab converge`. **Needs a person.**
- `ACCOUNT_PASSWORD_DIFFERS`: root or the developer account (named in the summary) still has another password after converge applied the fleet's hash, or the accounts could not be read with `sudo -n`. Run `homelab converge --node <worker>` and read the account-password playbook output; the hash is never printed.
- `WORKER_DESKTOP_PRESENT`: the worker is not headless: the summary names the graphical boot target, the running display manager or the desktop packages it keeps. Run `homelab converge`, which boots it to `multi-user.target`, stops the display manager and removes the declared desktop packages.
- `WORKER_PACKAGES_UNNEEDED`: a warning. The worker keeps packages nothing installed needs any more (the summary counts them and names the first few), so it differs from the other workers. Converge removes them within the hour (a worker re-applies its policy every `pullAgent.driftCheckMinutes`); run `homelab converge` to do it now.
- `WORKER_ORPHAN_REMOVAL_REFUSED`: removing the packages nothing needs would also remove a package the policy protects or pins, or install one; the message names them and nothing was removed. Converge marks protected and pinned leftovers as manually installed first, so this means apt resolved something unexpected: inspect `apt-get --simulate autoremove --purge` on the worker and decide. **Needs a person.**
- `WORKER_DESKTOP_REMOVAL_REFUSED`: removing the declared desktop packages would also remove a package the policy protects (the kernel, boot loader, firmware, SSH, Tailscale, networking, cloud-init, the keyring) or one homelab pins; the message names them and nothing was changed. Decide whether the machine keeps or loses those, remove what depends on them by hand, then rerun converge. **Needs a person.**
- `WORKER_FEATURE_REMOVAL_INCOMPLETE`: worker feature removal incomplete: a Docker package or the docker group membership is still there with containers off.
- `WORKER_SIZE_BELOW_MINIMUM`: worker size below minimum: less memory, disk or CPUs than the minimum worker. **Needs a person.**

## Containers on a worker

- **Meaning:** `worker:docker-run` could not start the pinned container or build a one-line image as the worker user.
- **Confirm:** On the worker, as that user: `docker run --rm --network none --pull never IMAGE true`, with IMAGE from `dockerSmokeTest` in `ansible/ubuntu/policy.json`.
- **Fix:** Run `homelab converge`: it starts the engine, adds the user to the docker group and caches the image. A session started earlier keeps its old groups: restart it.
- **Escalate:** A cgroup or runtime failure that survives a reboot is an issue.

- `DOCKER_BUILD_FAILED`: docker build failed.
- `DOCKER_DAEMON_UNREACHABLE`: docker daemon unreachable.
- `DOCKER_DISK_FULL`: docker disk full.
- `DOCKER_RUN_FAILED`: docker run failed.
- `DOCKER_RUN_TIMEOUT`: docker run timeout.
- `DOCKER_SMOKE_IMAGE_MISSING`: docker smoke image missing.
- `DOCKER_SOCKET_ACCESS_DENIED`: docker socket access denied.

## Exposure of a worker

- **Meaning:** Something on the worker is reachable from outside the tailnet, or could be: the fleet firewall (`ansible/ubuntu/tasks/firewall.yml`) is not loaded or kept SSH open, a service listens beyond loopback and the tailnet (`worker:exposure`), or the manager reached a fleet port on the worker's public address (`worker:public-reachability`). The exposure policy is `exposure` in `fleet.json` (fleet-wide under `worker`, per worker beside `network`).
- **Confirm:** On the worker: `sudo nft list table inet personal_fleet`, `sudo ss -H -l -n -t -u -p` and `sudo sshd -T | grep -E 'passwordauthentication|permitrootlogin'`. From the manager: `homelab check --workers`.
- **Fix:** Run `homelab converge`. It closes SSH beyond the tailnet only when the manager's session arrives over the tailnet: point the worker's SSH alias at its tailnet name first. Bind a service to `127.0.0.1` or the tailnet address, or declare its port in `publicPorts`. A service that cannot bind one address, such as a remote desktop, is declared in `tailnetOnlyPorts` instead: that opens nothing, and the next `homelab converge` loads the rule that holds the port to loopback and the tailnet.
- **Escalate:** A firewall the tailnet path could not verify (the previous rules are back) needs `tailscale status` on the worker; a public SSH port is opened on purpose only with `publicSsh`, by a person.

- `FIREWALL_RULES_REJECTED`: firewall rules rejected by `nft --check`; the previous rules stay loaded.
- `FIREWALL_TAILNET_UNVERIFIED`: the tailnet path did not answer a new probe after the rules loaded; the previous rules were restored.
- `FIREWALL_UNMANAGED_CONFLICT`: `/etc/personal-fleet/firewall.nft` exists without the fleet's marker. **Needs a person.**
- `SSH_HARDENING_OVERRIDDEN`: `sshd -T` still allows passwords or root login: an earlier fragment or a Match block wins. **Needs a person.**
- `SSH_NO_KEY_AUTH_LOCKOUT_REFUSED`: neither `authorized_keys` nor native Tailscale SSH is configured, so converge refused to disable password authentication to prevent SSH lockout. **Needs a person.**
- `WORKER_AGENT_LISTENER_UNRESTRICTED`: a process an agent started (in its `t3code-<agent>-<id>.scope`), such as a development server, listens beyond loopback and the tailnet outside the allow-list. It is no fleet service and converge does not change it; it warns or fails by `otherListeners`. Have the agent bind it to `127.0.0.1` or stop it, or declare its port in `publicPorts`; it ends with the agent session.
- `WORKER_EXPOSURE_UNOBSERVED`: the addresses, sockets or firewall could not be read with `sudo -n`.
- `WORKER_FIREWALL_INACTIVE`: the fleet firewall is not loaded.
- `WORKER_LISTENER_UNRESTRICTED`: a socket listens beyond loopback and the tailnet outside the allow-list; the summary names the port and the owning unit. A fleet service fails; another warns or fails by `otherListeners`. What an agent started is reported as `WORKER_AGENT_LISTENER_UNRESTRICTED` instead.
- `WORKER_PUBLIC_PORT_UNRESTRICTED`: the manager connected to SSH, T3 or the monitoring port on the worker's public address.
- `WORKER_PUBLIC_SSH_UNDECLARED`: SSH is still open beyond the tailnet without `publicSsh`, because no session over the tailnet proved the manager's path. **Needs a person.**
- `WORKER_TAILNET_ONLY_RULE_MISSING`: a service listens on a port of `tailnetOnlyPorts`, but the loaded table has no `tailnet-only` rule that drops that port; the summary names the port and the owning unit. Run `homelab converge`.

## Headless browser on a worker

- **Meaning:** `worker:browser` could not launch the pinned headless Chromium of the web tool profile.
- **Confirm:** On the worker run the headless shell under `/opt/personal-fleet/browser/` with `--headless --no-sandbox --dump-dom about:blank`.
- **Fix:** Run `homelab converge`, which installs the pinned libraries and build and unpacks a damaged build again (`ansible/ubuntu/tasks/browser.yml`).
- **Escalate:** A missing library the policy does not list is an issue: the list needs it.

- `BROWSER_LAUNCH_FAILED`: browser launch failed.
- `BROWSER_LAUNCH_TIMEOUT`: browser launch timeout.
- `BROWSER_LIBRARY_MISSING`: browser library missing.
- `BROWSER_NOT_INSTALLED`: browser not installed.

## Git identity and pushing

- **Meaning:** Commits on the node would carry the wrong author, would not be signed although `git.signing` is declared, or git cannot authenticate to GitHub on its own.
- **Confirm:** On the node, from `/`: `git config --show-origin --get-all user.name` (both per-user files, `~/.gitconfig` winning), and `printf "protocol=https\nhost=github.com\n\n" | GIT_TERMINAL_PROMPT=0 git credential fill >/dev/null`.
- **Fix:** Declare the `git` block in `fleet.json` and run `homelab converge` (`ansible/github/git.yml`). Remove lines in `~/.gitconfig` that override it: `user.name`, `user.email`, or a GitHub credential helper other than `gh auth git-credential` (the one `gh auth setup-git` writes may stay). Do this before declaring the block: an override fails `git:configuration`, which stops the rollout at the canary.
- **Escalate:** GIT_REMOTE_REFUSED means the fleet account lost access to the declared repository: a person grants it. GitHub shows signed commits as verified only once a person adds each node's `~/.ssh/homelab-git-signing.pub` to the account as a signing key.

- `GIT_CONFIGURATION_INCOMPLETE`: git configuration incomplete.
- `GIT_CREDENTIAL_HELPER_MISSING`: git credential helper missing.
- `GIT_IDENTITY_MISMATCH`: git identity mismatch.
- `GIT_IDENTITY_MISSING`: git identity missing.
- `GIT_IDENTITY_OVERRIDDEN`: git identity overridden.
- `GIT_IDENTITY_UNDECLARED`: git identity undeclared.
- `GIT_REMOTE_REFUSED`: git remote refused. **Needs a person.**
- `GIT_REMOTE_UNREACHABLE`: git remote unreachable.
- `GIT_SIGNING_FAILED`: git signing failed: the node's own key is missing or cannot sign without a prompt.
- `GIT_SIGNING_MISSING`: git signing missing.
- `GIT_SIGNING_OVERRIDDEN`: git signing overridden.
- `GITHUB_GIT_CREDENTIAL_MISSING`: git does not take its GitHub credential from `gh`, so a push asks for a password or fails. Declare the `git` block and run `homelab converge`; on a manager with a personal login, `gh auth setup-git`.

## GitHub sign-in

- **Meaning:** A node is not signed in to GitHub from the stored `github-token`, or the token belongs to another login. See [GitHub sign-in](github.md).
- **Confirm:** The `worker:github-sync` and `github:*` checks of `homelab check --workers`; on the node, `gh auth status`.
- **Fix:** Run `homelab state --github-token` in a terminal on the manager, or put a valid token for `worker.githubLogin` in the store as `github-token` yourself and run `homelab converge` (a worker also retries every ten minutes).
- **Escalate:** A missing login or a token issued for another account needs a person to declare the login or issue a new token.

- `GITHUB_LOGIN_MISMATCH`: github login mismatch. **Needs a person.**
- `GITHUB_TOKEN_MALFORMED`: what was typed at `homelab state --github-token` is not a token; nothing was sent or stored. Repeat the command and paste the token. **Needs a person.**
- `GITHUB_TOKEN_NOT_STORED`: the secrets provider refused the token `homelab state --github-token` verified. Give `worker.vaultUser` write access to the document that holds `github-token`, or make the secrets directory writable, and repeat it. **Needs a person.**
- `GITHUB_TOKEN_READ_BACK_MISMATCH`: the secrets provider took the token and returned another value or none, so no worker was told to use it. Look for another writer of that document, or a login that may write but not read it, then repeat `homelab state --github-token`. **Needs a person.**
- `GITHUB_SIGN_IN_UNCONFIRMED`: the token is stored, but a worker did not answer or did not say whether it signed in. It signs in by itself within ten minutes of being back; `homelab check --workers` confirms it.
- `GITHUB_LOGIN_UNDECLARED`: github login undeclared. **Needs a person.**
- `GITHUB_SIGN_IN_FAILED`: github sign in failed.
- `GITHUB_TOKEN_MISSING`: github token missing.
- `GITHUB_TOKEN_REJECTED`: github token rejected.
- `GITHUB_UNREACHABLE`: github unreachable.
- `GITHUB_ORG_MEMBERSHIP_MISSING`: the fleet login is not an active member of an organisation the fleet declares; the check names it. Someone who administers the organisation adds the login. **Needs a person.**
- `GITHUB_PERMISSION_MISSING`: the token lacks a declared scope or cannot push to a declared repository; the check names each. Issue a token with them, store it as `github-token` and run `homelab converge`. **Needs a person.**
- `GITHUB_RATE_LIMIT_LOW`: little of the login's hourly request limit is left; the check names what remains and when it resets. Wait for the reset, or give every node its own credential (`github.credential` set to `per-node`).
- `GITHUB_SCOPES_NOT_OBSERVABLE`: the token reports no scopes (a fine-grained token), so the declared scopes cannot be compared; the declared repositories were checked instead. A warning with nothing to fix.
- `GITHUB_SSO_AUTHORIZATION_REQUIRED`: an organisation requires single sign-on and the token is not authorised for it; the check names the organisation. Authorise the token in the GitHub settings (Configure SSO). **Needs a person.**
- `GITHUB_TOKEN_EXPIRING`: the stored token expires within days; the check names the instant. Issue a new token, store it as `github-token` and run `homelab converge` before then: every node adopts it while the old one still works. **Needs a person.**
- `GITHUB_TOKEN_EXPIRING_SOON`: the same, earlier: a warning that leaves time to issue the next token. **Needs a person.**
- `GITHUB_TOKEN_STALE`: the node still signs requests with a token the store no longer holds. Run `homelab converge`; a worker also adopts the stored token within ten minutes.
- `GITHUB_WORKFLOW_CLEANUP_FAILED`: the workflow probe passed but left a branch or pull request on the sandbox repository; the check names them. Close the pull request and delete the branch.
- `GITHUB_WORKFLOW_FAILED`: the workflow probe (clone the sandbox, push a branch, open a draft pull request, read its checks, comment) stopped at the step the check names. Follow the remedy of that step.
- `GITHUB_NOT_SIGNED_IN`: `gh` on the node is signed in to no account (`github:principal`). A worker is signed in by `homelab converge` with the stored `github-token`. A manager with a personal login (`github.manager`) is signed in by a person with `gh auth login`: homelab never replaces a personal login.
- `GITHUB_SYNC_UNREPORTED`: the sign-in job of the node (`bootstrap/worker-github.ts`) ended without a result `github:sync` can read. Run `homelab converge` again; when it repeats, run the job on the node as the remedy says to see its result line.

## Actions runners

- **Meaning:** A worker is not running the fixed count `github.runners` declares, or the manager is still running the old listener.
- **Confirm:** `github:runners` from `homelab check` on the manager, and `homelab runners --dry-run`. The old listener job is `dev.homelab.actions-runners`, and it is not loaded.
- **Fix:** Run `homelab converge`. It installs the pinned runner on each worker, starts a runner that is already registered, registers one that is not, and unloads the old listener. Only workflows listed in `github.runners.workflows` can target the namespace with `runs-on`.
- **Escalate:** Storing the App private key, or a worker that is not x86_64 or aarch64, needs a person.

- `GITHUB_RUNNERS_LISTENER_LOADED`: the old listener job is still loaded. Run `homelab converge` on the manager. It unloads `dev.homelab.actions-runners`.
- `GITHUB_RUNNERS_KEY_MISSING`: the manager can read its secrets and `github-runners-app-key` is not among them. Store the GitHub App private key (Vault field `GITHUB_RUNNERS_APP_KEY`) for the manager only, then run `homelab converge`. **Needs a person.**
- `RUNNER_TOKEN`: the manager could not mint a registration token from the App. Run `homelab converge`. When it repeats, confirm the App is installed and its key is the one in the store. **Needs a person.**
- `RUNNER_ARCH`: the worker is not x86_64 or aarch64, so the pinned actions runner has no archive for it. Move the worker to one of those architectures. **Needs a person.**
- `RUNNER_INSTALL_MISSING`: the worker has no pinned runner install. Run `homelab converge`.
- `RUNNER_HELPER_MISSING`: the worker has no runner helper. Run `homelab converge`.
- `RUNNER_PRIVILEGE`: the runner helper was not allowed to run as root. Run `homelab converge`, which installs the helper.
- `RUNNER_REQUEST`: the helper refused the request: a name, an index, or a label that does not match. Run `homelab converge`. When it repeats, it is an issue.
- `RUNNER_NAME`: a declared runner name is longer than GitHub allows. Shorten `globalNamespace`, `name`, or the worker id. **Needs a person.**
- `RUNNER_START_FAILED`: the runner process did not stay up. Run `homelab converge` and read the worker's journal for `homelab-actions-runner`.
- `RUNNER_UNIT_UNHEALTHY`: a declared static runner systemd unit on the worker is inactive, not enabled for boot, or not set to restart unconditionally. Run `homelab converge` on the manager and inspect the worker's journal for `homelab-actions-runner`.
- `RUNNER_SLICE_OWNER_CONFLICT`: an unmanaged systemd slice already owns the CI resource limits. Inspect homelabci.slice and move the conflicting unit before converging again.
- `RUNNER_APPLY_FAILED`: the worker helper answered with something other than a result it is allowed to report. Run `homelab converge`.
- `RUNNERS_GROUP_ACCESS`: converge could not create or narrow the declared runner group. Run `homelab converge`. When it repeats, confirm the App can manage runner groups.
- `RUNNERS_GROUP_UNREADABLE`: verify App access to organisation runners and repository metadata. Check for ambiguous names, incomplete listings, inherited groups or a protected group. Choose a dedicated writable group.
- `RUNNERS_GROUP_WIDE`: the group is missing or its visibility, public access or exact workflow refs differ from policy. Run `homelab converge`.
- `RUNNERS_GROUP_REPOSITORIES`: the selection differs from the repositories in `github.runners.workflows`. Run `homelab converge`.
- `RUNNERS_GROUP_MEMBERSHIP`: a declared registration is in another group. Wait for active jobs to finish, resolve duplicate runner names and run `homelab converge`.

## Tailscale

- **Meaning:** A machine is not on the tailnet as the fleet declares it.
- **Confirm:** `tailscale status` on the machine and `homelab tailnet`.
- **Fix:** Sign the machine in (`sudo tailscale up` on a worker, the app on the manager), then run `homelab converge`.
- **Escalate:** Logins and device approvals need a person.

- `TAILSCALE_DEVICE_REPLACED`: tailscale device replaced. **Needs a person.**
- `TAILSCALE_ENROLLMENT_REQUIRED`: tailscale enrollment required. **Needs a person.**
- `TAILSCALE_IDENTITY_CONFLICT`: tailscale identity conflict. **Needs a person.**
- `TAILSCALE_INTERACTIVE_AUTHORIZATION_REQUIRED`: tailscale interactive authorization required. **Needs a person.**
- `TAILSCALE_KEY_EXPIRY_UNOBSERVED`: tailscale key expiry unobserved.
- `TAILSCALE_LOGIN_REQUIRED`: tailscale login required. **Needs a person.**
- `TAILSCALE_NODE_MISSING`: tailscale node missing.
- `TAILSCALE_NODE_OFFLINE`: the worker is off, or off the tailnet. If it has power, [log in over the local network](operations.md#reach-a-worker-while-tailscale-is-down) and see what `tailscale status` says there.
- `TAILSCALE_SETUP_OR_LOGIN_REQUIRED`: the Tailscale play stopped on no code of its own and the worker is not logged in to the tailnet. Declare `tailnet` in `fleet.json` so `homelab converge` enrols it with a single-use key, or sign it in (`sudo tailscale up`). **Needs a person.**
- `TAILSCALE_CONFIGURATION_INCOMPLETE`: the Tailscale play stopped on no code of its own while the worker is logged in and running: a package source or the daemon failed. Run `homelab converge` again; when it repeats, apply `ansible/ubuntu/tailscale.yml` of the approved revision on the worker to see the task that stops.
- `TAILSCALE_SOURCE_OWNER_CONFLICT`: tailscale source owner conflict. **Needs a person.**
- `TAILSCALE_UPGRADE_PENDING`: Tailscale on the worker is older than its pin, and a converge never upgrades an active VPN because a restart of tailscaled can drop the SSH session. Run `homelab converge --maintenance-reboot`: it upgrades Tailscale to the pin in a detached unit on the worker (`ansible/ubuntu/tailscale-upgrade.yml`), waits for the worker to answer again and converges it once more. **Needs a person.**
- `TAILSCALE_KEY_EXPIRES_SOON`: the node key of the machine expires in the days the check names, and the machine leaves the tailnet when it does. Disable key expiry for a worker in the Tailscale admin console or tag it; renew the manager's with `tailscale up --force-reauth`. **Needs a person.**
- `TAILSCALE_KEY_EXPIRED`: the node key of the machine has expired and the machine has left the tailnet. Renew the manager's with `tailscale up --force-reauth`; re-join a worker as [Tailscale key expiry](operations.md#tailscale-key-expiry) describes, then disable key expiry for it or tag it. **Needs a person.**

## A new worker with no hands on it

- **Meaning:** A machine created without a person (from a pipeline or infrastructure-as-code) could not be enrolled, joined to the tailnet, given its account or brought to ready in one run: its first boot is still running or failed, the tailnet control plane refused a key, the image lets only root in and the account could not be created, or its first-converge or maintenance reboot did not happen.
- **Confirm:** The `bootstrap:first-boot`, `tailscale:enrolment-key`, `worker:account` and `worker:reboot` checks of the report `homelab converge --json` prints, or the `tailscale:device` check of `replace` and `retire` and the `tailscale:leftover` check of `homelab check`, which ask the same control plane; on the worker, `cloud-init status --long`.
- **Fix:** FIRST_BOOT_PENDING and WORKER_REBOOT_BUSY clear on their own: run `homelab converge` again later. A TAILNET code names what to fix in `tailnet` of `fleet.json` or in the secret `tailnet-admin`; then run `homelab converge`.
- **Escalate:** A first boot that failed means the image or its user data is wrong: recreate the machine. A root login that cannot create the declared account needs a person on the machine (`useradd --create-home --shell /bin/bash --groups sudo USER`).

- `FIRST_BOOT_FAILED`: first boot failed: cloud-init ended in an error. **Needs a person.**
- `FIRST_BOOT_PENDING`: first boot pending: cloud-init still runs; retryable.
- `TAILNET_ADMIN_REQUIRED`: tailnet admin required: fleet.json declares tailnet without the secret. **Needs a person.**
- `TAILNET_CONTROL_DENIED`: tailnet control denied the tailnet-admin credential. **Needs a person.**
- `TAILNET_CONTROL_REJECTED`: tailnet control rejected the request (tag or user). **Needs a person.**
- `TAILNET_CONTROL_RESPONSE_INVALID`: tailnet control response invalid.
- `TAILNET_CONTROL_UNAVAILABLE`: tailnet control unavailable.
- `TAILNET_KEY_DELIVERY_FAILED`: tailnet key delivery failed.
- `TAILNET_KEY_INVALID`: tailnet key invalid.
- `WORKER_ACCOUNT_CREATION_FAILED`: worker account creation failed. **Needs a person.**
- `WORKER_ACCOUNT_ROOT_REQUIRED`: worker account root required. **Needs a person.**
- `WORKER_ACCOUNT_UNDECLARED`: worker account undeclared in workers[].network.user. **Needs a person.**
- `WORKER_REBOOT_BUSY`: worker reboot busy: an agent turn runs.
- `WORKER_REBOOT_FAILED`: worker reboot failed.
- `WORKER_TAILSCALE_UPGRADE_FAILED`: the Tailscale upgrade of a maintenance run did not complete, or the worker did not answer again within 10 minutes; the workers after it wait. Read `journalctl -u homelab-tailscale-upgrade` on the worker, then run `homelab converge --maintenance-reboot` again.

## T3 Code

- **Meaning:** The native T3 server or desktop app, its policy, its private route did not converge or verify.
- **Confirm:** The `t3:*` checks of `homelab check`.
- **Fix:** Run `homelab converge`. A MIGRATION or MAINTENANCE code names a one-time step in its remedy.
- **Escalate:** Set `t3.pairOnEnrollment` to true in fleet.json to authorize first pairing during sync for enrolled workers. When omitted, interactive sync asks once for the worker and carries out the approved pairing. False keeps first pairing in T3 Settings (Connections). Relinking a previously recorded peer still requires an explicit replacement or manual pairing. A replaced worker is paired by `homelab replace` or the next `homelab converge` (`t3:link`).

- `T3_LEGACY_PROVIDERS_PENDING`: a warning of `t3:legacy-providers` on a preview: T3 still holds provider instances an earlier release of the fleet added, which run launchers that no longer exist. `homelab converge` removes them once and the warning goes.
- `T3_LEGACY_PROVIDERS_UNREADABLE`: `t3:legacy-providers` could not read or rewrite T3's settings. Remove the provider instances the fleet once added from `~/.t3/userdata/settings.json` by hand, then delete `~/.t3/userdata/personal-managed.json`. **Needs a person.**
- `MANAGER_T3_LINK_UNVERIFIED`: check the manager's private link to the enrolled worker in T3 Connections. Renew expired access or approve first pairing for a missing link. See [private T3 access and Connect](operations.md#private-t3-access-and-connect).
- `T3_BASELINE_PREREQUISITES_REQUIRED`: t3 baseline prerequisites required.
- `T3_CHECKSUM_MISMATCH`: t3 checksum mismatch.
- `T3_RECOVERY_IN_PROGRESS`: another recovery holds the lock. The next timer tick remeasures the service.
- `T3_DOWNLOAD_UNAVAILABLE`: the nightly feed, complete release digests or download are unavailable. Check access to GitHub and retry after publication finishes.
- `T3_ENVIRONMENT_IDENTITY_CHANGED`: t3 environment identity changed.
- `T3_EXECUTABLE_FAILED`: t3 executable failed.
- `T3_EXECUTABLE_OWNER_CONFLICT`: t3 executable owner conflict. **Needs a person.**
- `T3_EXTRACTION_FAILED`: t3 extraction failed.
- `T3_MANAGER_ENDPOINT_REJECTED`: t3 manager endpoint rejected.
- `T3_MANAGER_ENDPOINT_UNREACHABLE`: t3 manager endpoint unreachable.
- `T3_MANAGER_IDENTITY_UNVERIFIED`: t3 manager identity unverified.
- `T3_MANAGER_ORIGIN_UNRESTRICTED`: t3 manager origin unrestricted.
- `T3_MANAGER_ORIGIN_UNVERIFIED`: t3 manager origin unverified.
- `T3_POLICY_OWNER_CONFLICT`: t3 policy owner conflict. **Needs a person.**
- `T3_POLICY_RESTART_FAILED`: t3 policy restart failed.
- `T3_POLICY_RESTART_PENDING`: the running T3 has not loaded the staged policy and its restart waits for agent turns to end; the remedy says how long it has waited and when its deadline falls. See `T3_RESTART_PENDING`.
- `T3_POLICY_STAGE_FAILED`: t3 policy stage failed.
- `T3_PRIVATE_IDENTITY_REQUIRED`: t3 private identity required.
- `T3_PRIVATE_ROUTE_CONFLICT`: t3 private route conflict.
- `T3_PRIVATE_ROUTE_REQUIRED`: t3 private route required.
- `T3_PRIVATE_ROUTE_UNVERIFIED`: t3 private route unverified.
- `T3_BACKGROUND_ACTIVITY_DRIFT`: the T3 on this machine runs another background activity profile than `t3.backgroundActivity` (or the worker's own `backgroundActivity`) declares in fleet.json: a person changed it, an upgrade of T3 reset it, or the machine was enrolled after the profile was set elsewhere. `homelab check --workers` and `converge --dry-run` only report it. Run `homelab converge`: it sets the profile through T3's own settings and touches no other preference or running thread.
- `T3_BACKGROUND_ACTIVITY_UNSUPPORTED`: the T3 server on this machine reports no background activity setting, so it predates the profile. Check for a newer T3 nightly and converge, or remove the declaration for this machine from fleet.json.
- `T3_BACKGROUND_ACTIVITY_UNREADABLE`: the T3 server on this machine did not answer its settings, so the profile could not be measured. Check `t3:service` and `t3:version` on it, then rerun converge or check.
- `T3_BACKGROUND_ACTIVITY_NOT_APPLIED`: converge asked T3 for the declared profile and T3 still reports another. Check the T3 version (`t3:version`) and rerun converge; report it as a homelab issue if it persists.
- `T3_CLIENT_SETTINGS_UNVERIFIED`: check the manager’s T3 client-settings.json, fleet state availability and the worker desktop service, then rerun converge. A pending desktop restart is retried.
- `T3_CUSTOMIZATIONS_CONFLICT`: inspect the ownership marker in the manager’s T3 userdata directory. Move an unrelated marker aside before recovering the saved snapshot.
- `T3_CUSTOMIZATIONS_INVALID`: check that keybindings are a JSON array, theme files are regular files listed by the verified T3 CLI, and the encoded customization snapshot fits the 1 MiB fleet state document limit.
- `T3_CLIENT_SETTINGS_INVALID`: repair the manager’s client-settings.json so its settings are a JSON object.
- `T3_CLIENT_SETTINGS_TOO_LARGE`: the desktop preferences exceed the fleet state's 1 MiB document limit. Reduce the document on the manager and rerun converge.
- `T3_PROTECTION_ESCAPED`: the T3 listener lacks its CPU, I/O or memory reserve; the summary names which (`cpu`, `io`, `memory`). Run converge: it declares the reserve for the unit T3 serves from and reloads the user manager, which applies it to the running T3 without a restart. `io` alone, while the user manager does not hand the io controller down (measured in its `cgroup.subtree_control`; its `cgroup.controllers` lists io as soon as the declaration is loaded), is not T3 leaving its unit and only warns: converge declares the controller, and the user manager takes it on its next start, so reboot the worker while it runs no agent turn (`homelab converge --maintenance-reboot`, which reboots for it as for pending updates); restarting T3 does not change it.
- `T3_PROTECTION_UNOBSERVED`: no process of the worker user listens on the T3 port, so there is no reserve to measure: T3 is stopped or restarting. See `worker:t3-recovery` and `worker:t3-health`.
- `T3_RESTART_PENDING`: a restart of the worker's T3 (a new release, a staged policy, a return to loopback) waits for its agent turns to end. The remedy says how long it has waited and when its deadline falls: `personal-worker-recovery` applies it at the first check with no turn running, and `t3RestartMaxDeferralHours` after it was first deferred although turns run, which ends them. A failure means the deadline passed and the timer did not apply it: check `worker:service-recovery` and run `homelab converge`. To restart at once, run `homelab converge --restart-busy`.
- `T3_SERVER_INSTALL_FAILED`: t3 server install failed: the verified server of a headless worker is missing from the toolchain, or `t3-headless.yml` did not apply.
- `T3_SERVER_STOPPED`: t3 server stopped: the lingering `t3code-headless.service` of a headless worker is not running.
- `T3_VERSION_UNKNOWN`: a warning of `t3:version`: T3 on the machine the check names has not recorded the version it runs, so it cannot be compared with the verified nightly. Start T3 there once, then run `homelab converge`.
- `T3_VERSION_SKEW`: a warning when a running version differs from the selected nightly. Allow time for active turns to finish. On a worker, inspect `journalctl --user -u homelab-t3-update.service` and run `homelab converge` to repair the installation. On the manager, T3 updates itself: install its pending update from the app.
- `T3_UPDATES_UNMANAGED`: a failure of `t3:updates`: the administrator policy of T3 on the manager does not turn its own updater on for nightlies, and homelab no longer updates the desktop, so it would stay on its release. Stage the fleet's policy once, as an administrator, with the command the remedy prints. **Needs a person.**
- `T3_RUNNING_VERSION_UNKNOWN`: `t3:running-version` could not read the version of the running server from its local API, or the release installed on the worker. Read `worker:t3-health`, then run `homelab converge`, which reinstalls the verified T3.
- `T3_RUNNING_VERSION_MISMATCH`: logged by `personal-worker-recovery` on the worker: T3 was restarted once for the installed release and still reports another version. It is not restarted again for that release and the run fails (`WORKER_RECOVERY_LAST_RUN_FAILED`). Run `homelab converge`, which reinstalls the verified T3.
- `T3_LEGACY_SERVER_RUNNING`: the former upstream `t3code.service` is active or enabled. Let its turns finish, then stop and disable it before running `converge`. **Needs a person.**
- `T3_RESTART_DEADLINE`: not a failure. `personal-worker-recovery` logs it when a restart of T3 has waited `t3RestartMaxDeferralHours` (`ansible/ubuntu/policy.json`) and is applied although agent turns run: they end. `worker:t3-deadline-restarts` counts these of the last 24 hours as a warning. Nothing is left to repair: send the threads whose turn ended their next message.
- `WIP_GUARD_HEAVY`: a warning of `worker:wip-guard`: a run of the work-in-progress guard in the last 24 hours took longer than `resourceSafety.wipGuard.slowRunSeconds` or used more than `peakWarnMiB` (`ansible/ubuntu/policy.json`). Each run ends with a JSON `run` line in `journalctl --user -u personal-worker-wip-guard.service`. The cost is a worktree with a large tree of files Git does not ignore: ignore its build output or remove the worktree.
- `T3_BOOT_SERVING_LATE`: a failure of `worker:t3-health`: T3 answers now, but its first successful loopback probe was later than `t3Service.bootServingSeconds` (`ansible/ubuntu/policy.json`) after this boot. A worker that lost power is given that long to serve on loopback with no one at the machine. Read the journal of the T3 unit and of `personal-worker-recovery` for what delayed the start.
- `T3_HANG_SNAPSHOT`: not a failure. `personal-worker-recovery` logs it on the first failed check of the T3 local API with the directory it wrote under `~/.local/state/personal/t3-hangs` (the newest ten are kept): each thread of T3 with the kernel call it waits in (`wchan`), the pressure, the busiest processes and the journal of the unit. Read it before the third failed check restarts T3 and destroys the evidence. `worker:t3-health` names the newest one after a restart.
- `T3_RESTART_BACKOFF`: not a failure. `personal-worker-recovery` logs it when T3 is unresponsive again soon after the watchdog restarted it: each restart for unresponsiveness within the hour makes the next one wait twice as long (`t3Service.restartBackoffBaseSeconds`, at most `restartBackoffMaxSeconds` in `ansible/ubuntu/policy.json`), so a persistent fault does not restart T3 every few minutes. Find the cause in the snapshots (`T3_HANG_SNAPSHOT`).
- `T3_RESTARTS_FREQUENT`: a failure of `worker:t3-stability`: the watchdog restarted T3 for being unresponsive more than `t3Stability.maxRestarts24h` times in the last 24 hours. Each restart leaves a server that answers, so no other check reports it. The remedy names the newest snapshots of why T3 hung; look for agents or recovery jobs running heavy work at that time.
- `T3_LINK_TAILSCALE_DOWN`: the first explanation of a failing `t3:paired-access` whose link exists but is not reachable: Tailscale is not running on the manager, the worker is offline on the tailnet, or the worker does not answer over SSH although the tailnet lists it online. Run `homelab tailnet`, then bring Tailscale or the worker back.
- `T3_LINK_T3_RESTARTING`: the worker's T3 is starting or was restarted in the last three minutes, by the watchdog or a sync, and the manager's link has not reconnected. Check again in a few minutes; a worker that keeps doing this fails `worker:t3-stability`.
- `T3_LINK_T3_NOT_ANSWERING`: the worker answers over SSH but its T3 does not answer its local API. See `worker:t3-health`, `worker:t3-stability` and the hang snapshots on the worker.
- `T3_LINK_RELAY_DOWN`: T3 answers on the worker but the manager's link does not reach it. Check `t3:private-route` and the link in T3 Connections on the manager.
- `T3_RELAY_DEGRADED`: a warning of `t3:relay`: the relay answered, but slowly or with a 5xx, while the local T3 APIs and private links are healthy. It is T3's upstream service, not a worker fault: wait and retry `homelab check`; do not restart or re-pair workers.
- `T3_RELAY_UNREACHABLE`: a warning of `t3:relay`: the relay did not answer this machine at all. If only one machine warns, check its outbound internet and DNS; if every machine warns, the relay is unreachable upstream: wait and retry `homelab check`.
- `T3_API_SLOW`: a failure of `worker:t3-stability`: more than `t3Stability.slowProbeFraction` of the watchdog's probes of the T3 local API in the last 24 hours took longer than `t3Stability.slowProbeMs`. T3 answers but the worker is overloaded or T3 stalls; check `worker:pressure-events` and the load of the worker.
- `UNITS_OUTSIDE_AGENT_BUDGET`: a warning of `worker:unbudgeted-units`: detached units hold `resourceSafety.unbudgetedUnitMiB` or more outside the agent budget, so no declared limit counts them. They started before the policy was applied, or were given a slice of their own. On the worker, `systemctl --user stop NAME` what nobody needs and start the rest again.
- `AGENT_OOM_KILLS`: a warning of `worker:agent-oom`: the kernel killed processes inside agent scopes in the last 24 hours although the worker as a whole had memory left; the summary names the programs (never their arguments). Agent scopes are slowed by reclaim at `memory.high` before they are killed at `memory.max`; shell tools use the shared agent budget. Run fewer builds at once, lower their parallelism (`TURBO_CONCURRENCY`, `gradle --max-workers`) or move the work to a larger worker.
- `T3_IDLE_UNKNOWN`: not a failure of its own. The idle check of `personal-worker-recovery` could not read the runs T3 records in its state database, and what it cannot read counts as busy: a pending restart keeps waiting (`T3_RESTART_PENDING`) until its deadline. Read `worker:t3-health` when it repeats.

## super.engineering

- **Meaning:** A fleet that lists `super` under `ides` runs super.engineering on the manager with every worker as one of its remote SSH workspaces. The app did not answer, or a worker is not ready to be one of its workspaces. These are warnings: they never fail a sync.
- **Confirm:** The `super:*` checks of `homelab converge`. On the manager, `~/.super.engineering/bin/se status --json` and `~/.super.engineering/bin/se workspace list --json`; for a worker, `ssh -o BatchMode=yes ALIAS 'command -v git flock claude'` with the alias `fleet.json` names.
- **Fix:** Follow the remedy of the check, then run `homelab converge`: it creates the workspace of every worker that has none.
- **Escalate:** When the app runs, remote workspaces are on, the worker answers that SSH command and the workspace is still not created.

- `SUPER_NOT_INSTALLED`: a warning of `super:app` or `super:workspace`: the app's CLI (`~/.super.engineering/bin/se`) is not on the manager. homelab does not install the app: install it from <https://super.engineering/download>, start it once, then run `homelab converge`. **Needs a person.**
- `SUPER_NOT_RUNNING`: a warning of `super:app` or `super:workspace`: the CLI is there and no running app answers it, as during a scheduled sync on a manager nobody is logged in to. Start super.engineering on the manager; the next `homelab converge` creates the workspaces that are missing.
- `SUPER_REMOTE_WORKSPACES_OFF`: a warning of `super:workspace`: the app refused to create a remote workspace because the feature is off. In the app open Settings → Experimental and enable Remote workspaces, then run `homelab converge`. **Needs a person.**
- `SUPER_REFUSED`: a warning of `super:app` or `super:workspace`: the app answered with an error homelab does not know, or with something that is not its JSON; the remedy names the app's error code and nothing else of what it said. Update the app and start it again, then run `homelab converge`; when it repeats, raise an issue with that code.
- `SUPER_SSH_UNREACHABLE`: a warning of `super:ssh`: the app connects with the manager's own SSH configuration, never with the options `converge` uses, and that plain `ssh` does not reach the worker without a prompt. A worker `fleet.json` declares without an `ssh` alias is the usual cause: its host key is pinned in the fleet state, which the operator's SSH does not read. Add an alias to `~/.ssh/config` on the manager, accept the host key once, name the alias as the worker's `ssh`, then run `homelab converge`. No workspace is created until then. **Needs a person.**
- `SUPER_HOST_INCOMPLETE`: a warning of `super:ssh`: an SSH session without a terminal finds no `git` or no `flock` on the worker; the remedy names which. The app's helper cannot be installed without them. Run `homelab converge --node ID`: the baseline installs both.

## Orca

- **Meaning:** A fleet that lists `orca` under `ides` runs Orca with every machine listed as an SSH host of every other machine. Orca has no command that adds an SSH target, so a missing one is a warning. These checks never fail a sync.
- **Confirm:** The `orca:*` checks of `homelab converge`. On the manager, `orca status --json` and `orca host list --json`. On Linux the CLI is `orca-ide`.
- **Fix:** Follow the remedy, then run `homelab converge`.
- **Escalate:** When Orca is running, the SSH target is in Settings → SSH, and `orca:host` still warns.

- `ORCA_NOT_INSTALLED`: a warning of `orca:app` or `orca:host`: the CLI is not on the machine the check names. Install Orca from <https://www.onorca.dev/download>, start it once, then run `homelab converge`. **Needs a person.**
- `ORCA_NOT_RUNNING`: a warning of `orca:app` or `orca:host`: the CLI is there and no running app answers it. Start Orca, then run `homelab converge`.
- `ORCA_REFUSED`: a warning of `orca:app` or `orca:host`: Orca answered with an error homelab does not know. The remedy names the code and nothing else. Update Orca and start it again.
- `ORCA_SSH_TARGET_MISSING`: a warning of `orca:host`: `orca host list` does not include that machine. In Orca open Settings → SSH and add the SSH destination the remedy names. **Needs a person.**

## Paradev

- **Meaning:** A fleet that lists `paradev` under `ides` runs Paradev (formerly Superset) with every machine set up as a host of every other machine by `paradev hosts add`. These checks never fail a sync.
- **Confirm:** The `paradev:*` checks of `homelab converge`. On the manager, `paradev auth whoami --json`, `paradev status --json` and `paradev hosts list --json`.
- **Fix:** Follow the remedy, then run `homelab converge`. It starts the host and adds any machine that is missing.
- **Escalate:** When the manager is signed in, `paradev hosts add` succeeds from a terminal, and `paradev:host` still warns.

- `PARADEV_NOT_INSTALLED`: a warning of `paradev:app`, `paradev:host` or `paradev:service`: the CLI is not on the machine the check names. Install Paradev (<https://docs.paradev.com/remote-access>) and start it once. **Needs a person.**
- `PARADEV_NOT_SIGNED_IN`: a warning of `paradev:app`: `paradev auth whoami` failed. Run `paradev auth login`, or set `SUPERSET_API_KEY`, then run `homelab converge`. **Needs a person.**
- `PARADEV_NOT_RUNNING`: a warning of `paradev:service`: the CLI answered and the host is not running, and starting it failed. Start it with `paradev start --daemon --auto-update`.
- `PARADEV_HOST_OFFLINE`: a warning of `paradev:host`: the host is listed and offline. Start Paradev on that machine. On Linux, lingering keeps it after logout (`loginctl enable-linger`); converge does not enable lingering. **Needs a person.**
- `PARADEV_REFUSED`: a warning of `paradev:app`, `paradev:host` or `paradev:service`: Paradev answered with an error homelab does not know. The remedy names the code. A key printed by `hosts add` is not kept.

## Monitoring (Beszel)

- **Meaning:** The hub on the anchor (or on the manager of a fleet without one), an agent on a machine, an enrollment or the hub backups do not match what the fleet declares.
- **Confirm:** The `beszel:*` checks of `homelab check --workers`; on the hub's host `docker compose ls` and the hub at `/_/`.
- **Fix:** Run `homelab converge`, which converges the hub, its accounts, its backups and every agent. Hub data is never deleted.
- **Escalate:** BESZEL_HUB_UPGRADE_PENDING needs a verified backup and a planned upgrade by a person.

- `BESZEL_ACCOUNT_INVALID`: store a plain password in `monitoring-account-password` and set the account in `services.monitoring.managerAccount`.
- `BESZEL_ACCOUNT_REQUIRED`: beszel account required. **Needs a person.**
- `BESZEL_AGENT_CONNECTION_PENDING`: beszel agent connection pending.
- `BESZEL_AGENT_DISCONNECTED`: beszel agent disconnected.
- `BESZEL_AGENT_HUB_UNCHANGED`: a worker's agent still reports to the address of an earlier hub, and rewriting it failed. On that worker read `journalctl -u beszel-agent` and `/etc/personal-beszel/agent.env`, then run `homelab converge`.
- `BESZEL_AGENT_KEY_REJECTED`: beszel agent key rejected.
- `BESZEL_AGENT_LOG_UNAVAILABLE`: beszel agent log unavailable.
- `BESZEL_AGENT_TOKEN_REJECTED`: beszel agent token rejected.
- `BESZEL_ALERTS_PENDING`: a warning: the hub has not received the machine's CPU thread count yet, so its load alert could not be set; the other alerts were. Run `homelab converge` again once `beszel:freshness` passes.
- `BESZEL_ALERTS_UNSET`: a warning: the alerts `ansible/monitoring/policy.json` declares could not be set or read back on the hub. Confirm that the hub answers and that the fleet account may access the system, then run `homelab converge`.
- `BESZEL_API_UNAVAILABLE`: beszel api unavailable.
- `BESZEL_API_UNVERIFIED`: beszel api unverified.
- `BESZEL_AUTH_REQUIRED`: beszel auth required.
- `BESZEL_AUTO_LOGIN_NOT_SET`: the running hub container does not sign visitors in as the read-only viewer, so the dashboard asks for a login. Run `homelab converge`: the hub container is recreated with `AUTO_LOGIN` set; its data is preserved.
- `BESZEL_BACKUP_CONVERGENCE_FAILED`: beszel backup convergence failed.
- `BESZEL_BACKUP_NOT_CONVERGED`: beszel backup not converged.
- `BESZEL_BACKUP_OFFHOST_REQUIRED`: beszel backup offhost required.
- `BESZEL_BACKUP_STALE`: beszel backup stale.
- `BESZEL_BACKUP_UNSCHEDULED`: beszel backup unscheduled.
- `BESZEL_BACKUP_UNVERIFIED`: beszel backup unverified.
- `BESZEL_CONNECTOR_NOT_RUNNING`: the Cloudflare connector container of the public dashboard is not running. Inspect the `cloudflared` service of the `personal-beszel` Compose project on the manager, then run converge.
- `BESZEL_CREDENTIALS_REQUIRED`: beszel credentials required. **Needs a person.**
- `BESZEL_DISK_FULL`: beszel disk full.
- `BESZEL_DISK_UNVERIFIED`: beszel disk unverified.
- `BESZEL_DOCKER_DESKTOP_REQUIRED`: beszel docker desktop required.
- `BESZEL_ENROLLMENT_INCOMPLETE`: beszel enrollment incomplete.
- `BESZEL_HOST_CONFLICT`: beszel host conflict.
- `BESZEL_AGENT_RETIREMENT_FAILED`: the fleet no longer runs Beszel (`services.monitoring.beszel: false`) and a machine still has its agent. It does no harm; the next `homelab converge` tries again.
- `BESZEL_HUB_INSTALLATION_INCOMPLETE`: beszel hub installation incomplete.
- `BESZEL_HUB_HANDOVER_INCOMPLETE`: the fleet names an anchor and the hub on the manager was not backed up off the machine, so it was not stopped and nothing was lost. Declare `services.monitoring.backups` with its two secrets, log the manager in to the secrets provider, connect Tailscale, then run `homelab converge`.
- `BESZEL_HUB_MISMATCH`: beszel hub mismatch.
- `BESZEL_HUB_RETIREMENT_FAILED`: a worker that is no longer the anchor still runs a hub, and two hubs split the public tunnel between them. On that worker run the `docker rm` the remedy prints, then `homelab converge`.
- `BESZEL_HUB_SELECTION_REQUIRED`: beszel hub selection required.
- `BESZEL_HUB_UNHEALTHY`: beszel hub unhealthy.
- `BESZEL_HUB_UNREACHABLE`: beszel hub unreachable.
- `BESZEL_AGENT_VERSION_PENDING`: the hub has yet to observe an agent running the target release. Run converge and check its next sample.
- `BESZEL_HUB_UPGRADE_PENDING`: beszel hub upgrade pending. **Needs a person.**
- `BESZEL_INPUT_INVALID`: beszel input invalid.
- `BESZEL_INPUT_LIMIT`: beszel input limit.
- `BESZEL_INSTALLATION_INCOMPLETE`: beszel installation incomplete.
- `BESZEL_LEGACY_DAEMON`: beszel legacy daemon.
- `BESZEL_METRICS_STALE`: beszel metrics stale.
- `BESZEL_NODE_INVALID`: beszel node invalid.
- `BESZEL_NODE_MISSING`: beszel node missing.
- `BESZEL_NODE_TAILNET_REQUIRED`: beszel node tailnet required.
- `BESZEL_NOT_ENROLLED`: beszel not enrolled.
- `BESZEL_NOT_HUB`: beszel not hub.
- `BESZEL_NOT_MANAGER`: beszel not manager.
- `BESZEL_OPERATION_INCOMPLETE`: beszel operation incomplete.
- `BESZEL_PRIVATE_ROUTE_CONFLICT`: beszel private route conflict.
- `BESZEL_PRIVATE_ROUTE_REQUIRED`: beszel private route required.
- `BESZEL_PRIVATE_ROUTE_UNVERIFIED`: beszel private route unverified.
- `BESZEL_PROTOCOL`: beszel protocol.
- `BESZEL_PUBLIC_ENDPOINT_OFFLINE`: beszel public endpoint offline.
- `BESZEL_REMOTE_EVIDENCE_INVALID`: beszel remote evidence invalid.
- `BESZEL_RESTORE_INCOMPLETE`: the anchor's new hub did not finish restoring the newest off-machine backup, so the public dashboard was not started. The next converge tries again; when it repeats, read `docker logs personal-beszel-hub-1` on the anchor and check the backups bucket.
- `BESZEL_RESPONSE_LIMIT`: beszel response limit.
- `BESZEL_SERVICE_STOPPED`: beszel service stopped.
- `BESZEL_SOURCE_MISMATCH`: beszel source mismatch.
- `BESZEL_TAILSCALE_REQUIRED`: beszel tailscale required.
- `BESZEL_TOKEN_INVALID`: beszel token invalid.
- `BESZEL_TUNNEL_CREDENTIAL_UNAVAILABLE`: beszel tunnel credential unavailable. **Needs a person.**
- `BESZEL_VERSION_MISMATCH`: beszel version mismatch.
- `BESZEL_VIEWER_ROLE`: beszel viewer role.
- `BESZEL_VIEWER_UNPROVISIONED`: beszel viewer unprovisioned.
- `BESZEL_VIEWER_UNVERIFIED`: beszel viewer unverified.
- `BESZEL_DUPLICATE_NODE`: the hub holds more than one system with the worker's name, so registration fails and enrollment and `homelab replace` refuse to pick one. Delete the extra systems in the dashboard and keep the one that has the worker's history, then run the command again. **Needs a person.**
- `BESZEL_DUPLICATE_FINGERPRINT`: the hub holds more than one fingerprint record for the worker's system, and enrollment refuses to pick one. Remove the extra record in the hub at `/_/`, then run `homelab converge`. **Needs a person.**
- `BESZEL_HUB_UNAVAILABLE_TO_AGENT`: a warning read from the agent's own log: the private route answered the agent with 502, 503 or 504, so the hub behind it did not. Keep the manager awake with Docker Desktop running and run `homelab converge` there; the agent reconnects by itself.
- `BESZEL_VERSION_OR_KEY`: enrollment asked the hub for its version and key, and the hub reports another version than `ansible/monitoring/lock.json` pins or no ed25519 key. Run `homelab converge` on the manager, which converges the hub to the pinned release, before enrolling a worker.
- `BESZEL_PRIVATE_URL`: the address homelab was given for the hub is not its private one: https, a name of the tailnet, port 8443 and nothing after it. No request was sent. Run `homelab converge` on the manager so the private route is declared; when it repeats, it is an issue.
- `BESZEL_NODE_ID`: the hub was to be asked about a name that is not a machine id (a lowercase letter, then lowercase letters, digits and hyphens). No request was sent. Correct the id in `fleet.json` (`homelab check-config` names it).
- `BESZEL_API_PATH`: homelab refused to send the hub a request outside its API. No request was sent and nothing on a machine fixes it: report it as an issue.
- `BESZEL_REVISION`: an agent was to be installed on a worker from something that is not a full commit of homelab. Nothing was installed. Run `homelab converge`, which selects the revision itself; when it repeats, it is an issue.

## Coding agent limits

- **Meaning:** An agent scope or its memory limit did not converge as expected.
- **Confirm:** The `worker:agent-*` checks of `homelab check`.
- **Fix:** Run `homelab converge`.
- **Escalate:** A defect of the release needs an issue in the homelab repository.

- `AGENT_SLICE_MISSING`: the user manager cannot load the T3 agent slice. Check the T3 release and run converge.
- `AGENT_LIMIT_OVERRIDDEN`: a higher-priority setting overrides an agent slice limit, a running agent scope (`t3code-*.scope`) has another `MemoryHigh` (the line for the worker's size), `MemoryMax` or `MemorySwapMax` than the policy (the summary names the scope, the property and the measured value; remove a local drop-in under `t3code-.scope.d` and reload, [local overrides](ubuntu-sync.md)), a per-server slice is still on an older memory, swap or task cap, the application slice has a stale swap cap, `app-t3code.slice` allows fewer tasks than the agent budget, or the per-user slice's task cap is below the policy. The check also fails when the runtime limit watcher is inactive. Run converge and inspect the effective properties and `systemctl status personal-fleet-agent-limits.path`.
- `AGENT_MEMORY_LIMIT_MISSING`: agent memory limit missing.
- `AGENT_TOOL_REFUSED`: the launcher could not set up a shell scope. From a terminal, check the user manager and agent slice and run `homelab converge` to restore the hook and policy.

## Vault and credentials

- **Meaning:** A machine cannot read the secrets it needs with its own Vault session, or soon will not.
- **Confirm:** `vault token lookup` on the machine and the `worker:vault-renewal` or `manager:vault-renewal` check. In the lookup, `renewable`, `ttl`, `period`, `explicit_max_ttl` and `creation_time` say how long the login can last; on the manager `launchctl print gui/$(id -u)/dev.homelab.vault-renew` shows the `last exit code` of the renewal job.
- **Fix:** Log the machine in once (`homelab converge` asks on the manager); renewal is automatic afterwards, up to the maximum lifetime of the token. A Vault that does not answer a machine (`VAULT_UNREACHABLE`) is not repaired by a login or by a new worker token: restore the way to it, or unseal it.
- **Escalate:** A refused policy needs the Vault administrator. So does a login that ends too often: its maximum lifetime is set where the token is issued (the auth method, or the user or role in it).

- `SECRET_READ_BLOCKED`: secret read blocked: the check needed a secret its machine could not read, because the machine is not logged in to Vault or Vault does not answer it. It is not a fault of that check: fix the check its summary names, then run `homelab converge`. On the manager that is `manager:vault-renewal`, which says `VAULT_LOGIN_REQUIRED` or `VAULT_UNREACHABLE`; on a worker it is `worker:vault-renewal`, which says `UNATTENDED_VAULT_IDENTITY_REQUIRED` or `VAULT_UNREACHABLE`. Every check that needs a secret answers this way: on the manager the hub's account, tunnel, viewer and backups, a notification target, the tailnet control plane's credential, and the GitHub token; on a worker the GitHub token (`worker:github-sync`, `github:sync`, `github:token-current`). **Needs a person.**
- `UNATTENDED_VAULT_IDENTITY_REQUIRED`: unattended vault identity required: Vault answers the worker, and the worker holds no session, or one that is not a renewable periodic token with enough lifetime left for the renewal timer. `homelab converge` delivers the worker's issued token; `homelab replace --id ID --apply --yes` issues a new one. A Vault that does not answer the worker is `VAULT_UNREACHABLE` instead.
- `VAULT_LOGIN_EXPIRY_PENDING`: vault login expiry pending: the manager's login ends within a day and renewal cannot extend it, because Vault renews a token only up to its maximum lifetime or the token is not renewable. Log the manager in again before then; see [Authentication](authentication.md#rotation-and-failure). **Needs a person.**
- `VAULT_SESSION_NOT_REVOKED`: the Vault session `homelab state --github-token` opened could not be revoked. Its token was never saved and ends at its own TTL; to end it now, revoke the leases of `auth/userpass/login` for `worker.vaultUser` in Vault.
- `VAULT_LOGIN_REQUIRED`: vault login required. **Needs a person.**
- `VAULT_RENEWAL_FAILING`: vault renewal failing: the last run of the renewal job failed (a worker's `personal-worker-auth.service`, the manager's `dev.homelab.vault-renew`), and the login lapses unless a renewal succeeds.
- `VAULT_RENEWAL_MISSING`: vault renewal missing: the manager's renewal job is not loaded. Run `homelab converge` on the manager.
- `VAULT_RENEWAL_NOT_MANAGER`: vault renewal not manager.
- `VAULT_UNREACHABLE`: vault unreachable: the Vault session of the manager, or of a worker (`worker:vault-renewal` there, `auth:vault` in the sync that would have delivered its token), does not answer and neither does Vault's own status, which needs no login. Logging in again does not help, and neither does a new token for a worker: none is delivered. `vault status -address=ADDRESS` on that machine says which it is: no answer is the network between them (the tailnet, DNS, the address under `secrets` in the fleet configuration) or a Vault that is not running; `Sealed true` is a Vault to unseal. A login that was held is still held if Vault returns before it lapses. **Needs a person.**
- `VAULT_WORKER_POLICY_FAILED`: vault worker policy failed.
- `ANCHOR_SECRETS_NOT_GRANTED`: the anchor's Vault policy is missing, unreadable or was not written by homelab, so it may not read the secrets of the services it hosts and the policy was not changed. Enroll the anchor with a token homelab issues, or have the owner of that policy grant it the documents of the monitoring secrets, then run `homelab converge`. **Needs a person.**
- `VAULT_WORKER_TOKEN_NOT_ISSUED`: Vault did not create the worker's own token (`auth:worker-token`), or its answer held none. Log the manager in to Vault with a token that may write policies, issue tokens and write the fleet mount, then run the command again. **Needs a person.**
- `VAULT_WORKER_TOKEN_NOT_STORED`: the worker's token was issued and could not be written to the worker's own document. The same login is missing: log the manager in with a token that may write the fleet mount, then run the command again, which issues and stores a new one. **Needs a person.**
- `VAULT_WORKER_TOKEN_NOT_REVOKED`: a retirement or replacement could not revoke the worker's token: the accessor kept beside it is not one, or Vault refused the revocation. The token still works. Log the manager in with a token that may revoke it, then run the command again. **Needs a person.**

## The fleet definition and a worker's lifecycle

- **Meaning:** `fleet.json` breaks a rule of the fleet definition, the pinned Ansible rejects the inventory it describes, or a seed, replacement or retirement could not change the host keys the manager trusts.
- **Confirm:** `homelab check-config` names the field that breaks a rule as `{code, path, expected, actual}`; `homelab check-config --ansible` also renders the inventory and syntax-checks every playbook.
- **Fix:** Correct the field the check names in `fleet.json`, then run the command again. For SSH_HOST_KEY_NOT_CHANGED run `homelab check-config --ansible`, then repeat `homelab provision`, `homelab replace` or `homelab retire`.
- **Escalate:** An inventory the pinned Ansible rejects for a valid definition is an issue.

- `DEFINITION_INVALID`: definition invalid.
- `CHECK_NEEDS_MANAGER`: `homelab check` was asked about the fleet on a worker, which holds neither the manager's SSH aliases nor its pinned host keys. Run it on the manager; without a scope, `homelab check` on a worker measures that worker.
- `ANCHOR_NOT_DECLARED`: the address of the singleton services was asked for and `anchor` names no declared worker with a `network` block. `homelab check-config` refuses such a file; correct `anchor` in `fleet.json`.
- `DEFINITION_INVENTORY_REJECTED`: definition inventory rejected.
- `DEFINITION_MISSING`: definition missing.
- `DEFINITION_UNREADABLE`: definition unreadable.
- `SSH_HOST_KEY_NOT_CHANGED`: ssh host key not changed.
- `DEFINITION_PLAYBOOK_SYNTAX`: the pinned Ansible cannot parse a playbook the installed homelab package carries; `homelab check-config --ansible` names it. Nothing in `fleet.json` fixes it: report it as an issue.
- `DEFINITION_UNKNOWN`: `fleet.json`, or a worker record `workerRecords` returns, has a field the definition does not have; the check names it and the fields allowed there. Remove or rename it.
- `DEFINITION_RETIRED`: `fleet.json` keeps a setting an earlier release read and this one does not: `services.proxy` (the CLI proxy is no longer part of homelab) or the location of `proxy-client-key` or `proxy-tunnel-token` under `secrets.locations`. The check names it and why; delete it, and with Vault set `secrets.document` to the path `proxy-client-key` had. **Needs a person.**
- `DEFINITION_DUPLICATE`: two machines of `fleet.json`, or two worker records, have the same id; the check names the second. Give every machine an id no other has.

## Parked, idle, replaced and retired workers

- **Meaning:** a worker could not be parked or resumed (agent turns under way, a declared `parking.stop` or `parking.start` command failed, the sync after a resume did not end ready), a worker whose record disappeared could not be retired, or the manager's T3 link to a replaced or retired worker could not be removed, or the manager's T3 could not pair with a replaced worker's new environment.
- **Confirm:** `homelab check --workers` lists each worker as active or parked, with its uptime, agent turns and last agent activity; the report of `homelab park`, `homelab resume` or `homelab converge` names the step that failed.
- **Fix:** For WORKER_BUSY wait for the turns to end, or repeat `homelab park` with `--force`. For a failed hook, run the command `fleet.json` names under `parking` by hand with the worker ID, then repeat. For WORKER_RESUME_FAILED follow the sync report and run `homelab converge --node ID`. For T3_LINK_UNLINK_FAILED remove the link in the manager's T3 (Settings, Connections). For T3_LINK_PAIRING_FAILED follow the remedy, which names why the link was refused (Linked environments off in the T3 policy, the manager's T3 not running, a worker T3 that did not mint a code), then run `homelab converge --node ID`: it pairs a replaced worker until it is paired.
- **Escalate:** A record retirement that keeps failing at the same step: follow that step's own runbook.

- `RENAME_BUCKET_UNREADABLE`: the deployment the workers pull could not be read, so nothing was renamed. Restore access to the bucket (`homelab state`), then run `homelab rename` again.
- `RENAME_ID_IN_USE`: `fleet.json`, the roster or Vault has another machine under the new id. Retire that one first, or choose another id. **Needs a person.**
- `RENAME_MANAGER_HOST_NAME`: the manager does not call itself by the new id yet. Run `sudo scutil --set LocalHostName NEW` on it, then run `homelab rename` there again. **Needs a person.**
- `RENAME_NOT_DECLARED`: a project's `fleet.json` has to say the rename first: the new `id` with `renamedFrom` on the worker, or the manager's new `id`. The remedy says what to write. **Needs a person.**
- `RENAME_NOT_ENROLLED`: neither id is in the roster, so there is nothing to rename. Remove `renamedFrom` and run `homelab converge`.
- `RENAME_PENDING`: a warning: the worker has not reported under its new id yet. Its next pull takes it; then run `homelab rename` again to finish.
- `RENAME_RELEASE_NOT_DEPLOYED`: the workers run another homelab release than the one renaming, which may not know renames. Run `homelab converge` with this release first.
- `RENAME_SECRET_MISSING`: the fleet keeps a secret once per machine and has none under the new id. Store it there too, then run `homelab rename` again. **Needs a person.**
- `RENAME_TOKEN_NOT_DELIVERED`: the worker is not seen to use its new Vault token, so the old one was not revoked. Bring the worker back (`homelab check --workers`), then run `homelab rename` again.
- `RENAME_WORKER_PARKED`: a parked worker cannot be told its new id. Run `homelab resume` for it first.
- `T3_LINK_PAIRING_FAILED`: t3 link pairing failed: the manager's T3 could not pair with a replaced worker's new T3 environment. The pairing code never appears in a report.
- `T3_LINK_UNLINK_FAILED`: t3 link unlink failed.
- `WORKER_ACTIVITY_UNREADABLE`: worker activity unreadable. **Needs a person.**
- `WORKER_AUTO_PARK_REFUSED`: worker auto park refused.
- `WORKER_BUSY`: worker busy. **Needs a person.**
- `WORKER_IS_ANCHOR`: the anchor hosts the fleet's singleton services, so it is not parked, not even with `--force`. Name another worker as `anchor` in `fleet.json`, run `homelab converge`, then park this one. **Needs a person.**
- `WORKER_RECORD_RETIREMENT_FAILED`: worker record retirement failed.
- `WORKER_RESUME_FAILED`: worker resume failed.
- `WORKER_START_HOOK_FAILED`: worker start hook failed.
- `WORKER_STOP_HOOK_FAILED`: worker stop hook failed.

## Fleet operations and the fleet state

- **Meaning:** converge could not plan, lock, reach a machine, promote a revision or keep the fleet state.
- **Confirm:** `homelab state` for the state, `homelab check` for machines, and the report `homelab converge` writes.
- **Fix:** Follow the remedy; most clear by running `homelab converge` again once the holder of a lock finishes.
- **Escalate:** FLEET_STATE_DIVERGED needs a person to choose which copy of the state to keep (docs/state.md). FLEET_CONFIGURATION_COPY_CHANGED needs a person to keep the edit (in `fleet.json`, or with the import the remedy prints) or to delete the copy. FLEET_REVISION_UNMERGED means the revision is not on the default branch of the source repository, so nothing was changed: merge it, or pass `--allow-unmerged` to converge the fleet to it on purpose. FLEET_REVISION_UNVERIFIED means the manager's own copy of the source repository could not be fetched to answer that: restore its network and Git access. FLEET_SOURCE_MISMATCH means that copy is a clone of another repository (one made before the fleet's source moved), which can never hold the revision, and the repository `source.repository` names could not be cloned to replace it: restore the manager's network and Git access to it, check the URL, and run `homelab converge` again; the copy is replaced by itself. Do not pass `--allow-unmerged` for it: the revision may well be merged. FLEET_MISE_DOWNGRADE means the revision's own toolchain bootstrap is from before the rule that keeps a newer mise, and would replace the mise of the machines the remedy names with the older one the revision pins; nothing was changed. Every checkout on those machines whose `mise.toml` asks for a newer mise would stop working, so converge to a later revision instead, or pass `--allow-mise-downgrade` to `homelab converge` to install the older one on purpose. The flag skips the refusal for any revision, but it reaches the bootstrap only of a revision that reads it: one from before the rule installs the older mise by itself, and one released after the rule and before the flag reached the bootstrap keeps the newer mise whatever it is told, so there the older mise is installed by hand, with `bash bootstrap/bootstrap.sh --allow-mise-downgrade` in the revision's checkout on each machine (`--tools-only` on the manager, `--worker --node ID` on a worker). FLEET_MISE_UNMEASURED means the same kind of revision was refused because a machine's mise could not be measured, and nothing was changed. When the remedy names workers, they did not answer over SSH: bring them back and run it again, park them (`homelab park --id ID`), or name the others with `--node`. When it names the homelab installed on the manager, the run was started on a worker and the manager's installed homelab is from before `converge --measure-mise` (or the manager has none on its PATH): run `homelab converge` on the manager itself once with a current release. `--allow-mise-downgrade` goes on without the measurement.

- `ANSIBLE_VARIABLE_LIMIT`: ansible variable limit.
- `CONTAINER_WATCHDOG_UNOBSERVED`: container watchdog unobserved.
- `FLEET_CONFIGURATION_COPY_CHANGED`: fleet configuration copy changed: `~/.config/homelab/fleet.json` on the machine was edited by hand, and is not replaced until the edit is kept or discarded. **Needs a person.**
- `FLEET_CONNECTION_REQUIRED`: fleet connection required.
- `FLEET_RENAME_PENDING`: `fleet.json` gives a worker another id and the fleet still has it under the old one, so the converge changed nothing. Run the `homelab rename` the remedy prints, then `homelab converge`.
- `FLEET_MANAGER_ENROLLMENT_REQUIRED`: fleet manager enrollment required. **Needs a person.**
- `FLEET_MANAGER_LOCKED`: fleet manager locked.
- `FLEET_MANAGER_UNREACHABLE`: fleet manager unreachable.
- `FLEET_MISE_DOWNGRADE`: the revision's own bootstrap would replace a newer mise with the older one it pins.
- `FLEET_MISE_UNMEASURED`: the revision's own bootstrap would replace a newer mise, and a worker did not say which mise it runs, or the homelab installed on the manager could not ask the workers.
- `FLEET_NOT_MANAGER`: fleet not manager.
- `FLEET_PLAN_STALE`: fleet plan stale.
- `FLEET_PROMOTION_BLOCKED`: fleet promotion blocked.
- `FLEET_REMOTE_LOCKED`: fleet remote locked.
- `FLEET_REMOTE_OPERATION_FAILED`: fleet remote operation failed.
- `FLEET_REVISION_REQUIRED`: fleet revision required.
- `FLEET_REVISION_UNMERGED`: the revision is not on the default branch of the source repository.
- `FLEET_REVISION_UNVERIFIED`: the source repository could not be asked whether its default branch holds the revision.
- `FLEET_ROLLBACK_UNAVAILABLE`: fleet rollback unavailable.
- `FLEET_SCHEDULE_OVERLAP`: a scheduled converge found another sync already running and left it alone. The next interval runs again. It is not a failed converge.
- `FLEET_SCHEDULE_PREVIEW`: fleet schedule preview.
- `FLEET_SOURCE_MISMATCH`: the manager's own copy of the source repository is a clone of another repository, and the declared one could not be cloned to replace it.
- `FLEET_SOURCE_UNAVAILABLE`: fleet source unavailable.
- `FLEET_STATE_DIVERGED`: fleet state diverged. **Needs a person.**
- `FLEET_VERIFICATION_MISSING`: fleet verification missing.
- `MANAGER_DISK_UNOBSERVED`: manager disk unobserved.
- `MANAGER_DOCKER_DESKTOP_DRIFT`: manager docker desktop drift.
- `MANAGER_DOCKER_DESKTOP_UNOBSERVED`: manager docker desktop unobserved.
- `MANAGER_RELEASE_UNOBSERVED`: manager release unobserved.
- `MANAGER_SLEEPS_ON_POWER`: manager sleeps on power.
- `MANAGER_UPDATES_UNOBSERVED`: manager updates unobserved.
- `REMOTE_CONFIGURATION_INCOMPLETE`: remote configuration incomplete.
- `REMOTE_PHASE_FAILED`: remote phase failed.
- `CONTAINER_RESTARTED_UNHEALTHY`: the container watchdog restarted a container of the manager that stayed unhealthy, within the last hour; the check names it. A warning: read the watchdog log and the container's logs for the cause.
- `CONTAINER_RESTART_STORM`: the watchdog reached its limit of restarts for a container within the last hour and stopped restarting it. Read the watchdog log and the container's logs, fix the cause, then `docker restart` the container.
- `FLEET_MANAGER_LEASE_HELD`: another manager holds the fleet state until the instant the message names. Nothing was changed. Run homelab from that manager; to make this machine the manager once the other is gone, repeat with `--take-over` (see [Recovering the manager](manager-recovery.md)). **Needs a person.**
- `FLEET_STATE_NEWER_THAN_CLI`: a newer `homelab` wrote the fleet state, and this one cannot read its schema version. Nothing was read or changed. Install the `homelab` version the fleet runs, then run the command again.
- `MANAGER_BOOT_RECOVERY_INCOMPLETE`: after a power cut the manager would not come back by itself; the check names what is missing (restart after power loss, a user session, the container engine at login). Follow the remedy. A Mac with FileVault waits for a person at the disk password: that is a warning.
- `MANAGER_DISK_FULL`: the manager's data volume has less free space than `disk.failFreeMiB` of the macOS policy. Free space: `docker system prune` removes unused images and build cache.
- `MANAGER_DISK_LOW`: the same below `disk.warnFreeMiB`: a warning.
- `MANAGER_DOCKER_DISK_LARGE`: Docker Desktop holds more than `disk.dockerWarnGiB` on the manager: a warning. `docker system prune` removes unused images and build cache.
- `MANAGER_POWER_POLICY_DRIFT`: a power setting of the manager is not what the policy declares; the check names it. Give the manager its grant once, as an administrator, with the command the remedy prints; every `homelab converge` then applies the policy. **Needs a person.**
- `MANAGER_RELEASE_UNSUPPORTED`: the manager runs an older macOS than the policy requires. Update it in System Settings, then run `homelab converge`. **Needs a person.**
- `MANAGER_RESTART_PENDING`: a macOS update of the manager waits for a restart: a warning. Install it at a time no worker depends on the manager. **Needs a person.**
- `MANAGER_UPDATES_PENDING`: macOS updates are pending on the manager: a warning. Install them at a time no worker depends on the manager. **Needs a person.**

## The agent workload profiler

- **Meaning:** `homelab workload` could not take in a history, open its store, or do what a flag asked. It reads the machines and changes none, so nothing else is affected.
- **Confirm:** `homelab workload --doctor` names the machine or the source; `homelab workload --discover` lists what each machine has.
- **Fix:** Run `homelab workload --ingest` again. It resumes where it stopped, and nothing is counted twice.
- **Escalate:** A source in an unknown format in the newest release is an issue with the code: report it.

- `WORKLOAD_ASSUMPTIONS_INVALID`: the file given with `--assumptions` has an unknown field or a value out of range. [The fields](workload.md#assumptions) are listed.
- `WORKLOAD_ASSUMPTIONS_UNREADABLE`: that file does not exist or is not JSON.
- `WORKLOAD_BENCHMARK_INVALID`: the file given with `--profile` is not a load test this version exports. Export it again.
- `WORKLOAD_COLLECTOR_BUILD`: the collector could not be built from the installed homelab. Install homelab again.
- `WORKLOAD_COLLECTOR_FAILED`: the collector did not run on the machine, or stopped: it is unreachable, or `bun` is not installed there. Run `homelab converge`.
- `WORKLOAD_EMPTY`: nothing was ingested yet, or nothing in the window. Run `homelab workload --ingest`.
- `WORKLOAD_ENDPOINT_EXTERNAL`: the endpoint of `--benchmark` is not on this machine, network or tailnet. Nothing was sent. `--allow-external` allows it, and its owner may bill it.
- `WORKLOAD_ENDPOINT_INVALID`: the endpoint is not an HTTP address, or has credentials in it.
- `WORKLOAD_ENGINE_BREAKS_RULES`: the engine that `--engine` looked at splits the model over GPUs, or keeps part of it in host memory or on disk. Nothing was sent. The reasons are printed; start the engine without that.
- `WORKLOAD_ENGINE_UNREACHABLE`: SSH does not reach the host given with `--engine` without asking something, or no shell answered there.
- `WORKLOAD_EVALUATION_EXTERNAL`: the endpoint of `--evaluate` is not on this machine, network or tailnet. Tasks hold private code, so nothing was sent and no flag allows it. Reach a rented machine through an SSH tunnel.
- `WORKLOAD_GITHUB_UNANSWERED`: GitHub did not answer about pull requests: `gh` is not signed in here, or there is no network. What was known stays; the next ingestion asks again.
- `WORKLOAD_INTERRUPTED`: the ingestion of a machine began and did not finish. What it stored stays.
- `WORKLOAD_PROTOCOL`: the collector answered with something this version does not know. That part was refused.
- `WORKLOAD_SOURCE_NOT_ON_MACOS`: not a fault. macOS keeps no pressure stall information, so the report has none for that machine.
- `WORKLOAD_REFRESH_INVALID`: the settings of `--refresh` are not JSON or have an unknown field. [The fields](workload.md#keep-it-current) are shown.
- `WORKLOAD_SANDBOX_MISSING`: `bwrap` does not run here. Tasks run code a model wrote and are never run without it. Install bubblewrap, on Linux.
- `WORKLOAD_SOURCE_FORMAT`: a history has a layout this version does not know. It was left out.
- `WORKLOAD_SOURCE_MISSING`: a note: the machine has no history of that client, or no `sysstat`.
- `WORKLOAD_STORE_DAMAGED`: the store is not a database. Move `~/.local/share/homelab/workload/workload.db` away and ingest again.
- `WORKLOAD_STORE_NEWER`: a newer homelab wrote the store. Nothing was changed. Update homelab.
- `WORKLOAD_TASKS_INVALID`: the file of `--tasks` is missing or is not one `--export evaluation` wrote.
- `WORKLOAD_TASKS_NONE`: no merged pull request with tests is known. Ingest with `gh` signed in first.
- `WORKLOAD_TASKS_UNCHECKED`: no task of the set was found valid. Run `homelab workload --evaluate gold` and correct the setup of those that fail.
- `WORKLOAD_WINDOW`: `--window` is not one of the lengths it takes.

## Local LLM inference evaluation

- **Meaning:** `homelab eval` refused an unsafe endpoint, unreadable credential or bundle, residency violation, or identity leak before completing an evaluation or comparison (`src/cli/eval.ts`, `src/eval/`).
- **Confirm:** Run `homelab eval --help` or inspect the bundle directory with `homelab eval --show <path>`.
- **Fix:** Correct the endpoint, key file, engine launch flags, or bundle paths and rerun `homelab eval`.
- **Escalate:** If `EVAL_IDENTITY_LEAK` triggers on sanitized data, inspect which provenance field contained an unredacted pattern and report it as a bug.

- `EVAL_BUNDLE_INVALID`: the path given to `--show` or `--compare` is not a valid `schemaVersion: 1` eval bundle directory or `bundle.json`.
- `EVAL_COMPARE_NEEDS_TWO`: `--compare` was given fewer than two eval bundle paths. Pass at least two bundles.
- `EVAL_ENDPOINT_EXTERNAL`: the endpoint of `--endpoint` is outside this machine, private network or tailnet. Nothing was sent. Pass `--allow-external` to permit external endpoints.
- `EVAL_ENDPOINT_INVALID`: `--endpoint` is not an HTTP(S) base URL or contains embedded credentials.
- `EVAL_ENGINE_BREAKS_RULES`: with `--strict-residency`, the engine probed on `--host` splits the model across GPUs, offloads weights or KV cache to host memory/disk, or is partly swapped to disk. Restart the engine on one GPU without offloading.
- `EVAL_ENGINE_UNREACHABLE`: `--host` is invalid or SSH could not run the read-only probe non-interactively.
- `EVAL_IDENTITY_LEAK`: strict sanitization before writing `--save-data` detected a remaining email, tailnet name, home path or secret pattern. Nothing was written.
- `EVAL_KEY_FILE_UNREADABLE`: the file passed to `--key-file` does not exist, cannot be read, or is empty.
- `EVAL_MODEL_UNAVAILABLE`: `--model` was omitted and `GET /models` did not return a single served model ID. Pass `--model <name>` explicitly.
- `EVAL_QUALITY_INVALID`: the file passed to `--quality-file` is not valid JSON matching the quality micro-eval case schema.

## The anchor's jobs

- **Meaning:** The anchor publishes new releases and watches the fleet from its pull agent, and one of the two did not happen. What the jobs last did is `anchor/jobs.json` in the bucket.
- **Confirm:** The `anchor:watch` and `anchor:releases` checks of `homelab check`, or `homelab converge --schedule status --json`; on the anchor, `journalctl -u homelab-worker-pull`.
- **Fix:** Bring the anchor back, or name another worker as `anchor` in `fleet.json` and run `homelab converge`. The jobs start again by themselves.
- **Escalate:** An anchor that is on and keeps failing the same way is an issue with the code.
- **A look that fails** warns, with one of the codes below or a `RELEASE_*` code, and is tried again at the next look. Once looks have failed for two intervals and an hour, `anchor:releases` fails and the watch reports the anchor as degraded: the fleet has stopped taking releases. `homelab converge` on the manager publishes a release meanwhile.
- The anchor never follows GitHub back to a release earlier than the newest one it has dealt with (a release deleted, or an earlier one published again). Take the fleet back with `homelab converge --rollback`.
- The canary of a release the anchor publishes is the declared canary, else the first worker, that has reported within two drift checks. Two kinds of worker are passed over: one that is switched off and not parked, and one that fails a deployment it or another worker has converged on. What is wrong there is the machine and not the release, and it still has to be mended.

- `ANCHOR_WATCH_STALE`: the anchor has not watched the fleet lately, so nobody is notified and no heartbeat is stored. It is off, offline or its pull agent does not run.
- `ANCHOR_WATCH_FAILING`: the anchor watched the fleet, and a part of the watch itself failed; the check names which. `notify:*`: no address could be read for a target, or it did not take a notification. Check that it answers with `homelab notify --test`, and run `homelab converge`, which grants the anchor the secret. A notification no target took is sent again at the next watch; one that another target took is not. `watch:heartbeat`: the anchor could not write to the bucket.
- `ANCHOR_RELEASES_STALE`: the anchor follows releases and has not looked for one lately. The fleet keeps the revision it runs.
- `ANCHOR_RELEASE_LOOKUP_FAILED`: GitHub did not name the newest release: no network, `gh` is not signed in on the anchor, or the repository has no release. The next look tries again.
- `ANCHOR_RELEASE_FAILED`: a look for a release ended without a reason of its own, usually because the bucket did not answer. The next look tries again.
- `ANCHOR_NO_DEPLOYMENT`: the bucket names no deployment yet, so there is no configuration to publish a release with. Run `homelab converge` on the manager once.
- `ANCHOR_DEPLOYMENT_INVALID`: the deployment the bucket names is missing or failed its digest. Republish with `homelab converge` on the manager.
- `ANCHOR_DEPLOYMENT_CHANGED`: the manager published a deployment while the anchor prepared one, and the manager's stands. The next look starts from it.
- `ANCHOR_JOBS_NO_BUCKET`: the fleet names an anchor and no bucket, and the bucket is where the anchor reads its work. Declare `state` in `fleet.json` and run `homelab converge`. **Needs a person.**
- `ANCHOR_JOBS_UNREADABLE`: the bucket did not answer when the anchor's record was read. Check it with `homelab state`.
- `WORKER_OFFLINE`: the anchor does not see the worker on the tailnet. Check its power and network, or park it when it is to stay off.
- `MANAGER_SCHEDULE_NOT_REMOVED`: the anchor runs the schedule and the manager's own job could not be removed. Remove it as the remedy says.

## The manager's own policy and scheduled jobs

- **Meaning:** `ansible/macos/manager.yml` did not pass its check-mode run or its apply, or something it declares (network time, the notify job, the rotation of the scheduled jobs' logs) is not in place.
- **Confirm:** The `manager:playbook`, `manager:clock`, `manager:watch` and `manager:job-logs` checks of `homelab converge --dry-run`; on the manager, the check-mode run the remedy quotes.
- **Fix:** Run `homelab converge`, which applies the playbook in check mode first, then for real. What needs root (power settings, reading network time, newsyslog) comes from the one grant: `ansible-playbook -e user=$(id -un) -K ansible/macos/manager-privilege.yml`, run again after an upgrade that changed it.
- **Escalate:** The grant needs an administrator's password, once.

**Builds on the manager.** `manager:build-pressure` measures two declared controls (`buildPressure` in `ansible/macos/policy.json`, installed by the manager playbook): Xcode's bound on concurrent compile tasks, set to the cores less `reservedCores` (never under the minimum) and read when a build starts, so it applies to new builds and interrupts none; and the job `dev.homelab.build-pressure`, which every ten seconds puts the simulator runtime's media analysis and poster helpers (children of `launchd_sim`) and Xcode's build services (children of `xcodebuild`) into background scheduling and lowers their priority. A helper is matched by its own name and its direct parent's name, so the host's media daemon, browsers, foreground apps and unrelated simulators keep their priority, and a process that replaces another is found on the next pass. Background scheduling yields to other work; it is not a hard cap. The check's summary gives the effective compile task bound and what the last pass matched and adjusted. A user LaunchAgent that did the same by hand duplicates it: boot it out and delete it after the first converge that passes this check.

- `MANAGER_CLOCK_UNOBSERVED`: manager clock unobserved: the grant that lets converge read network time is missing. **Needs a person.**
- `MANAGER_JOB_LOG_ROTATION_MISSING`: manager job log rotation missing: the newsyslog drop-in the grant installs is missing or outdated. **Needs a person.**
- `MANAGER_PLAYBOOK_CHECK_FAILED`: manager playbook check failed: nothing was applied.
- `MANAGER_PLAYBOOK_FAILED`: manager playbook failed.
- `INFERENCE_REPLICAS_REQUIRE_FLEET`: a scoped run would change a fleet placement decision. Preview and apply a full converge so the manager and workers use the same assignments.
- `INFERENCE_REPLICAS_UNAVAILABLE`: the requested replicas did not fit. Inspect `homelab capabilities --json`, worker permissions and node budgets. Restore the missing runtime, capacity or connectivity and repeat the preview.
- `INFERENCE_CREDENTIALS_INVALID`: The manager could not read two distinct gateway keys. Check the provider login and the [inference key requirements](inference.md), then converge again.
- `INFERENCE_ORIGIN_CREDENTIALS_REQUIRED`: a worker has an inference placement but no origin credential, or no tunnel credential behind the public gateway, neither installed nor readable with its own login. Declare the secrets the remedy names ([inference](inference.md#cloudflare-worker-gateway)) and let that worker's login read them, then converge again. **Needs a person.**
- `INFERENCE_ORIGIN_INSTALLATION_INCOMPLETE`: the inference origin or its tunnel did not install or does not stay up on this worker, or the origin does not refuse a caller without a credential. Read `journalctl --user -u homelab-inference-origin` and `journalctl -u homelab-inference-tunnel` there and check free disk, then converge again. `systemctl --user cat homelab-inference-origin` shows a drop-in that puts another program in its place: that one has to answer such a caller with 401 or 403.
- `INFERENCE_TUNNEL_HELD`: a warning: a start condition on this worker keeps its tunnel closed, so the public gateway cannot reach its models. To keep it closed, declare `services.inference.gateway` as `private` ([inference](inference.md#private-origins)). To open it, remove the condition, then converge again. **Needs a person.**
- `INFERENCE_ORIGIN_RETIREMENT_FAILED`: a worker without an inference placement still runs its origin. Stop both services on it, then converge again.
- `INFERENCE_PUBLIC_UNREACHABLE`: `check --workers` asked the public inference hostname for `GET /v1/models` and did not get a model list. Confirm DNS, the Cloudflare Worker route, and that a worker origin answers through its tunnel, then run `check --workers` again. **Needs a person.**
- `INFERENCE_PUBLIC_HOSTNAME_UNDECLARED`: a warning: the fleet uses the Cloudflare Worker gateway and has not named `services.inference.hostname`, so notify cannot watch the public API. Set that hostname in `fleet.json`.
- `ORIGIN_UNAVAILABLE`: `homelab models` reached the worker, but its inference origin did not answer: it is stopped, starting, or from a release without runtime control. Read `systemctl --user status homelab-inference-origin` there, then converge again.
- `WORKER_UNREACHABLE`: `homelab models` could not open an SSH session to the worker. Follow the remedy it prints; `homelab check --node WORKER` measures the same connection.
- `MANAGER_SCHEDULE_OFF`: the manager's schedule is off, paused or was never turned on, so nothing keeps the fleet converged. Turn it on from the project that pins homelab, on the manager: `homelab converge --schedule enable --apply --yes`. **Needs a person.**
- `MANAGER_WATCH_INTERVAL_INVALID`: manager watch interval invalid: `manager.schedule.watchMinutes` is outside 5 to 1440.
- `MANAGER_JOB_LOG_OVERSIZED`: logs of the scheduled jobs grew past twice the size newsyslog rotates them at, so it is not rotating them. Check that it runs with the command the remedy prints and read `/var/log/system.log` for its errors.
- `MANAGER_WATCH_FAILING`: the last run of the notify job failed; the check names its exit code. Read the job's error log the remedy names and run `homelab notify` on the manager to see the same failure.
- `MANAGER_CLOCK_NOT_SYNCHRONISED`: network time is off on the manager, and every worker's clock is measured against it. `manager:clock` fails and `ansible/macos/manager.yml` asserts the same. Turn on Set time and date automatically in System Settings > General > Date & Time. **Needs a person.**
- `MANAGER_WATCH_NOT_LOADED`: the launchd job that runs notify on a schedule is not loaded, so no heartbeat reaches the bucket and no notification is sent. Run `homelab converge` on the manager, which installs and loads it.
- `MANAGER_BUILD_PRESSURE_NOT_LOADED`: the launchd job that keeps managed builds from starving the manager's desktop (`dev.homelab.build-pressure`) is not loaded, so simulator helpers and Xcode build services run at foreground priority. Run `homelab converge` on the manager, which installs and loads it with `ansible/macos/manager.yml`.
- `MANAGER_BUILD_PRESSURE_FAILING`: the last pass of the build pressure job failed. Read `~/.local/share/personal/fleet/manager/logs/dev.homelab.build-pressure.err.log`, then run `homelab converge`.
- `MANAGER_BUILD_PRESSURE_STALE`: the job is loaded but its report (`~/Library/Caches/homelab/build-pressure.json`) is older than the policy allows, so the manager slept or the job cannot write it. Read the log above and check `manager:power`.
- `MANAGER_BUILD_PRESSURE_UNSUPPORTED`: this macOS does not accept a control the job uses (named in the summary, `taskpolicy` for background scheduling or `renice` for priority), so the helpers it matches are only partly lowered. The compile task bound still applies. Update macOS, or report it as a homelab issue naming the control.
- `MANAGER_BUILD_PRESSURE_UNMEASURED`: the core count could not be read, so the compile task bound could not be compared. Rerun `homelab check`.
- `MANAGER_BUILD_CONCURRENCY_OVERRIDDEN`: Xcode holds another bound on concurrent compile tasks (`IDEBuildOperationMaxNumberOfConcurrentCompileTasks`) than the policy derives from the cores (all but `buildPressure.xcodeCompileTasks.reservedCores`, never under the minimum), or none. A person set it, or the preference was cleared. Run `defaults delete com.apple.dt.Xcode IDEBuildOperationMaxNumberOfConcurrentCompileTasks` and `homelab converge`; new builds take the bound and running builds are not interrupted.
- `MANAGER_WORKTREE_REAPER_NOT_LOADED`: the manager's settled-worktree orphan cleanup job is not loaded. Run `homelab converge` on the manager to install and load `dev.homelab.worktree-reaper`.
- `MANAGER_WORKTREE_REAPER_FAILING`: the last orphan cleanup run failed. Read `~/.local/share/personal/fleet/manager/logs/dev.homelab.worktree-reaper.out.log` and its `.err.log` companion. Unreadable or replaced T3 thread evidence prevents cleanup. Ensure T3's local state is readable by its user, then run `homelab converge`; never remove evidence to force cleanup.
- `MANAGER_DISK_GC_NOT_LOADED`: the launchd job that runs the manager's disk GC (`dev.homelab.disk-gc`) is not loaded, so nothing removes idle worktrees, unused tool versions or old homelab checkouts on the manager. Run `homelab converge` on the manager, which installs and loads it with `ansible/macos/manager.yml`.
- `MANAGER_DISK_GC_FAILING`: the last run of the manager's disk GC failed; the check names its exit code. Read `~/.local/share/personal/fleet/manager/logs/dev.homelab.disk-gc.err.log`, and start it by hand with `launchctl kickstart gui/$(id -u)/dev.homelab.disk-gc` to see the same failure.
- `MANAGER_DISK_GC_STALE`: the manager's disk GC is loaded but its last report (`~/Library/Caches/homelab/disk-gc.json`) is more than three hours old: launchd does not start it while the manager sleeps, or a run hangs. Read its error log and `manager:power`.
- `MANAGER_BATTERY_HOT`: a warning: the manager's internal battery reached `battery.warnTempC` in `ansible/macos/policy.json`. Improve ventilation around the Mac and keep it out of enclosed spaces while plugged in. **Needs a person.**
- `MANAGER_BATTERY_OVERHEATING`: the manager's internal battery reached `battery.failTempC` in `ansible/macos/policy.json`. Reduce sustained load, improve cooling immediately and inspect the battery for swelling. **Needs a person.**
- `MANAGER_BATTERY_DEGRADED`: a warning: the manager's internal battery capacity dropped below `battery.warnHealthPercent` of design capacity. Consider charge limiting when continuously plugged in and plan a battery replacement. **Needs a person.**
- `MANAGER_BATTERY_FAILED`: the manager's internal battery reports a permanent hardware failure. Stop relying on it for UPS-like buffering and schedule service before swelling occurs. **Needs a person.**

## Notifications (notify)

- **Meaning:** notify could not reach a notification target `notify` in `fleet.json` names, or its address is not stored as a secret.
- **Confirm:** Run `homelab notify --test` and read the `notify:*` checks.
- **Fix:** Store the target's address as the secret the remedy names, or fix the endpoint, then run `homelab notify --test` again.
- **Escalate:** A target that keeps refusing needs whoever runs that endpoint.

- `NOTIFY_DELIVERY_FAILED`: notify delivery failed.
- `NOTIFY_TARGET_UNAVAILABLE`: notify target unavailable.
- `NOTIFY_NOT_CONFIGURED`: `fleet.json` has no `notify` block, so notify notifies nobody: a warning of a scheduled run, a failure of `homelab notify --test`. Add the block with its targets and store each target's address as its secret (`notify-webhook-url`, `notify-ntfy-url`). **Needs a person.**
- `WATCH_HEARTBEAT_NO_BUCKET`: a warning of `watch:heartbeat`: `fleet.json` names no bucket under `state`, so the heartbeat and what the watcher remembers are not kept, and the heartbeat workflow has nothing to read. Name the bucket. **Needs a person.**
- `WATCH_HEARTBEAT_UNWRITTEN`: the heartbeat could not be written to the bucket. Check the bucket credentials the run was given; `homelab state` shows the connection.

## Workflows a fleet's repository calls

- **Meaning:** A reusable workflow of homelab (`fleet-heartbeat.yml`), called from the repository that holds `fleet.json`, failed with the code its error starts with. See [Operations](operations.md).
- **Confirm:** Read the annotations of the failed run on GitHub; on the manager, `homelab notify` and the `manager:watch` check of `homelab converge --dry-run`.
- **Fix:** A heartbeat code is fixed on the manager.
- **Escalate:** A manager that is off or asleep needs a person at it.

- `FLEET_HEARTBEAT_MISSING`: the workflow could not download the heartbeat: the bucket holds none under the prefix, or the inputs or the key the workflow was given do not reach the bucket. Run `homelab notify` on the manager, and compare the workflow's `bucket`, `endpoint` and `prefix` with `state` in `fleet.json`.
- `FLEET_HEARTBEAT_UNREADABLE`: what the bucket holds is not a heartbeat notify wrote. Run `homelab notify` on the manager, which writes a new one.
- `FLEET_HEARTBEAT_STALE`: the fleet was last watched longer ago than `max-age-minutes`. In a fleet with an anchor, the anchor is off or its pull agent does not run (`anchor:watch`). In any other, the manager is off, asleep, offline or no longer watching. Wake it and read `manager:watch` (`MANAGER_WATCH_NOT_LOADED`, `MANAGER_WATCH_FAILING`).

## Local command lock

- `SQLITE_BUSY`: SQLite reports that another command holds the local guard. The CLI translates this into a locked message. Wait for that command to finish and retry; do not delete `sync.guard.sqlite` while commands are running. See [local command locking](state.md#local-command-locking).

## Retired desktop sharing and unattended access

Workers are headless, so nothing shares a desktop; converge retires the
sharing a worker once had. Read the worker checks in
`homelab check --workers --json`. See the manager keychain procedures in
[Ubuntu sync](ubuntu-sync.md).

- `GITHUB_KEYCHAIN_INACCESSIBLE`: the SSH session cannot read the manager login. Trigger the authorized manager LaunchAgent or run the requested sync from the manager desktop. **Needs a person.**
- `GIT_CREDENTIAL_UNAVAILABLE`: Git has the gh helper configured. Check the GitHub principal in the same session.
- `RDP_RETIREMENT_FAILED`: a worker that once shared its desktop could not retire the sharing service. Confirm ownership of the managed credential service (`/etc/systemd/system/homelab-rdp-credential.service`), then rerun converge.
- `TAILSCALE_SSH_MACOS_UNSUPPORTED`: use a supported open-source macOS tailscaled installation for native SSH. **Needs a person.**
- `TAILSCALE_SSH_NETWORK_REQUIRED`: declare the worker's tailnet name and account and verify its enrolled SSH route.
- `TAILSCALE_SSH_VERIFICATION_FAILED`: confirm both devices have tailnet SSH authorization, the expected host keys, and unconditional access for the enrolled accounts. Check the manager distribution and the sudo privileges of the accounts applying the change.

### Directed T3 grants

To hold T3's background activity profile (`balanced`, `performance` or `battery-saver`) on the machines, declare it in fleet.json: `"t3": {"backgroundActivity": {"manager": "balanced", "workers": "battery-saver"}}`, and give one worker its own with `"backgroundActivity"` on its entry. A machine not covered keeps the profile it has, and `custom` cannot be declared. `homelab converge --dry-run` and `homelab check` report drift as `t3:background-activity`, which also catches an upgrade of T3 that resets it; `homelab converge` sets it through T3's own settings, naming only the profile, so threads that are running and every other preference stay as they are. A machine enrolled later is brought to it by its first converge. Each machine's own T3 server is asked, so the check reads the manager's and each worker's after they run.

To authorize every enrolled environment's agents to work with full access on every other enrolled environment, set `t3.meshAccess` to `"full-access"` in fleet.json. Preview with `homelab converge --dry-run`. Each `t3:mesh-link` names the source, destination and measured grant. An unreachable environment or changed identity is reported by `t3:mesh-member`. Restore its T3 service and enrolled tailnet connection, then run converge. Sync adopts healthy grants in place and replaces incorrect grants or grants expiring within seven days. Scheduled sync retries outstanding pairs. Use `homelab check` to measure the links from their sources.

## Resource protection coverage and collection

- **Meaning:** The manager reports platform coverage separately from disk collection. A finished collector run may still contain failed or refused operations.
- **Confirm:** Run `homelab check --json` and inspect `manager:resource-coverage`, `manager:legacy-agents` and the disk GC checks. Check the collector's operation failure count and disk target, and its service or LaunchAgent result.
- **Fix:** Run `homelab converge` to restore user log rotation and retire replaced legacy jobs. Restore free space or credentials before retrying a failed collector operation. The macOS manager's unsupported admission and writer guards require keeping capacity available and placing agent workloads on Ubuntu workers; [the worker contract](worker-contract.md#manager-resource-coverage) states the boundary.
- **Escalate:** If replaced legacy jobs remain after convergence, or collection repeatedly fails, file an issue with check IDs and failure counts. Never include credentials or raw authentication output.

- `DISK_GC_OPERATIONS_FAILED`: one or more collector operations failed, were refused by the reserve, or could not safely inventory open temporary packs. A successful scheduler exit does not establish successful collection.
- `MANAGER_LEGACY_AGENTS_REMAIN`: an exact historical LaunchAgent label remains installed or loaded. Convergence removes it only after its replacement is loaded, preserving service availability.
- `MANAGER_RESOURCE_GUARD_UNSUPPORTED`: macOS has no supported fleet CPU/memory/I/O admission, pressure guard or low-disk writer guard. Scheduled collection and background job priority do not provide those guarantees.

## Continuous unattended SSH verification

- **Meaning:** Native SSH health is measured from the declared manager. A running daemon, reachable port or recently approved browser check is not durable access. Temporary policy grants are excluded before evaluating the effective policy, including the return route to the manager.
- **Confirm:** Run `homelab check --workers --json` on the manager. Check the separate client identity, effective alias, service preference, policy and forwarding checks. Raw netmaps, credentials, delegation URLs and subprocess output are never included in the report.
- **Fix:** `homelab converge` reconciles owned local services and native SSH preferences, then verifies connectivity again. The existing converge schedule retries transient failures; `homelab notify` checks these same failures and sends alerts through configured targets. A consumer infrastructure owner reconciles scoped noninteractive policy, then repeats verification. No browser approval is a permanent remedy.
- **Escalate:** With no reachable SSH route, use [the local network](operations.md#reach-a-worker-while-tailscale-is-down), the consumer-owned console or an independently verified alternate route. A disconnected route cannot repair itself over SSH. Never disable host-key checking, broaden cloud grants implicitly, expose public SSH, reset an existing identity or copy auth responses into an issue.

- `SSH_CLIENT_IDENTITY_UNVERIFIED`: the probe did not originate from the declared authenticated manager, its identity expired, or its daemon/status could not be verified. Restore the manager's existing enrollment and service; a worker checking itself is insufficient. **Needs a person.**
- `SSH_CONFIGURATION_MISMATCH`: effective SSH hostname, user, native port or proxy route differs from the declaration. Reconcile the consumer-owned alias; no personal SSH configuration is rewritten. **Needs a person.**
- `SSH_SERVICE_UNVERIFIED`: the destination's native SSH preference is disabled or its read-only inspection failed. Run converge to reconcile the owned preference/daemon. If the route is lost, use the consumer-owned console.
- `SSH_POLICY_UNVERIFIED`: no supported effective netmap policy could be read. Restore read-only inspection privileges through the existing local privilege owner. A successful login cannot substitute for policy evidence. **Needs a person.**
- `SSH_POLICY_DENIED`: no permanent accepting rule matches the declared source/account, or a preceding matching rule rejects it. The consumer infrastructure owner must reconcile scoped access. **Needs a person.**
- `SSH_POLICY_ACCOUNT_MISMATCH`: the effective policy maps the requested SSH account to a different local account. Reconcile the scoped account mapping with its infrastructure owner. **Needs a person.**
- `SSH_POLICY_FORWARDING_DENIED`: a durable grant exists but does not allow the editor's local forwarding channel. The consumer infrastructure owner reconciles its forwarding permission. **Needs a person.**
- `SSH_FORWARDING_UNVERIFIED`: the bounded direct-tcpip probe did not receive a response from the declared T3 loopback endpoint. Converge the owned endpoint and SSH configuration, resolve any separately reported trust, network, credential or policy failure, then repeat verification. A shell session alone does not pass forwarding.

## Pull-based worker synchronization

- **Meaning:** The manager publishes an immutable deployment manifest, revision bundle and current pointer to the fleet bucket. Each enrolled worker polls the bucket via `homelab-worker-pull.timer`, verifies digests, converges locally and reports structured status to `workers/<node>/status.json`.
- **Confirm:** Run `homelab converge --json` or `homelab notify --json` on the manager, or inspect `journalctl -u homelab-worker-pull` on the worker.
- **Fix:** Ensure the fleet bucket is configured in `fleet.json` and reachable with valid credentials. On the worker, verify `~/.config/homelab/worker-bucket.json` (mode `0600`) and `homelab-worker-pull.timer`.
- **Retry:** A worker tries a deployment that failed again by itself: one poll later, then twice as long after each failure in a row, one drift check (an hour) at most. Another deployment is tried at once. To try the same one now, run `/usr/local/lib/personal-fleet/worker-pull.sh --force` on the worker, as its account.
- **Escalate:** If a worker repeatedly fails pull convergence after network and bucket access are restored, file an issue with the failure code and check IDs (never credentials or raw logs).

- `PULL_DEPLOYMENT_READ_FAILED`: verify bucket access and the current deployment document. Republish with manager converge if the pointer is corrupt.
- `PULL_STATUS_READ_FAILED`: the worker's report could not be read or validated. Restore bucket access and check the next timer run.
- `PULL_NEVER_REPORTED`: the bucket has no report for the worker. Run targeted converge on the manager to bootstrap it.
- `PULL_VERIFICATION_STALE`: more than two drift verification intervals have passed. Check worker connectivity and the timer journal. On the manager run `homelab converge --node ID` to reinstall the declared timer over SSH.
- `FLEET_MANAGER_SSH_AUTH_FAILED`: the manager answered SSH and rejected authentication. Bootstrap directly from the fleet project on the macOS manager with `homelab converge`. Restore authorized SSH access for subsequent hand-offs.
- `SCHEDULE_RELEASE_INSTALL_FAILED`: the following schedule could not ask GitHub for the latest release or could not install it (`gh release view` on the manager tells which); `src/release-install.ts` refused it with one of the `RELEASE_*` codes below, which running it by hand prints. The installed release is unchanged, and the next tick retries.
- `SCHEDULE_RELEASE_INVALID`: the staged package lacks valid release provenance or a usable entry point. Restore the pinned schedule from the project with `homelab converge --schedule enable --apply --yes`.
- `RELEASE_USAGE`: the release installer was started without `--name`, `--prefix` and `--version`, or the package names no GitHub `repository` in package.json. Run it as `homelab converge --schedule follow` or `enable` starts it.
- `RELEASE_VERSION_INVALID`: the version asked for is neither `X.Y.Z` nor `latest`. Ask for a published version.
- `RELEASE_DOWNLOAD_FAILED`: `gh release download` failed: no network to GitHub, `gh` is not on the schedule's PATH or not signed in, or the release does not exist. Run `gh release view --repo <repository>` on the manager to see which.
- `RELEASE_ASSETS_INVALID`: the release does not hold exactly one `homelab-X.Y.Z.tar.gz`, its `SHA256SUMS` and its `.sigstore.json` attestation, or holds another version than the one asked for. Nothing was unpacked; a release published by `release.yml` holds all three.
- `RELEASE_DIGEST_MISMATCH`: the tarball does not match the digest `SHA256SUMS` lists for it. Nothing was unpacked. Releases are immutable, so this is a corrupted download or a tampered asset: download it again, and if it still does not match, report it as a security issue. **Needs a person.**
- `RELEASE_ATTESTATION_FAILED`: `gh attestation verify` did not prove the tarball was built by the source repository's `release.yml`. Nothing was unpacked. An old `gh` without attestation support fails this too (`gh attestation --help`); otherwise treat the release as untrusted and report it. **Needs a person.**
- `RELEASE_UNPACK_FAILED`: the verified tarball did not unpack to `homelab-X.Y.Z/` with a package.json. The installed release is unchanged; report the release.
- `RELEASE_DEPENDENCIES_FAILED`: `bun install --frozen-lockfile --production --ignore-scripts` failed in the unpacked release: no network to the package registry, or a lockfile Bun refuses. The installed release is unchanged and the next tick retries.
- `RELEASE_INSTALL_FAILED`: the verified release could not be moved to `node_modules/` in the schedule's runtime. The previous release was put back. Check the permissions and free space of `~/.local/share/personal/fleet/manager/runtime`, or `followed` beside it for a schedule that follows releases.
- `SCHEDULE_RELEASE_CONVERGE_FAILED`: inspect the candidate's converge report in the schedule log. Correct the reported failure and retry, or enable the pinned schedule from the project.
- `DEPLOYMENT_BUCKET_NOT_CONFIGURED`: no storage bucket is configured under `state` in `fleet.json`, so no deployment could be published for pull-based workers. Configure `state` in `fleet.json` and rerun converge. **Needs a person.**
- `DEPLOYMENT_PUBLISH_FAILED`: uploading the revision bundle, deployment manifest or current pointer to the fleet bucket failed. Verify bucket credentials and connectivity with `homelab state`, then rerun converge.
- `WORKER_PULL_SUPERSEDED`: another deployment became current during verification. Compare the two deployment IDs in the remedy. Let the current rollout finish and check the worker reports. The manager leaves the earlier run unverified.
- `HOMELABD_NOT_CONFIGURED`: the [canary trial](topology.md#compare-releases-on-one-canary) lacks a node ID, source repository or worker bucket. Check the worker's enrollment and let the pull agent install the current units before restarting the trial.
- `HOMELABD_INVALID_DEPLOYMENT`: the published manifest is missing, invalid or disagrees with the pointer. Check the current deployment and its digest. If the next pass still fails, republish the approved configuration with `homelab converge`.
- `HOMELABD_REPORT_FAILED`: the canary could not complete its read-only comparison. Check bucket access, worker receipts and temporary disk space, then retry the trial. Inspect `journalctl -u homelabd-report.service` for repeated failures.
- `WORKER_PULL_TIMEOUT`: an enrolled worker did not report convergence for the published deployment before the wait deadline. Check its connectivity and `journalctl -u homelab-worker-pull` on the worker; it will catch up automatically once reachable.
- `WORKER_PULL_FAILED`: the worker pulled the published deployment and reported a blocking convergence failure. Inspect the worker's reported checks or `journalctl -u homelab-worker-pull`.
- `PULL_MANIFEST_INVALID`: the published deployment manifest in the bucket was missing or failed digest verification. Republish with `homelab converge` on the manager.
- `PULL_CONFIG_DIGEST_MISMATCH`: the fleet configuration text did not match its SHA-256 digest in the manifest. Republish with `homelab converge` on the manager.
- `DEPLOYMENT_PRUNE_FAILED`: the deployment was published, but older ones could not be removed from the bucket: a warning, and the bucket keeps growing. Give the bucket credentials permission to list and delete objects; the next publication removes what is left.
- `PULL_BUNDLE_MISSING`: the content-addressed Git bundle for the approved revision was not found in the bucket. Republish with `homelab converge` on the manager.
- `PULL_BUNDLE_DIGEST_MISMATCH`: the downloaded revision bundle failed SHA-256 verification. Republish with `homelab converge` on the manager.
- `PULL_GIT_INIT_FAILED`: initializing the fleet-owned revision directory on the worker failed. Check disk space and permissions under `~/.local/share/personal/fleet/revisions`.
- `PULL_GIT_FETCH_FAILED`: fetching the approved commit from the verified bundle failed on the worker. Remove the incomplete revision directory so the next pull retries cleanly.
- `PULL_GIT_CHECKOUT_FAILED`: checking out the approved commit failed on the worker. Inspect and remove any corrupted revision directory under `~/.local/share/personal/fleet/revisions`.
- `PULL_CONVERGE_FAILED`: local `node-converge` did not return valid JSON check evidence during a pull run. Inspect `journalctl -u homelab-worker-pull` on the worker.

## Ephemeral cloud GPU rentals

- **Meaning:** A cloud GPU provider API call failed during offer comparison, provisioning, status inspection, extension or teardown verification (`src/rental/providers.ts`).
- **Confirm:** Run `homelab rent --compare` or `homelab rent --status --id ID` with valid provider API credentials in the secrets provider.
- **Fix:** Check network connectivity and provider API status, then rerun the command. Failed creations automatically attempt teardown and release verification; confirm with `homelab rent --status --id ID` or `homelab rent --reconcile --apply --yes`.
- **Escalate:** If a provider still reports a running instance after teardown, terminate it in the provider console and rerun `homelab rent --teardown --id ID --apply --yes`.

- `RENTAL_PROVIDER_HTTP_ERROR`: the cloud GPU provider API returned an unexpected HTTP status during offer lookup or instance inspection. Confirm the provider API key and account status, then rerun `homelab rent`.
- `RENTAL_PROVIDER_UNREACHABLE`: the cloud GPU provider API could not be reached within the request timeout. Check outbound network access and provider status, then rerun `homelab rent`.
- `RENTAL_PROVISION_FAILED`: creating the cloud GPU instance failed or returned no instance identifier; any partially created resource is cleaned up automatically. Inspect the provider's availability and rerun `homelab rent --compare`.

## Private chat

- **Meaning:** The chat `services.chat` declares did not converge (`ansible/chat/`, `src/chat.ts`). Both codes are warnings: the worker, its models and Grafana are unaffected.
- **Confirm:** On that worker, `docker ps --filter name=homelab-chat` and `curl -fsS http://127.0.0.1:11437/health`.
- **Fix:** Run `homelab converge`. Conversations stay in `/var/lib/homelab/chat`.
- **Escalate:** A chat that opens but gets no answer has a model problem: read `journalctl --user -u homelab-inference-origin` on that worker. If every answer is "Forbidden" or "Unauthorized", the API refuses the chat's key: set `services.chat.api` (docs/inference.md).

- `CHAT_INCOMPLETE`: the chat or its metrics tools did not start, or did not take their settings. Read `docker logs homelab-chat` and `docker logs homelab-chat-metrics`, check that the inference origin runs and that nothing else holds tailnet port 8445.
- `CHAT_RETIREMENT_FAILED`: a worker still runs the chat although `services.chat` names another or none. Remove the containers `homelab-chat` and `homelab-chat-metrics` there, then converge.

## Observability (VictoriaMetrics and Grafana)

- **Meaning:** The native observability hub or an exporter did not converge (`ansible/observability/`, `src/monitoring/observability.ts`). Beszel is unaffected; it keeps running until the cutover.
- **Confirm:** On the hub host, `curl -fsS http://127.0.0.1:8428/health` and `curl -fsS http://127.0.0.1:3000/api/health`; on a worker, `systemctl status node-exporter.service`.
- **Fix:** Run `homelab converge`. If a pinned download fails, check outbound access to GitHub and dl.grafana.com; if a health endpoint still fails, read `journalctl -u victoriametrics.service` and `journalctl -u grafana.service` and preserve the data under `/var/lib/homelab/anchor/observability`.
- **Escalate:** A Grafana admin account that will not appear means the optional secret `monitoring-observability-password` was not readable on the hub host at first start, or the hub data already exists (the password is only read when Grafana first creates its database). Password sign-in is disabled regardless, so this only affects a break-glass account, not access.

- `OBSERVABILITY_NOT_ANCHOR`: the observability hub was asked to converge on a machine that is not the anchor. Run converge on the anchor.
- `OBSERVABILITY_NOT_MANAGER`: the manager hub was asked to converge in a fleet that names an anchor. The hub runs on the anchor.
- `OBSERVABILITY_HUB_INCOMPLETE`: the hub playbook did not apply. Inspect pinned downloads, systemd units and free disk, then rerun `homelab converge`.
- `OBSERVABILITY_CONNECTOR_INCOMPLETE`: the anchor of a fleet without Beszel could not start the Cloudflare connector that publishes Grafana. Read `docker logs personal-beszel-cloudflared-1` there and check that the secret `monitoring-tunnel-token` is readable. The tailnet route is unaffected.
- `OBSERVABILITY_HUB_UNHEALTHY`: the playbook applied but a health endpoint did not answer. The check's remedy names the failing service and its exact probe: on the anchor, `curl -fsS http://127.0.0.1:8428/health` / `curl -fsS http://127.0.0.1:3000/api/health`, `systemctl status victoriametrics.service grafana.service`, then `journalctl -u <service> -n 100`; on the manager, `launchctl print gui/$(id -u)/dev.homelab.victoriametrics` and the Grafana equivalent. Preserve the hub data (`/var/lib/homelab/anchor/observability` on the anchor), fix the failing service, then rerun `homelab converge`.
- `OBSERVABILITY_RETIREMENT_FAILED`: a former anchor still runs the observability hub. On it run `sudo systemctl stop grafana.service victoriametrics.service && sudo systemctl disable grafana.service victoriametrics.service`, preserving its data, then converge.
- `OBSERVABILITY_AGENT_INCOMPLETE`: the exporter playbook did not apply on a worker. Check sudo, outbound access to GitHub for the pinned downloads, and free disk on the worker, then rerun converge from the manager.
- `OBSERVABILITY_AGENT_STOPPED`: an exporter service is not active after the playbook applied. The remedy names the service: `systemctl status <service>` and `journalctl -u <service> -n 100` on the worker.
- `OBSERVABILITY_AGENT_UNREACHABLE`: an exporter service is active but does not answer `curl -fsS http://<tailnet address>:<port>/metrics`. Check Tailscale is up on the worker and that the address in `fleet.json` is that machine's tailnet address; then the service's status and journal, and rerun converge.
- `OBSERVABILITY_PUBLIC_ENDPOINT_OFFLINE`: the declared `observabilityPublicUrl` did not answer Grafana's health endpoint through the Cloudflare tunnel (a Cloudflare 530 with error 1033 means the tunnel has no connector attached). First confirm Grafana itself with `curl -fsS http://127.0.0.1:3000/api/health` on the hub host, then add a tunnel ingress rule for the host to `http://127.0.0.1:3000` on the hub host and a proxied DNS record for it, and confirm a connector is running (`docker logs personal-beszel-cloudflared-1` on the anchor), then run `homelab converge`. The tailnet route is unaffected.
