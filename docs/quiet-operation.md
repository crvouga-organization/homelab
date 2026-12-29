# Quiet worker operation and hardware longevity mode

The Ubuntu baseline imports `tasks/quiet.yml` and, as its last step,
`tasks/gpu.yml`. `ansible/ubuntu/quiet.yml` applies only this policy to
existing workers. Containers are skipped and
physical-only CPU/GPU controls are skipped inside virtual machines. Each
adapter reads its targets from `/usr/local/lib/homelab-longevity-policy.json`
(rendered from `longevity` in `ansible/ubuntu/policy.json`) and validates all
required kernel or GPU interfaces before making any writes.

| Physical hardware                       | Policy                                                                                                    | Owner                               |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| MS-A2, Ryzen 9 9955HX, `amd-pstate-epp` | `powersave` governor, `power` EPP, hardware minimum, boost on, 2.6 GHz ceiling                            | `homelab-quiet-amd.service`         |
| Other `amd-pstate-epp` CPUs             | `powersave` governor, `power` EPP (or `balance_power`), 70% ceiling clamped above `lowest_nonlinear`      | `homelab-quiet-amd-generic.service` |
| Active `intel_pstate` CPUs              | `powersave` governor, `power` EPP (or `balance_power`), `max_perf_pct` capped at 75% (above min)          | `homelab-quiet-intel.service`       |
| Apple Silicon (`apple-cpufreq`)         | `schedutil` governor, boost disabled when writable; fans left to SMC firmware                             | `homelab-quiet-apple.service`       |
| Controllable NVIDIA & discrete AMD GPUs | Persistence mode (NVIDIA), power limit capped at 75% of default (clamped to min); fans stay with firmware | `homelab-longevity-gpu.service`     |

These are boot-time oneshot services without polling. Hardware and the kernel
respond to work and return to idle automatically. Repeat provisioning repairs
runtime drift. While a worker is warm, its [guard](ubuntu-sync.md#machine-policy-by-platform)
has the same script keep the clock below its ceiling, by up to a quarter. That
is no drift, and it always counts from the declared ceiling, so a crash cannot
leave a worker slow. AMD and Intel `power-profiles-daemon` are stopped, disabled and
masked to ensure a single owner; this also removes its desktop power-profile
selector. Existing TuneD, TLP, auto-cpufreq or system76-power ownership is
refused. Apple `power-profiles-daemon` has a placeholder driver on the tested
hardware and does not manage its frequency domains; `homelab-quiet-apple.service`
orders `After=systemd-modules-load.service` rather than `power-profiles-daemon.service`
(which itself orders `After=multi-user.target` and otherwise created a systemd
ordering cycle that dropped the service at boot).

The policy is chosen for a long hardware life, not peak speed: a worker that
runs agents around the clock should hold steady temperatures well below the
CPU's thermal limit. On the MS-A2 the `scaling_max_freq` ceiling (2.6 GHz,
`longevity.cpu.msA2.maxFreqKHz` and `AMD_MAX_KHZ` in `quiet-cpu.py`) combined
with `power` EPP keeps sustained temperatures under 78°C and package power
near 44 W under heavy concurrent agent load (down from 80–82.5°C / 54–57 W at
3.0 GHz and 88.8–89.8°C / 69–76 W at 3.6 GHz). Boost stays on below the
ceiling. Idle states, PCIe ASPM, NVMe APST and networking policy are unchanged
so stability is preserved (see below). On Apple Silicon workers, `quiet-cpu.py`
sets `schedutil` and disables writable boost frequencies while leaving fans to
the SMC firmware, and `tasks/quiet.yml` removes any
`/etc/modprobe.d/60-homelab-macsmc-fan.conf` an earlier release left. Holding
fans at their maximum around the clock wore the bearings for no gain: the
Studio idles near 28°C at 1000 RPM. The MS-A2s have no OS fan interface; their
fan mode stays in firmware. Discrete GPUs expose no fan override here; only
writable power limits with defaults (NVIDIA `nvidia-smi -pl`, discrete AMD
`power1_cap`) are capped at 75% to cut VRM heat and connector load.

### A GPU that hangs, refuses or is gone

A worker does the rest of its work without its GPU, so a GPU fault stays with
the GPU:

