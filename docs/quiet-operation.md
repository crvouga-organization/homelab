# Quiet worker operation

The Ubuntu baseline imports `tasks/quiet.yml`. `ansible/ubuntu/quiet.yml`
applies only this policy to existing workers. Unknown hardware keeps its policy.
The adapter validates all required CPU interfaces before any writes.

| Tested hardware                       | Policy                                                                             | Owner                       |
| ------------------------------------- | ---------------------------------------------------------------------------------- | --------------------------- |
| MS-A2, Ryzen 9 9955HX, amd-pstate-epp | powersave governor, balance_power EPP, hardware minimum, boost on, 3.0 GHz ceiling | homelab-quiet-amd.service   |
| Mac14,13, M2 Max, apple-cpufreq       | schedutil governor; boost and fans left to the kernel and SMC firmware             | homelab-quiet-apple.service |

These are boot-time oneshot services without polling. Hardware and the kernel
respond to work and return to idle automatically. Repeat provisioning repairs
runtime drift. AMD power-profiles-daemon is stopped, disabled and masked to
ensure a single owner; this also removes its desktop power-profile selector.
Existing TuneD, TLP, auto-cpufreq or system76-power ownership is refused. Apple
power-profiles-daemon has a placeholder driver on the tested hardware and does
not manage its frequency domains; `homelab-quiet-apple.service` orders
`After=systemd-modules-load.service` rather than `power-profiles-daemon.service`
(which itself orders `After=multi-user.target` and otherwise created a systemd
ordering cycle that dropped the service at boot).

The policy is chosen for a long hardware life, not peak speed: a worker that
runs agents around the clock should hold steady temperatures well below the
CPU's thermal limit. On the MS-A2 the `scaling_max_freq` ceiling (3.0 GHz,
`AMD_MAX_KHZ` in `quiet-cpu.py`) is what does it; boost stays on below the
ceiling. Without it a short build burst reaches 94–95°C Tctl and sustained
all-core work settles at the chip's own limit around 88°C. Idle states, PCIe
policy, networking and GPU control are unchanged. On the Studio,
`quiet-cpu.py` sets only `schedutil`: boost and fan speeds stay with the kernel
and the SMC, and `tasks/quiet.yml` removes any
`/etc/modprobe.d/60-homelab-macsmc-fan.conf` an earlier release left. Holding
fans at their maximum around the clock wore the bearings for no gain: the
Studio idles near 28°C at 1000 RPM. The MS-A2s have no OS fan interface; their
fan mode stays in firmware. No packages, firmware tools, PPT overrides or
undervolts are introduced: a power limit is a BIOS setting (below).

## Worker-wide performance, cooling and longevity policy

`ansible/ubuntu/policy.json` (`performance` and `resourceSafety.zram`),
`ansible/ubuntu/tasks/power.yml`, `ansible/ubuntu/tasks/resources.yml` and
`src/worker-performance.ts` (`worker:performance`) apply and measure the same
baseline across every non-container Ubuntu worker:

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
  `compression-algorithm = zstd` for higher compression efficiency on `zram0`.
- **Open-file limits:** declares `DefaultLimitNOFILE=1048576` in both
  `/etc/systemd/system.conf.d/61-personal-fleet-nofile.conf` and
  `/etc/systemd/user.conf.d/61-personal-fleet-nofile.conf` so user-scoped
  T3 agents and language servers inherit the limit.
- **Daily SSD TRIM (`/etc/systemd/system/fstrim.timer.d/60-personal-fleet.conf`):**
  runs `fstrim.timer` daily with randomized delay for SSD wear-leveling and
  sustained write performance.
- **Drive wear (`worker:drive-health`):** reads each NVMe drive's own counters
  with the pinned `smartmontools` and holds them to `driveHealth` in the
  policy. It warns when the drive's average wear so far would use up its rated
  endurance within `warnDaysLeft` powered-on days, and fails on a critical
  warning, media errors, no spare or a worn-out drive. It is a check only: the
  writers are the agents' own builds.

`homelab check --workers` measures live kernel sysctls, TCP BBR, system and
user open-file drop-ins, `fstrim.timer`, and tested AMD/Apple CPU policy and
cooling state under the required `worker:performance` check (repaired by
`power`, which applies both `tasks/power.yml` and `tasks/quiet.yml`).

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
otherwise light worker. It did not hold on a busy one: see below. The heavy-tool thermal gate (`heavyTools.hotC` /
`coolC`) now holds new heavy tools at 84°C and releases them at 78°C.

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
| **3.0 GHz** | **80.0–82.5°C**  | **54–57 W**     | **78.4°C**       | **40 W**        |
| 2.6 GHz     | 78.0°C           | 44 W            | 76.2°C           | 35 W            |

A busy worker therefore ran at the chip's thermal limit under the 3.6 GHz
ceiling. 3.0 GHz takes 7–9°C and 15–22 W off MS-A2 B. MS-A2 A was cooler and
its differences are within the noise of its background load. The cost on
MS-A2 B was 15–25% less `stress-ng` work per CPU-second; the ratio of the
ceilings is 17%, and the rest moves with the background load. 2.6 GHz gives up another
13% for about 2–4°C.

MS-A2 A reached the same temperature at about 40 W that MS-A2 B reached at
54 W: its cooler moves less heat. Clean it, check its airflow and fan mode, and
repaste it if that changes nothing.

### Rejected: holding writes back longer (December 2026)

Raising `vm.dirty_expire_centisecs` from 3000 to 12000 was meant to keep
build output that is deleted within two minutes off the SSD. It does not:
200 MB of files deleted after 60 s reached the drive in full at both
settings. On one MS-A2 memory reclaim flushed them within 5 s, and on the other
the periodic flusher wrote them after about 30 s. It is not deployed, since it
would only widen what a power loss takes. Output that need not survive belongs
in the RAM-backed `/tmp`.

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
   SMU Common Options → PPT, TDC, EDC), set the package power to about 55 W,
   which is what the 3.0 GHz ceiling draws under sustained load. A firmware
   limit also covers work the OS ceiling does not, such as the integrated GPU.
4. Optional: AMD CBS → SMU Common Options → **TjMAX** 85°C as a hard backstop.
   Measure build time and temperature before and after, one setting at a time.

These labels are documented for BIOS 1.02 in the
[MS-A2 menu reference](https://thedxt.ca/2025/07/minisforum-ms-a2-bios-options/).
The audited machines run 1.03: confirm labels locally. Fan hysteresis is not
exposed through the observed OS ABI or that reference; do not invent register
settings. Keep rack intake/exhaust clear, prevent recirculation,
inspect dust and check fan/heatsink cooling on hotter machines.

## Apply and rollback

From a homelab development checkout, using a normal SSH inventory:

```sh
ansible-playbook -i INVENTORY ansible/ubuntu/quiet.yml --check
ansible-playbook -i INVENTORY ansible/ubuntu/quiet.yml
ansible-playbook -i INVENTORY ansible/ubuntu/quiet-rollback.yml
```

Rollback removes enabled quiet units, restores AMD power-profiles-daemon with
its balanced profile, and on Apple hardware removes
`/etc/modprobe.d/60-homelab-macsmc-fan.conf`, restores the `ondemand` governor,
sets `boost` back to `0` on boost-capable domains, and returns writable fans to
automatic SMC control. No reboot is required. Also revert the baseline
quiet-policy import to retain rollback through future convergence. Select the
released revision through the fleet's normal package/pin workflow for new
provisioning. Enabled units declare boot persistence; a live reboot test must
wait for active development to finish.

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
