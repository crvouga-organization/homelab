# Note from 23 December: why tasks waited for the disk


Evidence: 30 days of sysstat and Beszel samples, and kernel counters read on 2026-12-23. Nothing was changed on either machine.

## machine-5: short memory, not a slow disk

**Measured or derived from samples (30 days)**

- 18 h with I/O pressure of 30% or more, at most about 100%. 58% of that time also had memory pressure.
- 12.3 agents were active then, 3.7 otherwise. The disk read 301 MB/s then, 35 MB/s otherwise.
- From about 6 agents at once, mean I/O pressure is above 20%.

**Measured on 2026-12-23**

- The agents' memory group peaked at 43 GiB, its soft limit (`memory.high`, 43.5 GiB). The kernel recorded 15.8 million times that it hit the limit since boot at about 11:00.
- About 544 GB of file data was read again after being dropped from memory (132.9 million page refaults), nearly all of it soon after boot.
- For ten minutes to 11:20 every task stood still for memory 77% of the time. Since 11:40 both pressures have been near zero, with fewer agents at work.

**Inferred:** agents and builds need more than the soft limit. The kernel drops their files and reads them back at once, so the disk looks busy. The new disk makes that cheaper and does not end it.

**Further figures**

- Estimated to fit the memory: about 6 agents with heavy jobs, or 10 light ones.
- The machine has 60 GB of RAM. The estimate for 12 or more agents is 96 to 128 GB.
- The soft limit is 43.5 of 60 GiB.
- The worst stall of the day came 10 to 20 minutes after a boot.
- Two fixes (#981, #982) merged before this look, so older samples include problems they may have ended. Table: “Times tasks waited for the disk”, `homelab workload --ingest --window 7d`.

## machine-6: large reads, memory to spare

**Measured or derived:** 4.8 h at 30% or more, at most 76%. Only 17% of it had memory pressure. 7.9 agents were active then. The disk read 91 MB/s. The T3 Code service read the most, and its database is 9.6 GB (12.6 GB on machine-5).

One older drive has read 292 TB, is 19% worn and saw 38 unsafe shutdowns. That is no fault today.