- `nvidia-smi` can get stuck in the driver, where not even `SIGKILL` reaches
  it. Only `longevity-gpu.py` asks the driver, for converge and the checks. It
  gives up after 10 seconds, waits for nothing it had to kill, and starts no
  second `nvidia-smi` next to a stuck one. Each runs in a scope of its own, so
  a stuck one does not keep the pull that asked from ending.
- A GPU that refuses its power limit is a warning (`gpu-power-policy` in
  `worker:performance`). It fails no converge and holds up no deployment.
- At boot the unit waits up to 45 seconds for a driver that is still loading.
- Where NVIDIA's tools are installed, a GPU that is not on the PCI bus, does not
  answer or asks for a reset is a warning of `worker:hardware-health`. The
  worker also asks its idle reboot for **one** reboot: an external GPU that had
  no power yet while the worker started is usually found by the next start. If
  that does not help, no other reboot follows. A GPU that did come back and is
  lost again gets the next one a day later at the earliest.

### What a GPU reports about itself

`worker:hardware-health` also reads what the driver of an NVIDIA GPU counted
since the worker started. Each finding is a warning and holds up no deployment:

| Finding                       | What the driver or the kernel says                                                                              | From which value on                    |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `HARDWARE_GPU_NEEDS_RESET`    | The recovery action the driver concludes from every error it logs (Xid)                                         | any action                             |
| `HARDWARE_GPU_MEMORY_ERRORS`  | Uncorrectable ECC errors                                                                                        | the first                              |
| `HARDWARE_GPU_MEMORY_FAILING` | Spare memory could not take the place of a faulty part                                                          | once in the life of the card           |
| `HARDWARE_GPU_THROTTLED`      | How long it slowed itself because its core or its memory was too hot                                            | `longevity.gpu.slowedWarnSeconds` (60) |
| `HARDWARE_GPU_POWER_BRAKE`    | How long its power supply made it slow down                                                                     | `longevity.gpu.slowedWarnSeconds` (60) |
| `HARDWARE_GPU_LINK_NARROW`    | Its PCIe lanes, held against the most this card had in this place (`/var/lib/homelab-longevity-gpu/links.json`) | fewer                                  |

Slowing down to stay within the power limit is not a finding: the limit is set
to do that. Corrected memory errors are none either, for they did no harm. Some
things cannot be measured, so nothing here vouches for them:

- **The temperature of GDDR7 memory.** The driver gives none for an RTX PRO 6000
  Blackwell. Memory that is too hot shows as `HARDWARE_GPU_THROTTLED` only.
- **Memory errors with ECC switched off.** A card without ECC counts none.
- **Whether the fan turns.** The driver gives the speed the fan was told to run
  at.
- **The speed of the PCIe link.** An idle GPU lowers it on purpose.
- **Most of this with an older driver.** One that does not know every field is
  asked for the temperature alone.

## Errors on PCI Express

Drives, network cards and GPUs are connected through PCI Express. A garbled
transfer is repeated, so nothing is lost, but many of them announce a bad
contact, cable or drive. The kernel counts them, and `worker:hardware-health`
warns with `HARDWARE_PCIE_ERRORS` from `longevity.pcie.repeatedWarnPerDay` (24)
a day on, or when one was lost for good. The options `pcie_aspm=off` and
`pci=noaer` keep the kernel from counting: then it warns with
`HARDWARE_PCIE_UNSEEN`.

Some drives garble transfers only when they save power. `ansible/ubuntu/drives.rules`
names these models, and udev keeps them awake. A Kingston OM8TAP4 repeated 113
transfers a day for four weeks, and none since. Every other drive goes on saving
power, for that keeps it cool. The kernel option
`nvme_core.default_ps_max_latency_us=0`, which is often suggested, would keep
all of them awake.

## When a machine cools worse than before

Dust and dried thermal paste make a machine warmer over months. Its temperature
does not show that: a CPU that works more is warmer as well, and the [worker
guard](ubuntu-sync.md#machine-policy-by-platform) slows one that gets warm. So a
worker compares hours in which its CPU used the same power.

- `homelab-longevity.timer` reads the CPU's energy counter
  (`/sys/class/powercap/intel-rapl:0`) with its temperature. Each full hour
  gives one average of both.
- The temperature of an hour is kept by week and by power, in steps of two
  watts, in `/var/lib/homelab-longevity/cooling.json`. It holds a year.
- Each hour of last week is held against the best earlier week: the one in which
  the CPU was coolest at that power, for six hours at least. When half of them
  were `longevity.cooling.warmerC` (12°C) warmer, `worker:hardware-health` warns
  with `HARDWARE_COOLING_WORSE`. It says nothing with fewer than
  `comparedHours` (48) to compare.

A warmer season or a GPU that works for some days stays below that. What this
cannot see:

- **A cooler that was bad from the start.** Compare machines of the same model:
  the summary of `worker:hardware-health` has the temperature.
- **An Apple Silicon worker.** Its firmware turns the fan up instead, and it has
  no such counter. A virtual machine has none either.

## Worker-wide performance, cooling and longevity policy

`ansible/ubuntu/policy.json` (`longevity`, `performance` and `resourceSafety`),
`ansible/ubuntu/tasks/power.yml`, `ansible/ubuntu/tasks/resources.yml`,
`src/worker-performance.ts` (`worker:performance`), `src/drive-health.ts`
(`worker:drive-health`) and `src/hardware-health.ts` (`worker:hardware-health`)
apply and measure the same baseline across every non-container Ubuntu worker:

- **Kernel, VM and I/O sysctl (`/etc/sysctl.d/60-personal-fleet-perf.conf`):**
  raised watcher, file-handle and memory-map headroom (`fs.inotify.*`,
  `fs.file-max`, `vm.max_map_count`), cache-friendly VFS retention
  (`vm.vfs_cache_pressure=50`), tighter background dirty writeback thresholds
  (`vm.dirty_background_ratio=5`, `vm.dirty_ratio=15`,
  `vm.dirty_writeback_centisecs=1500`, `vm.dirty_expire_centisecs=3000`) to
  avoid large stall spikes, `-kernel.sched_autogroup_enabled=0` for predictable
  multi-process build scheduling, and enlarged socket buffers and connection
  queues (`net.core.rmem_max`, `net.core.wmem_max`, `net.core.somaxconn`,
  `net.core.netdev_max_backlog`, `net.ipv4.tcp_*`, `tcp_mtu_probing=1`,
  `tcp_fastopen=3`, `tcp_slow_start_after_idle=0`). `vm.swappiness` is owned
  solely by `60-personal-fleet-zram.conf` (`180`) so compressed memory swap is
  not overridden back down.
- **TCP BBR + FQ pacing (`/etc/modules-load.d/60-personal-fleet-bbr.conf` and
  `/etc/sysctl.d/60-personal-fleet-bbr.conf`):** enables `net.core.default_qdisc
= fq` and `net.ipv4.tcp_congestion_control = bbr` wherever the kernel provides
  `tcp_bbr` and `sch_fq`.
- **Compressed swap (`/etc/systemd/zram-generator.conf`):** sets
  `zram-size = min(ram / 2, 16384)` with `compression-algorithm = zstd` so more
  swap stays in compressed RAM before spilling to SSD swap. When an existing
  worker's active `dev-zram0.swap` is smaller than target, `converge` restarts
  it immediately if unused, or marks `/var/run/reboot-required` (with
  `systemd-zram-generator` recorded in `/var/run/reboot-required.pkgs`) when it
  holds swapped pages so the next idle reboot resizes it safely.
  `ubuntu:resource-safety` verifies the declared zram formula, `journald`
  write-reduction drop-in, and 60-second workload evidence timer interval.
- **Reduced SSD write amplification:** `journald` sets `Compress=yes`,
  `SyncIntervalSec=15m` and `ForwardToSyslog=no` (eliminating duplicate rsyslog
  writes; emergency through error messages still flush immediately), and
  `personal-fleet-workload-evidence.timer` samples every 60 seconds (halving
  disk churn while retaining 4 hours of history). `noatime` is intentionally not
  enabled because `disk-gc.py` and `maintenance.py` rely on `st_atime`.
- **Open-file limits:** declares `DefaultLimitNOFILE=1048576` in both
  `/etc/systemd/system.conf.d/61-personal-fleet-nofile.conf` and
  `/etc/systemd/user.conf.d/61-personal-fleet-nofile.conf` so user-scoped
  T3 agents and language servers inherit the limit.
- **Daily SSD TRIM (`/etc/systemd/system/fstrim.timer.d/60-personal-fleet.conf`):**
  runs `fstrim.timer` daily with randomized delay for SSD wear-leveling and
  sustained write performance.
- **Scheduled SMART self-tests (`/etc/smartd.conf`):** on physical workers with
  NVMe, ATA or SAT drives, `tasks/quiet.yml` refuses unmanaged custom configs,
  writes `DEVICESCAN -d removable -n standby -s (S/../../7/02|L/../01/./03)`
  (weekly short, monthly long self-test) and enables `smartmontools.service`.
  `worker:performance` verifies the managed config and running daemon.
- **Drive wear and temperature (`worker:drive-health`):** reads each NVMe and
  SATA/ATA drive's own counters with the pinned `smartmontools` and holds them
  to `driveHealth` and `longevity.thermal` in the policy. It surfaces non-zero
  NVMe unsafe shutdown counts, warns on fast projected NVMe wear
  (`warnDaysLeft`), high wear (`warnUsedPercent`), drive temperature at or above
  60°C, or NVMe warning temperature time, and fails on critical warnings, failed
  SMART status, media or sector errors, exhausted spare, critical temperature
  time, temperature at or above 70°C, or worn-out drives.
- **Hardware thermal, throttle and memory health (`worker:hardware-health`):**
  runs `/usr/local/lib/homelab-hardware-health.py` to read CPU, GPU, DIMM
  (`spd5118`/`jc42`), and NVMe composite (`temp1_input`) temperatures,
  Apple Silicon `macsmc_hwmon`/`macsmc-hwmon` temperatures mapped strictly by
  `temp*_label` (so NAND is never misclassified as CPU), deduplicated CPU
  thermal throttle counters (by `physical_package_id` / `core_id`), EDAC
  memory error counters and [what a GPU reports about
  itself](#what-a-gpu-reports-about-itself). Warns at CPU 80°C, GPU 80°C, DIMM 65°C, NVMe 60°C,
  thermal throttling, or correctable ECC errors (calibrated above steady 2.6 GHz
  build peaks so alerts do not flap); fails at CPU 85°C, GPU 85°C, DIMM 75°C,
  NVMe 70°C, or uncorrectable ECC errors. It also warns when a CPU [cools worse
  than before](#when-a-machine-cools-worse-than-before), and of [errors on PCI
  Express](#errors-on-pci-express).
- **CPU workload controls:** the manager's default placement limit and worker
  job admission defer new heavy work at 75°C. The [worker guard](ubuntu-sync.md#machine-policy-by-platform)
  slows a worker gradually from 60°C on, first by its clock and then by the CPUs
  its agents may use, down to 12% at 70°C. Drives and memory modules count too.
  Beszel's sustained temperature alert and the inference gateway's GPU limit
  remain at 78°C.
- **Early longevity notifications (`homelab notify`):** what a drive, a sensor,
  a GPU or the manager's battery warns of [reaches the configured
  targets](operations.md#notifications-and-the-heartbeat) before a check fails.
  Heat that comes and goes with the load is told once a day.
- **macOS manager longevity:** `pmset` enables `lowpowermode 1` on AC power
  where supported, and `manager:battery-health` reads `AppleSmartBattery` to
  warn below 80% design capacity or at 38°C and fail at 45°C or permanent
  battery failure (desktop Macs report not applicable).

`homelab check --workers` measures live kernel sysctls, TCP BBR, system and
user open-file drop-ins, `fstrim.timer`, and physical CPU/GPU longevity policies
and cooling state under the required `worker:performance` check (repaired by
`power`, which applies `tasks/power.yml`, `tasks/quiet.yml` and `tasks/gpu.yml`).

## Measurements and limits

The audited workers run Ubuntu 26.04.1. Both MS-A2s have AMI BIOS 1.03 and kernel
7.0.0-44. The Studio has U-Boot 2025.10-1 and Asahi kernel 7.3.0-1001.
Each round used 20 seconds of background activity, 40 seconds of GCC compilation
with up to 16 processes, and 30 seconds of recovery, sampling sensors every
second. This is a synthetic compilation benchmark, not an application build or
long thermal soak. Other developer jobs continued; these are not controlled
idle conditions.

| Worker        | Compile units/s before → after | Compile power before → after | Background busy % before → after |
| ------------- | ------------------------------ | ---------------------------- | -------------------------------- |
| MS-A2 A       | 26.12 → 26.20                  | 90.61 → 90.78 W CPU package  | 2.08 → 1.85                      |
| MS-A2 B       | 29.41 → 29.50                  | 90.80 → 90.53 W CPU package  | 1.18 → 1.27                      |
| M2 Max Studio | 32.69 → 32.75                  | 56.74 → 56.93 W SMC AC input | 1.70 → 0.33                      |

The table uses a repeated AMD comparison after background activity fell. Initial
AMD runs were confounded by changing VM and Bun/Node development activity; one
initial comparison suggested a 12.7% slowdown, which the repeat did not
reproduce. Both repeated AMD compile results differ by about +0.3%, and full-load
package power remains around 91 W. Background windows still have different CPU
activity and thermal histories, so small power differences cannot be attributed
to policy. AMD package power excludes peripherals and cannot be compared directly
with Studio AC input.

A rejected AMD power-saver trial disabled boost and reduced compilation to
14.45/16.42 units/s (43–45% slower), despite lowering package power to
28.68/33.28 W. It is not deployed.

Studio background AC input averaged 10.34 → 9.33 W with different CPU activity;
recovery averaged 10.10 W in both rounds. Both fans remained around 994–997 RPM.
Its exposed SMC temperature is **NAND**, not CPU temperature; CPU headroom and
throttling cannot be established from it. AMD exposes no fan RPM or PWM.
With the retained policy, AMD peak Tctl was 94.9/87.9°C and peak CCD readings
were 98.2/97.2°C. Check the hotter worker's rack airflow and cooling condition.
**No acoustic improvement is claimed:** no sound meter was available.

AMD C3 and Apple CPU power-down idle states were already enabled, as was AMD
preferred-core scheduling. AMD NVMe APST already allowed 100 ms latency and
audio controllers already used runtime suspension. One SSD had recurring
correctable PCIe receiver errors before tuning, so aggressive ASPM and generic
peripheral autosuspend were not applied. Active VMs, coding sessions,
Redis and safety monitors were preserved. No unnecessary workload was
established strongly enough to justify termination. The fanless macOS manager
retains its awake policy and its available proxy/monitoring containers.

### Longevity ceiling (December 2026)

Measured on MS-A2 B (BIOS 1.03, kernel 7.0.0-48) with agents still running,
so each figure is the median of repeated runs. Sustained: `stress-ng --cpu 16
--cpu-method matrixprod` for 240 s, Tctl sampled every 2 s, package power from
RAPL energy. Real job: this repository's `bun run test` three times in a row,
three runs per ceiling.

| Ceiling             | Sustained Tctl avg / peak | Package power | stress-ng ops/s | Real job       | Real job Tctl peak / avg |
| ------------------- | ------------------------- | ------------- | --------------- | -------------- | ------------------------ |
| none (5.06 GHz)     | 87.5–88.0 / 89–92°C       | 79–82 W       | 19,989–20,639   | 31.0 s         | 94 / 87.6°C              |
| boost off (2.5 GHz) | 75.0 / 76°C               | 42 W          | 8,965 (−55%)    | not deployable |                          |
| EPP `power`         | 87.5 / 92°C               | 77 W          | 20,207          | —              | —                        |
| 4.0 GHz             | 87.3 / 90°C               | 74 W          | 20,086          | 34.0 s (+9%)   | 75 / 73°C                |
| 3.8 GHz             | 87.4 / 91°C               | 67 W          | 18,491 (−9%)    | 35.5 s (+14%)  | 73 / 72°C                |
| **3.6 GHz**         | **79.5 / 82°C**           | **58 W**      | 17,650 (−12%)   | 35.9 s (+16%)  | **69 / 68°C**            |
| 3.5 GHz             | 78.4 / 81°C               | 52 W          | 17,496 (−13%)   | —              | —                        |

EPP alone changes nothing under load. Between 4.0 and 3.8 GHz the sustained
temperature does not move, because the chip already settles there at its
thermal limit; 3.6 GHz held sustained work below 80°C in that run, on an
otherwise light worker. It did not hold on a busy one: see below. The clock ceiling still applies while builds start immediately.

### Ceiling under a real agent load (December 2026)

3.6 GHz was then measured with the workers' own agents and builds running
beside the load: `stress-ng --cpu 16 --cpu-method matrixprod` at nice 10 for
55 s per ceiling, Tctl and RAPL package power averaged over the last 23 s.
MS-A2 B was measured twice, in opposite orders, because the background load
moves (load average 24–56) and heat carries over between steps.

| Ceiling     | MS-A2 B Tctl avg | MS-A2 B package | MS-A2 A Tctl avg | MS-A2 A package |
| ----------- | ---------------- | --------------- | ---------------- | --------------- |
| 3.6 GHz     | 88.8–89.8°C      | 69–76 W         | 79.7°C           | 45 W            |
| 3.2 GHz     | 82.4–84.5°C      | 56–62 W         | 76.3°C           | 39 W            |
| 3.0 GHz     | 80.0–82.5°C      | 54–57 W         | 78.4°C           | 40 W            |
| **2.6 GHz** | **78.0°C**       | **44 W**        | **76.2°C**       | **35 W**        |

A busy worker therefore ran at the chip's thermal limit under the 3.6 GHz
ceiling. 3.0 GHz took 7–9°C and 15–22 W off MS-A2 B. MS-A2 A was cooler and
its differences are within the noise of its background load. The cost on
MS-A2 B at 3.0 GHz was 15–25% less `stress-ng` work per CPU-second; the ratio of
the ceilings is 17%, and the rest moves with the background load. The deployed
2.6 GHz longevity ceiling gives up another 13% for about 2–4°C more headroom.

MS-A2 A reached the same temperature at about 40 W that MS-A2 B reached at
54 W: its cooler moves less heat. Clean it, check its airflow and fan mode, and
repaste it if that changes nothing.

### Slowing a warm worker (December 2026)

Two fixed limits for agents (25% of the CPUs at 75°C, 12% after a minute there)
made MS-A2 B swing between 66 and 74°C, and kept the agents of MS-A2 A at a
quarter or less for 94% of a day. Lowering the clock instead was measured on both
under their own load, 55 s per limit, in the order 2.6, 2.0, 1.5, 2.6, 1.5 GHz:

| Clock limit | B: W per busy CPU | B: W per CPU and GHz | A: W per busy CPU | A: W per CPU and GHz |
| ----------- | ----------------- | -------------------- | ----------------- | -------------------- |
| 2.6 GHz     | 1.63              | 0.79                 | 2.59              | 1.36                 |
| 2.0 GHz     | 1.26              | 0.77                 | 2.21              | 1.29                 |
| 1.5 GHz     | 1.11              | 0.81                 | 1.69              | 1.20                 |

The clock takes heat away as well as a limit on CPU time does, for about the same
work per watt. It saves little by itself. It comes first because it reaches jobs
outside the agents' slice too, and because a job at its CPU limit stands still for
part of every 100 ms. MS-A2 A stayed at 74–77°C at every step with 5 busy CPUs:
most of its heat does not come from work, so only better cooling helps it.

### Rejected: holding writes back longer (December 2026)

Raising `vm.dirty_expire_centisecs` from 3000 to 12000 was meant to keep
build output that is deleted within two minutes off the SSD. It does not:
200 MB of files deleted after 60 s reached the drive in full at both
settings. On one MS-A2 memory reclaim flushed them within 5 s, and on the other
the periodic flusher wrote them after about 30 s. It is not deployed, since it
would only widen what a power loss takes. Output that need not survive belongs
in the RAM-backed `/tmp`.

## Temperature and write budgets

Physical Ubuntu workers sample the existing sensors roughly every 15 seconds.
Inspect `/run/homelab-longevity/status.json` for the latest readings, active
limits and per-drive counters. Level 1 allows one automatic heavy job and halves
inference slots (minimum one). Level 2 defers new cooperative jobs and inference,
including targeted calls. Active requests can finish. A sensor must fall five
degrees below its threshold to clear the level, which takes a drive many
minutes. The worker guard uses the same readings to slow the worker before a
level is reached. The inference guard can intervene earlier too.

With fresh samples, cooperative reservations use up to three quarters of
available CPUs and preserve at least a fifth of host memory and filesystem
capacity. These are admission estimates, not process limits. A missing report
or one older than 90 seconds leaves the original independent limits in place.
The hardware check warns if an installed sampler stops reporting.

Hourly SMART readings retain daily points for 30 days in a root-only worker
directory. Drive identifiers are hashed. The ten-year write budget estimates
remaining writes from lifetime bytes and reported wear once wear reaches 3%.
After seven days over-budget averages reduce automatic job concurrency to one.
A projection requires two wear percentage points of change. Counter resets
restart the baseline. Neither projection predicts a failure date.
Check backup restores and UPS shutdown signaling separately. Historical
unsafe shutdowns alone never trigger a shutdown.

## Manual firmware and physical work

The audited MS-A2s expose no supported writable firmware fan or platform-power
interface. In a maintenance window, press Delete at startup, then Setup, and
record the previous settings:

1. Advanced → Hardware Monitor → FAN Mode is firmware-only: Linux exposes no
   writable fan interface on the MS-A2. Choose **Performance** (or the most
   aggressive automatic curve offered), never a fixed duty, so the fans follow
   temperature. Read the labels at the console before changing one.
2. Advanced → AMD CBS → CPU Common Options: keep Global C-state Control and
   Core Performance Boost on **Auto**.
3. Power limit: if the board offers a power mode or cTDP (or AMD CBS → NBIO /
   SMU Common Options → PPT, TDC, EDC), set the package power to about 45 W,
   which is what the 2.6 GHz ceiling draws under sustained load. A firmware
   limit also covers work the OS ceiling does not, such as the integrated GPU.
4. Optional: AMD CBS → SMU Common Options → **TjMAX** 85°C as a hard backstop.
   Measure build time and temperature before and after, one setting at a time.
5. **UPS / power protection:** put workers and the manager behind a pure sine-wave
   UPS to eliminate unsafe NVMe shutdowns, power-cut brownouts and surge damage.
6. **MacBook charge limiting:** on continuously plugged-in portable Macs, pair
   `manager:battery-health` with a charge-limiting utility targeting ~80% SoC to
   reduce lithium-ion degradation.
7. **Physical cooling & maintenance:** keep rack intake/exhaust clear, prevent
   recirculation, clean dust filters quarterly, verify heatsinks on NVMe SSDs and
   airflow across DDR5 DIMMs (which warn at 70°C), and repaste hotter units if
   temperatures remain elevated under the 2.6 GHz ceiling.

The BIOS labels above are documented for BIOS 1.02 in the
[MS-A2 menu reference](https://thedxt.ca/2025/07/minisforum-ms-a2-bios-options/).
The audited machines run 1.03: confirm labels locally. Fan hysteresis is not
exposed through the observed OS ABI or that reference; do not invent register
settings.

## Apply and rollback

From a homelab development checkout, using a normal SSH inventory:

```sh
ansible-playbook -i INVENTORY ansible/ubuntu/quiet.yml --check
ansible-playbook -i INVENTORY ansible/ubuntu/quiet.yml
ansible-playbook -i INVENTORY ansible/ubuntu/quiet-rollback.yml
```

Rollback removes enabled quiet and GPU longevity units, restores AMD and Intel
`power-profiles-daemon` with its balanced profile when installed, restores
default GPU power limits via `homelab-longevity-gpu.py --rollback`, and on Apple
hardware removes `/etc/modprobe.d/60-homelab-macsmc-fan.conf`, restores the
`ondemand` governor, sets `boost` back to `0` on boost-capable domains, and
returns writable fans to automatic SMC control. No reboot is required. Also
revert the baseline quiet-policy import to retain rollback through future
convergence. Select the released revision through the fleet's normal package/pin
workflow for new provisioning. Enabled units declare boot persistence; a live
reboot test must wait for active development to finish.

See the [kernel AMD EPP reference](https://docs.kernel.org/admin-guide/pm/amd-pstate.html)
for the supported hardware preference mechanism.

## Live acceptance checks

All three workers passed rollback followed by reapply, a second apply with zero
changes, and check mode with zero changes. Installed units passed
`systemd-analyze verify`; every CPU domain subsequently matched the declared
policy. SSH, Tailscale and Docker remained active and each T3 HTTP endpoint
returned 200. Concurrent TypeScript checks and the core/machines test suite
completed on all three workers (718 pass, 3 skip, 0 fail per worker). This does
not establish before/after application-build performance.

No kernel thermal-critical, thermal-shutdown or throttling messages appeared in
the inspected validation window. This is not proof that firmware never throttled:
the audited interfaces did not expose an adequate throttle counter. No reboot
or long-duration thermal soak was performed during active development. Acoustic
acceptance and controlled idle measurements remain outstanding.

After the concurrent development checks, a further 30-second background sample
recorded 2.03% busy / 16.81 W package on MS-A2 A, 1.16% / 13.98 W package on
MS-A2 B, and 1.01% / 9.96 W AC input on the Studio. This confirms return to low
activity in that sample, without establishing quieter sound. The synthetic
measurement can be reproduced explicitly with
`sudo python3 ansible/ubuntu/tests/quiet_measure.py`; it runs approximately
90 seconds and is never run by unit-test discovery. Do not run it to establish
idle power while unrelated jobs are active.
