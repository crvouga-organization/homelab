<!-- Written by `homelab workload --publish`; edits are overwritten. -->

# One local GPU with the cloud behind it

Window: 30d, until 2026-12-24T16:12:15.622Z.

**Measured** was recorded by a source and only counted here. **Derived** was computed from records by a stated rule. **Published** was measured by someone else on their machine. **Estimated** rests on a price, an assumption, a published speed or a simulation. **Unavailable** is in no source and is never shown as zero.

## Summary

- **One RTX 5090** at 50% of the published speed: 37% of all requests in the window are local, 14% on the busiest day, with every session allowed to go local. Accounts unneeded because of the GPU, with their price, and hardware price ÷ (subscriptions now less operating cost): each provider on its own: 1 ($200 a month), 40 months; as one pool: 1 ($200 a month), 40 months. Hardware price ÷ 36, plus electricity: $219 a month.
- **One RTX PRO 6000 Blackwell Workstation** at 50% of the published speed: 54% of all requests in the window are local, 22% on the busiest day, with every session allowed to go local. Accounts unneeded because of the GPU, with their price, and hardware price ÷ (subscriptions now less operating cost): each provider on its own: 1 ($200 a month), 102 months; as one pool: 2 ($400 a month), 46 months. Hardware price ÷ 36, plus electricity: $505 a month.
- **claude**: in the 7 days with the highest list price, 1 more account was needed than there are.
- **codex**: in the 7 days with the highest list price, 1 more account was needed than there are.
- No speed was measured here.
- No model was evaluated on the recorded tasks.

## Tables

### Local shares with one GPU and with two

Basis: estimated. Window: 30d. Sources: recorded requests, published speeds, assumptions.

| Hardware | Share of the known speed | GPUs | Load | Local requests | Local input tokens | Local uncached input tokens | Local output tokens | Local sessions, whole | Local tasks, whole | Local part of the list price |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| RTX 5090 | 100% | 1 | busiest day, 2026-12-22 | 28.8% | 19.7% | 27.1% | 20.5% | 47.1% | 27.7% | 17% |
| RTX 5090 | 100% | 1 | last 7 days | 57.8% | 46% | 44.3% | 42.4% | 59.7% | 28.8% | 44.1% |
| RTX 5090 | 100% | 1 | 30d | 58.9% | 47.7% | 41% | 45% | 65.1% | 33.5% | 47.1% |
| RTX 5090 | 100% | 2 | busiest day, 2026-12-22 | 44.4% | 35.5% | 41.9% | 35.1% | 57.4% | 32.3% | 32% |
| RTX 5090 | 100% | 2 | last 7 days | 71.6% | 61.4% | 56.4% | 56.9% | 68.9% | 32.5% | 59.5% |
| RTX 5090 | 100% | 2 | 30d | 71.2% | 61.6% | 50% | 57.7% | 73.1% | 39.3% | 60.9% |
| RTX 5090 | 75% | 1 | busiest day, 2026-12-22 | 24.5% | 16.8% | 31.1% | 21.9% | 42.2% | 19.3% | 16% |
| RTX 5090 | 75% | 1 | last 7 days | 50.9% | 40.6% | 47.1% | 42.6% | 59% | 23.1% | 37.8% |
| RTX 5090 | 75% | 1 | 30d | 54.9% | 45.3% | 43.9% | 46.2% | 63.8% | 30.2% | 43.5% |
| RTX 5090 | 75% | 2 | busiest day, 2026-12-22 | 42.1% | 32.6% | 52.6% | 42.8% | 57.2% | 26% | 33.1% |
| RTX 5090 | 75% | 2 | last 7 days | 70.6% | 61.2% | 62.7% | 61.3% | 69.5% | 30.8% | 59.2% |
| RTX 5090 | 75% | 2 | 30d | 72.5% | 64.1% | 55.8% | 62.3% | 73% | 38.1% | 63% |
| RTX 5090 | 50% | 1 | busiest day, 2026-12-22 | 14% | 8.22% | 10.7% | 7.27% | 22.5% | 22.7% | 6.89% |
| RTX 5090 | 50% | 1 | last 7 days | 32.6% | 21.8% | 23.6% | 20.1% | 37.8% | 18.6% | 21.6% |
| RTX 5090 | 50% | 1 | 30d | 36.9% | 26.1% | 23.5% | 23.5% | 47.7% | 23.2% | 27.9% |
| RTX 5090 | 50% | 2 | busiest day, 2026-12-22 | 20.8% | 13.9% | 16.3% | 12.3% | 27% | 28.3% | 11.7% |
| RTX 5090 | 50% | 2 | last 7 days | 46.2% | 33.7% | 33.5% | 29.9% | 49.8% | 26.9% | 33.3% |
| RTX 5090 | 50% | 2 | 30d | 50% | 38.2% | 32.3% | 33.9% | 58% | 32.1% | 39.4% |
| RTX 5090 | 25% | 1 | busiest day, 2026-12-22 | 4.6% | 2.65% | 1.63% | 1.34% | 1.31% | 1.33% | 3.02% |
| RTX 5090 | 25% | 1 | last 7 days | 11.2% | 5.81% | 6.35% | 5.42% | 12.4% | 2.61% | 6.69% |
| RTX 5090 | 25% | 1 | 30d | 14.3% | 8.45% | 6.87% | 6.97% | 13.4% | 7.91% | 10.3% |
| RTX 5090 | 25% | 2 | busiest day, 2026-12-22 | 5.01% | 2.74% | 2.02% | 1.6% | 1.78% | 2% | 3.14% |
| RTX 5090 | 25% | 2 | last 7 days | 16.9% | 10.1% | 9.11% | 8.42% | 14% | 3.72% | 11.6% |
| RTX 5090 | 25% | 2 | 30d | 20.6% | 13.3% | 9.58% | 10.3% | 16.1% | 10.4% | 16.4% |
| RTX PRO 6000 Blackwell Workstation | 100% | 1 | busiest day, 2026-12-22 | 35.1% | 25.7% | 41.4% | 30.4% | 49.2% | 24.3% | 23.1% |
| RTX PRO 6000 Blackwell Workstation | 100% | 1 | last 7 days | 68.2% | 57.2% | 56.4% | 54.2% | 66.5% | 30.6% | 55.9% |
| RTX PRO 6000 Blackwell Workstation | 100% | 1 | 30d | 68.9% | 59.2% | 50.9% | 56% | 71.1% | 37.8% | 58.6% |
| RTX PRO 6000 Blackwell Workstation | 100% | 2 | busiest day, 2026-12-22 | 58.4% | 49.7% | 61.1% | 53.2% | 62.3% | 33.7% | 47.3% |
| RTX PRO 6000 Blackwell Workstation | 100% | 2 | last 7 days | 80.6% | 73.3% | 68.3% | 69.7% | 72.7% | 34.8% | 71.2% |
| RTX PRO 6000 Blackwell Workstation | 100% | 2 | 30d | 79.4% | 72.4% | 59% | 67.9% | 76.2% | 42.4% | 71.4% |
| RTX PRO 6000 Blackwell Workstation | 75% | 1 | busiest day, 2026-12-22 | 36.5% | 26.9% | 34.1% | 27% | 55.5% | 29.3% | 23.7% |
| RTX PRO 6000 Blackwell Workstation | 75% | 1 | last 7 days | 65.9% | 54.9% | 51.4% | 50.2% | 63.5% | 30.1% | 53.6% |
| RTX PRO 6000 Blackwell Workstation | 75% | 1 | 30d | 66.9% | 56.8% | 46.8% | 52.4% | 69.5% | 37.6% | 56.5% |
| RTX PRO 6000 Blackwell Workstation | 75% | 2 | busiest day, 2026-12-22 | 57.4% | 49.4% | 51% | 46.5% | 62.9% | 36% | 45.1% |
| RTX PRO 6000 Blackwell Workstation | 75% | 2 | last 7 days | 77.7% | 70.5% | 62.4% | 64.6% | 70.7% | 34.9% | 67.8% |
| RTX PRO 6000 Blackwell Workstation | 75% | 2 | 30d | 76.5% | 68.8% | 54.7% | 63.7% | 74.9% | 41.8% | 67.9% |
| RTX PRO 6000 Blackwell Workstation | 50% | 1 | busiest day, 2026-12-22 | 22.3% | 15.1% | 18.4% | 13.5% | 34.1% | 29.3% | 12.9% |
| RTX PRO 6000 Blackwell Workstation | 50% | 1 | last 7 days | 51.3% | 39.5% | 37% | 34.2% | 53.8% | 27.7% | 38.6% |
| RTX PRO 6000 Blackwell Workstation | 50% | 1 | 30d | 54.4% | 43.8% | 35.4% | 38.4% | 61.2% | 32.6% | 44.7% |
| RTX PRO 6000 Blackwell Workstation | 50% | 2 | busiest day, 2026-12-22 | 30.9% | 23.4% | 27.1% | 21.6% | 40.4% | 33% | 20.9% |
| RTX PRO 6000 Blackwell Workstation | 50% | 2 | last 7 days | 61.9% | 51.8% | 47% | 45.7% | 60.5% | 32.4% | 49.8% |
| RTX PRO 6000 Blackwell Workstation | 50% | 2 | 30d | 64.3% | 54.6% | 43.6% | 48.7% | 68.5% | 38.1% | 54.4% |
| RTX PRO 6000 Blackwell Workstation | 25% | 1 | busiest day, 2026-12-22 | 10.8% | 5.89% | 13.4% | 7.84% | 28.9% | 8.33% | 5.08% |
| RTX PRO 6000 Blackwell Workstation | 25% | 1 | last 7 days | 24.1% | 16.3% | 23.3% | 18.2% | 35.8% | 9.47% | 14.8% |
| RTX PRO 6000 Blackwell Workstation | 25% | 1 | 30d | 27.6% | 19.9% | 23% | 21.4% | 43% | 14.2% | 19.5% |
| RTX PRO 6000 Blackwell Workstation | 25% | 2 | busiest day, 2026-12-22 | 20% | 12.7% | 23.6% | 15.2% | 42.8% | 19% | 10.7% |
| RTX PRO 6000 Blackwell Workstation | 25% | 2 | last 7 days | 41.9% | 31% | 37.6% | 32.2% | 50.8% | 18.9% | 28.8% |
| RTX PRO 6000 Blackwell Workstation | 25% | 2 | 30d | 45% | 35.2% | 35.4% | 35.9% | 57.3% | 25.6% | 34.1% |

A simulation. It is about capacity alone: every session may go local, whatever the model can do. Shares are of all that was recorded, with what the replay cannot hold counted as cloud. A session or task is local when no request of it went to the cloud. 

### GPU performance and reasons for overflow

Basis: estimated. Window: 30d. Sources: recorded requests, published speeds, assumptions.

| Hardware | Share of the known speed | GPUs | Load | Requests at once | Longest wait for a place (s) | Longest reading of a prompt (s) | Share of time busy | Share of prompts cached | p95 wait for a place (s) | p95 first token (s) | Local request time against the cloud | Agents’ time against recorded | Share overflowed: not eligible | Share overflowed: context too long | Share overflowed: prompt too slow to read | Share overflowed: no place in time | Share overflowed: cache spoken for |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| RTX 5090 | 100% | 1 | busiest day, 2026-12-22 | 4 | 30 | 10 | 82.8% | 95.6% | 10 | 12.7 | 121% | 1.01 | 0% | 0% | 67.5% | 0.335% | 2.9% |
| RTX 5090 | 100% | 1 | last 7 days | 4 | 30 | 10 | 66.7% | 97.4% | 13.2 | 14.4 | 97.4% | 0.997 | 0% | 0% | 33.2% | 2.24% | 2.81% |
| RTX 5090 | 100% | 1 | 30d | 4 | 30 | 10 | 34.5% | 97.8% | 11.7 | 12.8 | 84.2% | 0.978 | 0% | 0% | 29.8% | 2.07% | 3.72% |
| RTX 5090 | 100% | 2 | busiest day, 2026-12-22 | 4 | 30 | 10 | 76.4% | 96.3% | 5.46 | 9.15 | 108% | 1.01 | 0% | 0% | 53.5% | 0.568% | 0.703% |
| RTX 5090 | 100% | 2 | last 7 days | 4 | 30 | 10 | 50% | 97.6% | 4.35 | 6.57 | 66.7% | 0.942 | 0% | 0% | 22.9% | 0.308% | 0.286% |
| RTX 5090 | 100% | 2 | 30d | 4 | 30 | 10 | 24.4% | 98% | 4.2 | 6.13 | 61.3% | 0.932 | 0% | 0% | 21% | 0.686% | 0.347% |
| RTX 5090 | 75% | 1 | busiest day, 2026-12-22 | 8 | 0 | 30 | 95.8% | 93.9% | 0 | 20.9 | 279% | 1.1 | 0% | 0% | 31.4% | 43.1% | 0.577% |
| RTX 5090 | 75% | 1 | last 7 days | 8 | 0 | 30 | 79.5% | 96.8% | 0 | 11.2 | 142% | 1.05 | 0% | 0% | 16.4% | 28.8% | 0.436% |
| RTX 5090 | 75% | 1 | 30d | 8 | 0 | 30 | 43% | 97.5% | 0 | 8.37 | 117% | 1.02 | 0% | 0% | 15.7% | 23.8% | 0.342% |
| RTX 5090 | 75% | 2 | busiest day, 2026-12-22 | 8 | 0 | 30 | 87.5% | 94.8% | 0 | 18.8 | 259% | 1.17 | 0% | 0% | 21.9% | 34.4% | 0.896% |
| RTX 5090 | 75% | 2 | last 7 days | 8 | 0 | 30 | 63.3% | 97.2% | 0 | 8.99 | 123% | 1.04 | 0% | 0% | 11.2% | 13.1% | 0.245% |
| RTX 5090 | 75% | 2 | 30d | 8 | 0 | 30 | 32.2% | 97.8% | 0 | 6.42 | 100% | 1 | 0% | 0% | 9.82% | 10.7% | 0.168% |
| RTX 5090 | 50% | 1 | busiest day, 2026-12-22 | 8 | 0 | 10 | 66.8% | 95.9% | 0 | 7.67 | 132% | 1.01 | 0% | 0% | 85.7% | 0% | 0% |
| RTX 5090 | 50% | 1 | last 7 days | 8 | 0 | 10 | 65.9% | 97.2% | 0 | 6.19 | 107% | 1.01 | 0% | 0% | 61.7% | 3.45% | 0% |
| RTX 5090 | 50% | 1 | 30d | 8 | 0 | 10 | 36.2% | 97.7% | 0 | 5.53 | 98.1% | 0.998 | 0% | 0% | 56% | 3.6% | 0% |
| RTX 5090 | 50% | 2 | busiest day, 2026-12-22 | 8 | 0 | 10 | 60.2% | 96.3% | 0 | 7.48 | 128% | 1.01 | 0% | 0% | 78.9% | 0% | 0% |
| RTX 5090 | 50% | 2 | last 7 days | 8 | 0 | 10 | 53.3% | 97.4% | 0 | 5.37 | 97.1% | 0.997 | 0% | 0% | 49.8% | 0.884% | 0% |
| RTX 5090 | 50% | 2 | 30d | 8 | 0 | 10 | 28.4% | 97.9% | 0 | 4.83 | 91.4% | 0.99 | 0% | 0% | 44% | 1.26% | 0% |
| RTX 5090 | 25% | 1 | busiest day, 2026-12-22 | 2 | 30 | 10 | 27.3% | 98.1% | 5.07 | 8.14 | 99% | 1 | 0% | 0% | 95.3% | 0.0147% | 0% |
| RTX 5090 | 25% | 1 | last 7 days | 2 | 30 | 10 | 38.9% | 97.2% | 13.7 | 15.6 | 140% | 1.01 | 0% | 0% | 86.5% | 1.51% | 0% |
| RTX 5090 | 25% | 1 | 30d | 2 | 30 | 10 | 24.1% | 98% | 12.3 | 14.1 | 125% | 1.01 | 0% | 0% | 82.2% | 2.22% | 0% |
| RTX 5090 | 25% | 2 | busiest day, 2026-12-22 | 2 | 30 | 10 | 16.6% | 97.7% | 0 | 5.9 | 99.3% | 1 | 0% | 0% | 94.9% | 0.0471% | 0% |
| RTX 5090 | 25% | 2 | last 7 days | 2 | 30 | 10 | 31.4% | 97.7% | 6.54 | 8.93 | 119% | 1.01 | 0% | 0% | 81.2% | 0.697% | 0% |
| RTX 5090 | 25% | 2 | 30d | 2 | 30 | 10 | 18.4% | 98.2% | 6.15 | 8.44 | 108% | 1 | 0% | 0% | 76.6% | 0.809% | 0% |
| RTX PRO 6000 Blackwell Workstation | 100% | 1 | busiest day, 2026-12-22 | 4 | 30 | 10 | 90% | 94.9% | 25.9 | 28.1 | 201% | 1.09 | 0% | 0% | 37% | 27.3% | 0% |
| RTX PRO 6000 Blackwell Workstation | 100% | 1 | last 7 days | 4 | 30 | 10 | 68.7% | 97.4% | 20.1 | 21.2 | 126% | 1.05 | 0% | 0% | 15.9% | 11.3% | 0% |
| RTX PRO 6000 Blackwell Workstation | 100% | 1 | 30d | 4 | 30 | 10 | 35.3% | 97.9% | 18 | 19 | 104% | 1.01 | 0% | 0% | 15.2% | 9.3% | 0% |
| RTX PRO 6000 Blackwell Workstation | 100% | 2 | busiest day, 2026-12-22 | 4 | 30 | 10 | 80.9% | 96.2% | 22 | 23.9 | 158% | 1.09 | 0% | 0% | 24% | 16.6% | 0% |
| RTX PRO 6000 Blackwell Workstation | 100% | 2 | last 7 days | 4 | 30 | 10 | 49.7% | 97.6% | 11.5 | 12.9 | 77.6% | 0.955 | 0% | 0% | 9.23% | 4.67% | 0% |
| RTX PRO 6000 Blackwell Workstation | 100% | 2 | 30d | 4 | 30 | 10 | 23.9% | 98% | 8.77 | 9.83 | 65.6% | 0.932 | 0% | 0% | 9.57% | 3.47% | 0% |
| RTX PRO 6000 Blackwell Workstation | 75% | 1 | busiest day, 2026-12-22 | 8 | 30 | 10 | 87.1% | 96% | 16 | 18.2 | 218% | 1.09 | 0% | 0% | 59.2% | 3.58% | 0% |
| RTX PRO 6000 Blackwell Workstation | 75% | 1 | last 7 days | 8 | 30 | 10 | 75% | 97.6% | 16.5 | 17.7 | 149% | 1.08 | 0% | 0% | 27.6% | 2% | 0% |
| RTX PRO 6000 Blackwell Workstation | 75% | 1 | 30d | 8 | 30 | 10 | 39.2% | 98% | 15.4 | 16.4 | 128% | 1.05 | 0% | 0% | 24.4% | 2.31% | 0% |
| RTX PRO 6000 Blackwell Workstation | 75% | 2 | busiest day, 2026-12-22 | 8 | 30 | 10 | 83.1% | 96.8% | 6.66 | 9.35 | 181% | 1.11 | 0% | 0% | 41.2% | 0.359% | 0% |
| RTX PRO 6000 Blackwell Workstation | 75% | 2 | last 7 days | 8 | 30 | 10 | 56.8% | 97.7% | 2.02 | 5.49 | 96.4% | 0.993 | 0% | 0% | 16.9% | 0.0947% | 0% |
| RTX PRO 6000 Blackwell Workstation | 75% | 2 | 30d | 8 | 30 | 10 | 27.8% | 98.1% | 1.81 | 4.78 | 83.9% | 0.969 | 0% | 0% | 15.7% | 0.515% | 0% |
| RTX PRO 6000 Blackwell Workstation | 50% | 1 | busiest day, 2026-12-22 | 32 | 0 | 10 | 86.7% | 96.2% | 0 | 7.15 | 181% | 1.03 | 0% | 0% | 77.3% | 0% | 0% |
| RTX PRO 6000 Blackwell Workstation | 50% | 1 | last 7 days | 32 | 0 | 10 | 77.7% | 97.6% | 0 | 5.58 | 152% | 1.06 | 0% | 0% | 45.2% | 0% | 0% |
| RTX PRO 6000 Blackwell Workstation | 50% | 1 | 30d | 32 | 0 | 10 | 42.1% | 98% | 0 | 4.82 | 147% | 1.06 | 0% | 0% | 40.4% | 0% | 0% |
| RTX PRO 6000 Blackwell Workstation | 50% | 2 | busiest day, 2026-12-22 | 32 | 0 | 10 | 80.4% | 96.4% | 0 | 6.73 | 152% | 1.03 | 0% | 0% | 68.6% | 0% | 0% |
| RTX PRO 6000 Blackwell Workstation | 50% | 2 | last 7 days | 32 | 0 | 10 | 62.6% | 97.7% | 0 | 4.49 | 114% | 1.02 | 0% | 0% | 33.9% | 0% | 0% |
| RTX PRO 6000 Blackwell Workstation | 50% | 2 | 30d | 32 | 0 | 10 | 32.2% | 98.1% | 0 | 3.91 | 107% | 1.01 | 0% | 0% | 29.6% | 0% | 0% |
| RTX PRO 6000 Blackwell Workstation | 25% | 1 | busiest day, 2026-12-22 | 4 | 0 | 30 | 94.7% | 92.7% | 0 | 23.3 | 404% | 1.07 | 0% | 0% | 55.1% | 34% | 0% |
| RTX PRO 6000 Blackwell Workstation | 25% | 1 | last 7 days | 4 | 0 | 30 | 90.9% | 96.2% | 0 | 13.5 | 257% | 1.09 | 0% | 0% | 30.4% | 43.8% | 0% |
| RTX PRO 6000 Blackwell Workstation | 25% | 1 | 30d | 4 | 0 | 30 | 53% | 97.1% | 0 | 11 | 222% | 1.08 | 0% | 0% | 28% | 41.8% | 0% |
| RTX PRO 6000 Blackwell Workstation | 25% | 2 | busiest day, 2026-12-22 | 4 | 0 | 30 | 92.4% | 94.1% | 0 | 22 | 399% | 1.12 | 0% | 0% | 45.9% | 33.8% | 0% |
| RTX PRO 6000 Blackwell Workstation | 25% | 2 | last 7 days | 4 | 0 | 30 | 82.2% | 96.8% | 0 | 12 | 242% | 1.14 | 0% | 0% | 22.1% | 33.1% | 0% |
| RTX PRO 6000 Blackwell Workstation | 25% | 2 | 30d | 4 | 0 | 30 | 46.2% | 97.5% | 0 | 9.71 | 211% | 1.12 | 0% | 0% | 22.1% | 28.6% | 0% |

The gate is the one that took most of the list price off the cloud over the last 7 days and the busiest day while all agents together took at most 1.1 times their recorded time; the window and the second GPU use the same one. Overflow is by the reason the session left, and is a share of the replayed requests. “Local request time against the cloud” is the mean pace of a local request, its waiting included.

### How many requests to let in at once, on the busiest day

Basis: estimated. Window: 30d. Sources: recorded requests, published speeds, assumptions.

| Hardware | Share of the known speed | Requests at once | Longest wait for a place (s) | Longest reading of a prompt (s) | Local requests | Local part of the list price | Share of time busy | Share of prompts cached | p95 wait for a place (s) | p95 first token (s) | Local request time against the cloud | Agents’ time against recorded | Within 1.1× the time |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| RTX 5090 | 100% | 2 | 30 | 10 | 24.8% | 13.7% | 83.5% | 94.8% | 21.8 | 24 | 148% | 1.03 | yes |
| RTX 5090 | 100% | 4 | 30 | 30 | 26.4% | 17.1% | 94.2% | 92.7% | 27.2 | 33.9 | 243% | 1.1 | no |
| RTX 5090 | 100% | 8 | 30 | 30 | 31.2% | 24.5% | 92.9% | 95.1% | 15.6 | 25.1 | 235% | 1.1 | no |
| RTX 5090 | 50% | 2 | 30 | 10 | 13.1% | 6.27% | 65.2% | 95.5% | 9.44 | 12.1 | 130% | 1.01 | yes |
| RTX 5090 | 50% | 4 | 30 | 30 | 18% | 8.43% | 96.7% | 92.4% | 25.6 | 36.1 | 343% | 1.1 | yes |
| RTX 5090 | 50% | 8 | 30 | 30 | 23% | 12.2% | 96.2% | 94% | 20.6 | 32 | 422% | 1.15 | no |
| RTX PRO 6000 Blackwell Workstation | 100% | 2 | 30 | 10 | 27.5% | 15.9% | 89.3% | 93.9% | 27.1 | 28.9 | 181% | 1.06 | yes |
| RTX PRO 6000 Blackwell Workstation | 100% | 4 | 30 | 10 | 35.1% | 23.1% | 90% | 94.9% | 25.9 | 28.1 | 201% | 1.09 | yes |
| RTX PRO 6000 Blackwell Workstation | 100% | 8 | 30 | 10 | 43.8% | 31.8% | 89.9% | 95.7% | 23.7 | 26.1 | 230% | 1.14 | no |
| RTX PRO 6000 Blackwell Workstation | 100% | 16 | 30 | 30 | 50.5% | 41.4% | 92.8% | 95.2% | 26.5 | 30.7 | 364% | 1.36 | no |
| RTX PRO 6000 Blackwell Workstation | 100% | 32 | 30 | 30 | 62.1% | 54.7% | 93.6% | 95.7% | 21.4 | 27.4 | 476% | 1.62 | no |
| RTX PRO 6000 Blackwell Workstation | 100% | 64 | 0 | 30 | 72% | 64.1% | 93.3% | 95.8% | 0 | 19.9 | 597% | 1.92 | no |
| RTX PRO 6000 Blackwell Workstation | 50% | 2 | 30 | 10 | 16.6% | 7.77% | 83.7% | 94.7% | 19 | 21.3 | 179% | 1.03 | yes |
| RTX PRO 6000 Blackwell Workstation | 50% | 4 | 30 | 10 | 19.7% | 10.6% | 85.2% | 95.6% | 9.67 | 12.7 | 172% | 1.03 | yes |
| RTX PRO 6000 Blackwell Workstation | 50% | 8 | 0 | 30 | 21.1% | 14% | 97.6% | 93.8% | 0 | 18.3 | 344% | 1.12 | no |
| RTX PRO 6000 Blackwell Workstation | 50% | 16 | 0 | 30 | 30% | 22.6% | 98.2% | 94.8% | 0 | 20.1 | 543% | 1.33 | no |
| RTX PRO 6000 Blackwell Workstation | 50% | 32 | 0 | 30 | 42.8% | 35.6% | 96.7% | 95.6% | 0 | 21.6 | 799% | 1.77 | no |
| RTX PRO 6000 Blackwell Workstation | 50% | 64 | 0 | 30 | 54% | 43.7% | 98.7% | 96.1% | 0 | 23 | 1070% | 2.27 | no |

For each number of requests at once, the waits that took most off the cloud. Letting in more moves more work and makes each local agent slower. Every combination is in hybrid_thresholds_all.csv.

### Cloud demand that remains, and the accounts it needs

Basis: estimated. Window: 30d. Sources: recorded requests, published speeds, assumptions.

| Provider | Hardware | Share of the known speed | GPUs | Dearest 7 days left (USD at list price) | Share of it left | Accounts now | Of them needed | Accounts short | Accounts the GPU makes unneeded |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| claude | no GPU | – | 0 | 10.9k | 100% | 2 | 2 | 1 | 0 |
| claude | RTX 5090 | 100% | 1 | 7627 | 69.8% | 2 | 2 | 0 | 0 |
| claude | RTX 5090 | 100% | 2 | 5584 | 51.1% | 2 | 2 | 0 | 0 |
| claude | RTX 5090 | 50% | 1 | 9938 | 90.9% | 2 | 2 | 1 | 0 |
| claude | RTX 5090 | 50% | 2 | 8949 | 81.9% | 2 | 2 | 0 | 0 |
| claude | RTX PRO 6000 Blackwell Workstation | 100% | 1 | 6034 | 55.2% | 2 | 2 | 0 | 0 |
| claude | RTX PRO 6000 Blackwell Workstation | 100% | 2 | 3767 | 34.5% | 2 | 1 | 0 | 1 |
| claude | RTX PRO 6000 Blackwell Workstation | 50% | 1 | 8636 | 79% | 2 | 2 | 0 | 0 |
| claude | RTX PRO 6000 Blackwell Workstation | 50% | 2 | 7046 | 64.5% | 2 | 2 | 0 | 0 |
| codex | no GPU | – | 0 | 15k | 100% | 3 | 3 | 1 | 0 |
| codex | RTX 5090 | 100% | 1 | 5377 | 35.9% | 3 | 2 | 0 | 1 |
| codex | RTX 5090 | 100% | 2 | 3323 | 22.2% | 3 | 1 | 0 | 2 |
| codex | RTX 5090 | 50% | 1 | 8673 | 57.9% | 3 | 2 | 0 | 1 |
| codex | RTX 5090 | 50% | 2 | 6254 | 41.8% | 3 | 2 | 0 | 1 |
| codex | RTX PRO 6000 Blackwell Workstation | 100% | 1 | 3644 | 24.3% | 3 | 1 | 0 | 2 |
| codex | RTX PRO 6000 Blackwell Workstation | 100% | 2 | 1909 | 12.7% | 3 | 1 | 0 | 2 |
| codex | RTX PRO 6000 Blackwell Workstation | 50% | 1 | 5243 | 35% | 3 | 2 | 0 | 1 |
| codex | RTX PRO 6000 Blackwell Workstation | 50% | 2 | 4080 | 27.2% | 3 | 1 | 0 | 2 |
| antigravity | no GPU | – | 0 | 3243 | 100% | 1 | 1 | 0 | 0 |
| antigravity | RTX 5090 | 100% | 1 | 2169 | 66.9% | 1 | 1 | 0 | 0 |
| antigravity | RTX 5090 | 100% | 2 | 2005 | 61.8% | 1 | 1 | 0 | 0 |
| antigravity | RTX 5090 | 50% | 1 | 2717 | 83.8% | 1 | 1 | 0 | 0 |
| antigravity | RTX 5090 | 50% | 2 | 2513 | 77.5% | 1 | 1 | 0 | 0 |
| antigravity | RTX PRO 6000 Blackwell Workstation | 100% | 1 | 1832 | 56.5% | 1 | 1 | 0 | 0 |
| antigravity | RTX PRO 6000 Blackwell Workstation | 100% | 2 | 1752 | 54% | 1 | 1 | 0 | 0 |
| antigravity | RTX PRO 6000 Blackwell Workstation | 50% | 1 | 2319 | 71.5% | 1 | 1 | 0 | 0 |
| antigravity | RTX PRO 6000 Blackwell Workstation | 50% | 2 | 2145 | 66.1% | 1 | 1 | 0 | 0 |
| grok | no GPU | – | 0 | 2279 | 100% | 1 | 1 | 0 | 0 |
| grok | RTX 5090 | 100% | 1 | 2279 | 100% | 1 | 1 | 0 | 0 |
| grok | RTX 5090 | 100% | 2 | 2279 | 100% | 1 | 1 | 0 | 0 |
| grok | RTX 5090 | 50% | 1 | 2279 | 100% | 1 | 1 | 0 | 0 |
| grok | RTX 5090 | 50% | 2 | 2279 | 100% | 1 | 1 | 0 | 0 |
| grok | RTX PRO 6000 Blackwell Workstation | 100% | 1 | 2279 | 100% | 1 | 1 | 0 | 0 |
| grok | RTX PRO 6000 Blackwell Workstation | 100% | 2 | 2279 | 100% | 1 | 1 | 0 | 0 |
| grok | RTX PRO 6000 Blackwell Workstation | 50% | 1 | 2279 | 100% | 1 | 1 | 0 | 0 |
| grok | RTX PRO 6000 Blackwell Workstation | 50% | 2 | 2279 | 100% | 1 | 1 | 0 | 0 |
| all as one pool | no GPU | – | 0 | 24.1k | 100% | 7 | 6 | 0 | 0 |
| all as one pool | RTX 5090 | 100% | 1 | 13.3k | 55.2% | 7 | 3 | 0 | 3 |
| all as one pool | RTX 5090 | 100% | 2 | 9515 | 39.5% | 7 | 3 | 0 | 3 |
| all as one pool | RTX 5090 | 50% | 1 | 18.5k | 76.8% | 7 | 5 | 0 | 1 |
| all as one pool | RTX 5090 | 50% | 2 | 15.6k | 64.8% | 7 | 4 | 0 | 2 |
| all as one pool | RTX PRO 6000 Blackwell Workstation | 100% | 1 | 10.5k | 43.8% | 7 | 3 | 0 | 3 |
| all as one pool | RTX PRO 6000 Blackwell Workstation | 100% | 2 | 6801 | 28.2% | 7 | 2 | 0 | 4 |
| all as one pool | RTX PRO 6000 Blackwell Workstation | 50% | 1 | 14.4k | 59.7% | 7 | 4 | 0 | 2 |
| all as one pool | RTX PRO 6000 Blackwell Workstation | 50% | 2 | 11.7k | 48.5% | 7 | 3 | 0 | 3 |

An account is needed as long as the dearest 7 days need it, with headroom, so a smaller share of tokens may free none. List price stands for what providers meter, which they do not publish. “All as one pool” assumes that any provider’s model may do any of the overflow. Blank accounts: nobody gave the limit of one, see weeklyListUsd of subscriptions.

### Monthly cost

Basis: estimated. Window: 30d. Sources: recorded requests, published speeds, assumptions.

| Hardware | Share of the known speed | GPUs | Providers | Local part of the list price | Hardware (USD) | Subscriptions now (USD/month) | Accounts unneeded because of the GPU | Price of those accounts (USD/month) | Electricity (USD/month) | Operating cost with it (USD/month) | Subscriptions now less operating cost (USD/month) | Hardware price ÷ that difference (months) | Hardware price ÷ 24, plus electricity (USD/month) | Hardware price ÷ 36, plus electricity (USD/month) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| RTX 5090 | 100% | 1 | each on its own | 47.1% | 6900 | 1500 | 1 | 200 | 26.1 | 1326 | 173.9 | 39.7 | 313.6 | 217.7 |
| RTX 5090 | 100% | 1 | one pool | 47.1% | 6900 | 1500 | 3 | 600 | 26.1 | 926.1 | 573.9 | 12 | 313.6 | 217.7 |
| RTX 5090 | 100% | 2 | each on its own | 60.9% | 13.8k | 1500 | 2 | 400 | 36.9 | 1137 | 363.1 | 38 | 611.9 | 420.2 |
| RTX 5090 | 100% | 2 | one pool | 60.9% | 13.8k | 1500 | 3 | 600 | 36.9 | 936.9 | 563.1 | 24.5 | 611.9 | 420.2 |
| RTX 5090 | 75% | 1 | each on its own | 43.5% | 6900 | 1500 | 1 | 200 | 32.5 | 1333 | 167.5 | 41.2 | 320 | 224.2 |
| RTX 5090 | 75% | 1 | one pool | 43.5% | 6900 | 1500 | 2 | 400 | 32.5 | 1133 | 367.5 | 18.8 | 320 | 224.2 |
| RTX 5090 | 75% | 2 | each on its own | 63% | 13.8k | 1500 | 2 | 400 | 48.7 | 1149 | 351.3 | 39.3 | 623.7 | 432 |
| RTX 5090 | 75% | 2 | one pool | 63% | 13.8k | 1500 | 3 | 600 | 48.7 | 948.7 | 551.3 | 25 | 623.7 | 432 |
| RTX 5090 | 50% | 1 | each on its own | 27.9% | 6900 | 1500 | 1 | 200 | 27.3 | 1327 | 172.7 | 40 | 314.8 | 219 |
| RTX 5090 | 50% | 1 | one pool | 27.9% | 6900 | 1500 | 1 | 200 | 27.3 | 1327 | 172.7 | 40 | 314.8 | 219 |
| RTX 5090 | 50% | 2 | each on its own | 39.4% | 13.8k | 1500 | 1 | 200 | 42.9 | 1343 | 157.1 | 87.9 | 617.9 | 426.2 |
| RTX 5090 | 50% | 2 | one pool | 39.4% | 13.8k | 1500 | 2 | 400 | 42.9 | 1143 | 357.1 | 38.6 | 617.9 | 426.2 |
| RTX 5090 | 25% | 1 | each on its own | 10.3% | 6900 | 1500 | 0 | 0 | 18.2 | 1518 | -18.2 | never | 305.7 | 209.9 |
| RTX 5090 | 25% | 1 | one pool | 10.3% | 6900 | 1500 | 1 | 200 | 18.2 | 1318 | 181.8 | 38 | 305.7 | 209.9 |
| RTX 5090 | 25% | 2 | each on its own | 16.4% | 13.8k | 1500 | 0 | 0 | 27.7 | 1528 | -27.7 | never | 602.7 | 411.1 |
| RTX 5090 | 25% | 2 | one pool | 16.4% | 13.8k | 1500 | 1 | 200 | 27.7 | 1328 | 172.3 | 80.1 | 602.7 | 411.1 |
| RTX PRO 6000 Blackwell Workstation | 100% | 1 | each on its own | 58.6% | 17k | 1500 | 2 | 400 | 27.8 | 1128 | 372.2 | 45.7 | 736.1 | 500 |
| RTX PRO 6000 Blackwell Workstation | 100% | 1 | one pool | 58.6% | 17k | 1500 | 3 | 600 | 27.8 | 927.8 | 572.2 | 29.7 | 736.1 | 500 |
| RTX PRO 6000 Blackwell Workstation | 100% | 2 | each on its own | 71.4% | 34k | 1500 | 3 | 600 | 37.7 | 937.7 | 562.3 | 60.5 | 1454 | 982.1 |
| RTX PRO 6000 Blackwell Workstation | 100% | 2 | one pool | 71.4% | 34k | 1500 | 4 | 800 | 37.7 | 737.7 | 762.3 | 44.6 | 1454 | 982.1 |
| RTX PRO 6000 Blackwell Workstation | 75% | 1 | each on its own | 56.5% | 17k | 1500 | 2 | 400 | 30.9 | 1131 | 369.1 | 46.1 | 739.3 | 503.1 |
| RTX PRO 6000 Blackwell Workstation | 75% | 1 | one pool | 56.5% | 17k | 1500 | 3 | 600 | 30.9 | 930.9 | 569.1 | 29.9 | 739.3 | 503.1 |
| RTX PRO 6000 Blackwell Workstation | 75% | 2 | each on its own | 67.9% | 34k | 1500 | 3 | 600 | 43.9 | 943.9 | 556.1 | 61.1 | 1461 | 988.3 |
| RTX PRO 6000 Blackwell Workstation | 75% | 2 | one pool | 67.9% | 34k | 1500 | 4 | 800 | 43.9 | 743.9 | 756.1 | 45 | 1461 | 988.3 |
| RTX PRO 6000 Blackwell Workstation | 50% | 1 | each on its own | 44.7% | 17k | 1500 | 1 | 200 | 33.2 | 1333 | 166.8 | 101.9 | 741.5 | 505.4 |
| RTX PRO 6000 Blackwell Workstation | 50% | 1 | one pool | 44.7% | 17k | 1500 | 2 | 400 | 33.2 | 1133 | 366.8 | 46.3 | 741.5 | 505.4 |
| RTX PRO 6000 Blackwell Workstation | 50% | 2 | each on its own | 54.4% | 34k | 1500 | 2 | 400 | 50.7 | 1151 | 349.3 | 97.3 | 1467 | 995.1 |
| RTX PRO 6000 Blackwell Workstation | 50% | 2 | one pool | 54.4% | 34k | 1500 | 3 | 600 | 50.7 | 950.7 | 549.3 | 61.9 | 1467 | 995.1 |
| RTX PRO 6000 Blackwell Workstation | 25% | 1 | each on its own | 19.5% | 17k | 1500 | 0 | 0 | 41.8 | 1542 | -41.8 | never | 750.1 | 514 |
| RTX PRO 6000 Blackwell Workstation | 25% | 1 | one pool | 19.5% | 17k | 1500 | 1 | 200 | 41.8 | 1342 | 158.2 | 107.4 | 750.1 | 514 |
| RTX PRO 6000 Blackwell Workstation | 25% | 2 | each on its own | 34.1% | 34k | 1500 | 0 | 0 | 72.8 | 1573 | -72.8 | never | 1489 | 1017 |
| RTX PRO 6000 Blackwell Workstation | 25% | 2 | one pool | 34.1% | 34k | 1500 | 2 | 400 | 72.8 | 1173 | 327.2 | 103.9 | 1489 | 1017 |

An account counts as unneeded only when the 7 days with the highest list price fit without all of it. Accounts that are unneeded even without a GPU are not counted. Electricity is the rated power for the time the GPU works; idling, cooling, the computer around it, repairs and resale are not in it.

### A second independent GPU

Basis: estimated. Window: 30d. Sources: recorded requests, published speeds, assumptions.

| Hardware | Share of the known speed | Providers | Local requests with one | Local requests with two | Share of time busy, each of two | Unneeded accounts with one | Unneeded accounts with two | Further price of unneeded accounts (USD/month) | More electricity (USD/month) | Change in subscriptions less operating cost (USD/month) | Price of the second ÷ that change (months) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| RTX 5090 | 100% | each on its own | 64.4% | 78% | 24.4% | 1 | 2 | 200 | 10.8 | 189.2 | 36.5 |
| RTX 5090 | 100% | one pool | 64.4% | 78% | 24.4% | 3 | 3 | 0 | 10.8 | -10.8 | never |
| RTX 5090 | 75% | each on its own | 60.1% | 79.3% | 32.2% | 1 | 2 | 200 | 16.2 | 183.8 | 37.5 |
| RTX 5090 | 75% | one pool | 60.1% | 79.3% | 32.2% | 2 | 3 | 200 | 16.2 | 183.8 | 37.5 |
| RTX 5090 | 50% | each on its own | 40.4% | 54.8% | 28.4% | 1 | 1 | 0 | 15.6 | -15.6 | never |
| RTX 5090 | 50% | one pool | 40.4% | 54.8% | 28.4% | 1 | 2 | 200 | 15.6 | 184.4 | 37.4 |
| RTX 5090 | 25% | each on its own | 15.6% | 22.6% | 18.4% | 0 | 0 | 0 | 9.54 | -9.54 | never |
| RTX 5090 | 25% | one pool | 15.6% | 22.6% | 18.4% | 1 | 1 | 0 | 9.54 | -9.54 | never |
| RTX PRO 6000 Blackwell Workstation | 100% | each on its own | 75.5% | 87% | 23.9% | 2 | 3 | 200 | 9.87 | 190.1 | 89.4 |
| RTX PRO 6000 Blackwell Workstation | 100% | one pool | 75.5% | 87% | 23.9% | 3 | 4 | 200 | 9.87 | 190.1 | 89.4 |
| RTX PRO 6000 Blackwell Workstation | 75% | each on its own | 73.3% | 83.7% | 27.8% | 2 | 3 | 200 | 13 | 187 | 90.9 |
| RTX PRO 6000 Blackwell Workstation | 75% | one pool | 73.3% | 83.7% | 27.8% | 3 | 4 | 200 | 13 | 187 | 90.9 |
| RTX PRO 6000 Blackwell Workstation | 50% | each on its own | 59.6% | 70.4% | 32.2% | 1 | 2 | 200 | 17.5 | 182.5 | 93.2 |
| RTX PRO 6000 Blackwell Workstation | 50% | one pool | 59.6% | 70.4% | 32.2% | 2 | 3 | 200 | 17.5 | 182.5 | 93.2 |
| RTX PRO 6000 Blackwell Workstation | 25% | each on its own | 30.2% | 49.3% | 46.2% | 0 | 0 | 0 | 31.1 | -31.1 | never |
| RTX PRO 6000 Blackwell Workstation | 25% | one pool | 30.2% | 49.3% | 46.2% | 1 | 2 | 200 | 31.1 | 168.9 | 100.6 |

Local shares here are of the replayed requests. Each GPU runs its own copy of the model and a session stays on one of them.

### If only some of the work may go local

Basis: estimated. Window: 30d. Sources: recorded requests, published speeds, assumptions.

| Hardware | Share of the known speed | Trusted with | Local requests | Local part of the list price | Share of time busy | Provider | Share of its dearest 7 days left | Accounts now | Of them needed | Accounts the GPU makes unneeded |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| RTX 5090 | 50% | 25% of the tasks | 11.4% | 9.56% | 14.5% | all as one pool | 92.6% | 7 | 6 | 0 |
| RTX 5090 | 50% | 50% of the tasks | 20.7% | 16.1% | 24.3% | all as one pool | 87% | 7 | 5 | 1 |
| RTX 5090 | 50% | 75% of the tasks | 29.7% | 22.8% | 30% | all as one pool | 82.4% | 7 | 5 | 1 |
| RTX 5090 | 50% | every task | 36.9% | 27.9% | 36.2% | all as one pool | 76.8% | 7 | 5 | 1 |
| RTX 5090 | 50% | sub-agents only | 14.3% | 12.8% | 14.5% | all as one pool | 85.7% | 7 | 5 | 1 |
| RTX 5090 | 50% | claude sessions only | 12.4% | 6.62% | 20.1% | claude | 86.6% | 2 | 2 | 0 |
| RTX 5090 | 50% | codex sessions only | 25.4% | 23.6% | 14.5% | codex | 53.4% | 3 | 2 | 1 |
| RTX 5090 | 50% | antigravity sessions only | 5.17% | 3.23% | 13.4% | antigravity | 79% | 1 | 1 | 0 |
| RTX 5090 | 50% | grok sessions only | 0% | 0% | 0% | grok | 100% | 1 | 1 | 0 |
| RTX PRO 6000 Blackwell Workstation | 50% | 25% of the tasks | 14.8% | 13% | 16.5% | all as one pool | 89.4% | 7 | 5 | 1 |
| RTX PRO 6000 Blackwell Workstation | 50% | 50% of the tasks | 27.5% | 22.6% | 28.7% | all as one pool | 81.4% | 7 | 5 | 1 |
| RTX PRO 6000 Blackwell Workstation | 50% | 75% of the tasks | 40.7% | 33.5% | 35.3% | all as one pool | 72.4% | 7 | 4 | 2 |
| RTX PRO 6000 Blackwell Workstation | 50% | every task | 54.4% | 44.7% | 42.1% | all as one pool | 59.7% | 7 | 4 | 2 |
| RTX PRO 6000 Blackwell Workstation | 50% | sub-agents only | 19.7% | 18.8% | 17.2% | all as one pool | 78.2% | 7 | 5 | 1 |
| RTX PRO 6000 Blackwell Workstation | 50% | claude sessions only | 19.6% | 12.4% | 24.7% | claude | 73.8% | 2 | 2 | 0 |
| RTX PRO 6000 Blackwell Workstation | 50% | codex sessions only | 33% | 32.5% | 14.7% | codex | 30% | 3 | 2 | 1 |
| RTX PRO 6000 Blackwell Workstation | 50% | antigravity sessions only | 7% | 5.27% | 15.3% | antigravity | 68.7% | 1 | 1 | 0 |
| RTX PRO 6000 Blackwell Workstation | 50% | grok sessions only | 0% | 0% | 0% | grok | 100% | 1 | 1 | 0 |

An assumption about quality, not a finding: no model was evaluated unless the report’s table of engineering tasks says so. The tasks are picked by a digest of their name, not by how hard they are. “Sessions only” rows give the GPU to one provider’s work first.

### Audit: decoding at long contexts

Basis: estimated. Window: 30d. Sources: recorded requests, published speeds, assumptions.

| Hardware | Context (tokens) | Measured by its author (tokens/s) | Used here (tokens/s) | Ignoring the context (tokens/s) |
| --- | ---: | ---: | ---: | ---: |
| RTX 5090 | 1284 | 293.1 | 293.1 | 293.1 |
| RTX 5090 | 149k | 257.5 | 232.7 | 293.1 |
| RTX 5090 | 346k | 213.9 | 182.4 | 293.1 |

One stream. A step takes longer the more context all running requests have together. With 16 requests of 140,000 tokens that is 2.2 million tokens, far beyond any published test, so the speed of many long requests at once is the least certain number here.

### Audit: how much of the record the replay holds

Basis: derived. Window: 30d. Sources: recorded requests, published speeds, assumptions.

| Provider | Requests recorded | Share of requests replayed | Share of input tokens replayed | Share of output tokens replayed | What is missing |
| --- | ---: | ---: | ---: | ---: | ---: |
| claude | 288k | 100% | 100% | 100% | some have no known start |
| codex | 320k | 100% | 100% | 100% | some have no known start |
| antigravity | 120k | 75.9% | 78% | 76.5% | some have no known start |
| grok | 37.3k | 0% | 0% | 0% | tokens are known for whole turns only |

What is not replayed stays with the cloud in every share and cost here, so the local shares are lower than they could be, never higher.

### Audit: what the assumptions about the engine change

Basis: estimated. Window: 30d. Sources: recorded requests, published speeds, assumptions.

| Hardware | Assumption | Requests at once | Local requests | Local request time against the cloud | Agents’ time against recorded |
| --- | --- | ---: | ---: | ---: | ---: |
| RTX 5090 | as used here | 4 | 58.9% | 84.2% | 0.978 |
| RTX 5090 | decoding as fast at any context | 4 | 61.6% | 55.7% | 0.934 |
| RTX 5090 | any number of sessions can go on | 4 | 58.9% | 84.2% | 0.978 |
| RTX 5090 | 64 requests at once, whatever was shown to work | 64 | 59.9% | 70.4% | 0.957 |
| RTX PRO 6000 Blackwell Workstation | as used here | 4 | 68.9% | 104% | 1.01 |
| RTX PRO 6000 Blackwell Workstation | decoding as fast at any context | 4 | 73.5% | 80.3% | 0.965 |
| RTX PRO 6000 Blackwell Workstation | any number of sessions can go on | 4 | 69.4% | 105% | 1.01 |
| RTX PRO 6000 Blackwell Workstation | 64 requests at once, whatever was shown to work | 64 | 77.4% | 129% | 1.06 |

At the full published speed, over the whole window. The first row of each is what the other tables use.

### Audit: whether the token counts add up

Basis: measured. Window: 30d. Sources: antigravity, claude, codex, grok.

| Source | Check | Records | Exceptions | Share of records | What is done |
| --- | --- | ---: | ---: | ---: | ---: |
| antigravity | Reasoning is within the output | 120k | 0 | 0% | Reasoning is shown as part of the output, never added to it |
| antigravity | Uncached, cached and cache-written input add up to the context | 120k | 0 | 0% | Each provider’s own fields are brought to this form |
| antigravity | No request is recorded under two sessions | 120k | 0 | 0% | The copy is left out of every total |
| antigravity | Tokens are of one request, not of a whole turn | 120k | 0 | 0% | Turn totals count in volumes, never as a context or a speed |
| claude | Reasoning is within the output | 288k | 0 | 0% | Reasoning is shown as part of the output, never added to it |
| claude | Uncached, cached and cache-written input add up to the context | 288k | 0 | 0% | Each provider’s own fields are brought to this form |
| claude | No request is recorded under two sessions | 288k | 0 | 0% | The copy is left out of every total |
| claude | Tokens are of one request, not of a whole turn | 288k | 0 | 0% | Turn totals count in volumes, never as a context or a speed |
| codex | Reasoning is within the output | 320k | 0 | 0% | Reasoning is shown as part of the output, never added to it |
| codex | Uncached, cached and cache-written input add up to the context | 320k | 0 | 0% | Each provider’s own fields are brought to this form |
| codex | No request is recorded under two sessions | 320k | 0 | 0% | The copy is left out of every total |
| codex | Tokens are of one request, not of a whole turn | 320k | 0 | 0% | Turn totals count in volumes, never as a context or a speed |
| grok | Reasoning is within the output | 2138 | 0 | 0% | Reasoning is shown as part of the output, never added to it |
| grok | No request is recorded under two sessions | 2138 | 0 | 0% | The copy is left out of every total |
| grok | Tokens are of one request, not of a whole turn | 39.4k | 2138 | 5.43% | Turn totals count in volumes, never as a context or a speed |
| grok | No turn is counted by its total and by its requests | 39.4k | 0 | 0% | Requests of such a source carry a context and no tokens |

Against an outside count, see “Tokens still in the histories against T3 Code’s daily counts” in the coverage report.

---

# Agent workload

As of 2026-12-24T16:12:15.622Z. Window: 30d, from 2026-11-24T16:12:15.622Z. The history covers all of it.

**Measured** was recorded by a source and only counted here. **Derived** was computed from records by a stated rule. **Published** was measured by someone else on their machine. **Estimated** rests on a price, an assumption, a published speed or a simulation. **Unavailable** is in no source and is never shown as zero.

## Summary

- **RTX 5090, Muse-Glimmer-1.5-30B NVFP4** (estimated: simulated from published speeds): 8 independent replicas carry the busiest day, 11 if it is half as fast.
- **RTX PRO 6000 Blackwell Workstation, Muse-Glimmer-1.5-30B NVFP4** (estimated: simulated from published speeds): 3 independent replicas carry the busiest day, 7 if it is half as fast.
- **RTX PRO 6000 Blackwell Workstation, Qwen4-35B-A3B NVFP4** (estimated: simulated from published speeds): 5 independent replicas carry the busiest day, 10 if it is half as fast.
- **DGX Spark, Muse-Glimmer-1.5-30B NVFP4** (estimated: simulated from published speeds): no number of replicas looked at (more than 32) meets the targets on the busiest day; the first token takes 85.2 s at p95.
- No usable speed is known for Qwen4-35B-A3B on RTX 5090; Qwen3.8-27B on RTX 5090; Qwen3.8-27B on RTX PRO 6000 Blackwell Workstation; Muse-Glimmer-1.5-30B on RTX PRO 6000 Blackwell Max-Q; Qwen4-35B-A3B on RTX PRO 6000 Blackwell Max-Q; Qwen3.8-27B on RTX PRO 6000 Blackwell Max-Q; Muse-Glimmer-1.5-30B on RTX PRO 6000 Blackwell Server; Qwen4-35B-A3B on RTX PRO 6000 Blackwell Server; Qwen3.8-27B on RTX PRO 6000 Blackwell Server; Qwen4-35B-A3B on DGX Spark; Qwen3.8-27B on DGX Spark. Nothing is concluded about them beyond memory.
- **RTX 5090**: units for today’s requests in flight, by memory alone. Most requests uncompacted: Muse-Glimmer-1.5-30B at NVFP4 (100% fit, 3 or more).
- **RTX PRO 6000 Blackwell Workstation / Max-Q / Server**: units for today’s requests in flight, by memory alone. Most requests uncompacted: Muse-Glimmer-1.5-30B at BF16 (100% fit, 1 or more).
- **DGX Spark**: units for today’s requests in flight, by memory alone. Most requests uncompacted: Muse-Glimmer-1.5-30B at BF16 (100% fit, 1 or more).
- On the busiest day (2026-12-22) 20 request slots would have kept waiting within the target.
- No speed was measured here. Replicas rest on memory and on speeds others published.
- No model was evaluated on the recorded tasks.
- **machine-5** waited for its disk for 18 h (derived). It points to short memory: files are dropped and read again.
- **machine-6** waited for its disk for 4.84 h (derived). It points to reads, with memory to spare.

| Key figure | Unit | **30d** | 24h | 7d | 90d | lifetime | Basis | Coverage |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Simultaneous requests, mean | requests | **2.41** | 1.88 | 4.83 | 1.55 | 1.55 | derived | 96.2% |
| Simultaneous requests, p95 of the time | requests | **11** | 5 | 16 | 8 | 8 | derived | 96.2% |
| Simultaneous requests, p99 of the time | requests | **18** | 7 | 21 | 16 | 16 | derived | 96.2% |
| Simultaneous requests, most | requests | **49** | 13 | 35 | 49 | 49 | derived | 96.2% |
| Simultaneous requests, busiest hour | requests | **27.9** | 4.65 | 19.6 | 27.9 | 27.9 | derived | 96.2% |
| Active agents, p95 of the time | agents | **18** | 9 | 31 | 14 | 14 | derived | 100% |
| Active agents, most | agents | **57** | 14 | 44 | 57 | 57 | derived | 100% |
| Context of a request, median | tokens | **141k** | 152k | 138k | 141k | 141k | measured | 100% |
| Context of a request, p95 | tokens | **351k** | 412k | 349k | 352k | 352k | measured | 100% |
| Context of a request, largest | tokens | **965k** | 965k | 965k | 965k | 965k | measured | 100% |
| Context of all simultaneous requests, p95 | tokens | **2.56M** | 1.36M | 3.14M | 2.44M | 2.44M | derived | 96.2% |
| Context of all active agents, p95 | tokens | **4.33M** | 2.42M | 6.98M | 3.9M | 3.9M | derived | 100% |
| Aggregate output, p95 of busy minutes | tokens/s | **894.7** | 531.4 | 1351 | 827.9 | 827.9 | derived | 87.2% |
| Aggregate output, busiest hour | tokens/s | **2546** | 479.8 | 2070 | 2545 | 2545 | derived | 87.2% |
| Aggregate uncached input, p95 of busy minutes | tokens/s | **6740** | 3840 | 7638 | 6282 | 6282 | derived | 87.2% |
| Aggregate uncached input, busiest hour | tokens/s | **11.5k** | 3133 | 10.4k | 11.5k | 11.5k | derived | 87.2% |
| Prompt tokens a prefix cache answered | share | **97.5%** | 96.4% | 97.3% | 97.5% | 97.5% | derived | 95.1% |
| Output in a day, mean | tokens/day | **16.2M** | – | 37.1M | 9.99M | 9.99M | measured | – |
| Uncached input in a day, mean | tokens/day | **107M** | – | 224M | 66.7M | 66.7M | measured | – |
| Time with any request | share | **51.5%** | 76.3% | 86.1% | 35.2% | 35.2% | derived | – |
| Time an account was over its limit, at most | h | **412.2** | 0 | 164.4 | 654.9 | 654.9 | derived | 40.3% |
| Pull requests merged | pull requests | **3068** | 119 | 842 | 3819 | 3819 | measured | – |
| API list price of 30 days (not what was paid) | USD/30 days | **54k** | 35.3k | 101k | 35.3k | 35.3k | estimated | 99% |

Concurrency is weighted by time. Percentiles are nearest-rank. Basis and coverage are those of the first window; the 24-hour, 7-day and longer windows all end at the same instant.

## Agents and concurrency

| Metric | Unit | Value or mean | Median | p90 | p95 | p99 | Max | Samples | Basis | Coverage | Sources |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Active agents the user asked for | agents | 2.97 | 1 | 8 | 12 | 19 | 33 | 720 h | derived | 100% | antigravity, claude, codex, grok |
| Active agents the user asked for, while any | agents | 5.19 | 4 | 11 | 15 | 20 | 33 | 411.7 h | derived | 100% | antigravity, claude, codex, grok |
| Active agents the user asked for, highest 5-minute mean | agents | 28.9 | – | – | – | – | – | – | derived | 100% | antigravity, claude, codex, grok |
| Active agents the user asked for, highest 15-minute mean | agents | 24.5 | – | – | – | – | – | – | derived | 100% | antigravity, claude, codex, grok |
| Active agents the user asked for, highest 60-minute mean | agents | 20.3 | – | – | – | – | – | – | derived | 100% | antigravity, claude, codex, grok |
| Active sub-agents | agents | 1.34 | 0 | 4 | 9 | 16 | 36 | 720 h | derived | 100% | antigravity, claude, codex, grok |
| Active sub-agents, while any | agents | 5.15 | 3 | 13 | 16 | 20 | 36 | 187.2 h | derived | 100% | antigravity, claude, codex, grok |
| Active sub-agents, highest 5-minute mean | agents | 33.8 | – | – | – | – | – | – | derived | 100% | antigravity, claude, codex, grok |
| Active sub-agents, highest 15-minute mean | agents | 31.7 | – | – | – | – | – | – | derived | 100% | antigravity, claude, codex, grok |
| Active sub-agents, highest 60-minute mean | agents | 23 | – | – | – | – | – | – | derived | 100% | antigravity, claude, codex, grok |
| Active agents and sub-agents | agents | 4.31 | 1 | 12 | 18 | 33 | 57 | 720 h | derived | 100% | antigravity, claude, codex, grok |
| Active agents and sub-agents, while any | agents | 7.4 | 5 | 16 | 23 | 36 | 57 | 419.1 h | derived | 100% | antigravity, claude, codex, grok |
| Active agents and sub-agents, highest 5-minute mean | agents | 52.9 | – | – | – | – | – | – | derived | 100% | antigravity, claude, codex, grok |
| Active agents and sub-agents, highest 15-minute mean | agents | 46.1 | – | – | – | – | – | – | derived | 100% | antigravity, claude, codex, grok |
| Active agents and sub-agents, highest 60-minute mean | agents | 37.9 | – | – | – | – | – | – | derived | 100% | antigravity, claude, codex, grok |
| Simultaneous inference requests | requests | 2.41 | 1 | 7 | 11 | 18 | 49 | 720 h | derived | 96.2% | antigravity, claude, codex, grok |
| Simultaneous inference requests, while any | requests | 4.68 | 3 | 11 | 14 | 20 | 49 | 370.8 h | derived | 96.2% | antigravity, claude, codex, grok |
| Simultaneous inference requests, highest 5-minute mean | requests | 40.1 | – | – | – | – | – | – | derived | 96.2% | antigravity, claude, codex, grok |
| Simultaneous inference requests, highest 15-minute mean | requests | 38 | – | – | – | – | – | – | derived | 96.2% | antigravity, claude, codex, grok |
| Simultaneous inference requests, highest 60-minute mean | requests | 27.9 | – | – | – | – | – | – | derived | 96.2% | antigravity, claude, codex, grok |
| Requests started in a minute that had any | requests/min | 29.2 | 19 | 69 | 90 | 137 | 429 | 25.2k | derived | 96.2% | antigravity, claude, codex, grok |
| Share of an agent’s active time spent in inference | share | 77% | 83.9% | 96.8% | 99.2% | 100% | 100% | 13.4k | derived | 96.2% | antigravity, claude, codex, grok |
| Share of a session’s lifetime its agent was active | share | 93.3% | 100% | 100% | 100% | 100% | 100% | 13.9k | derived | 99.9% | antigravity, claude, codex, grok |
| Share of time with an active agent | share | 58.2% | – | – | – | – | – | – | derived | – | – |
| Share of time with a request | share | 51.5% | – | – | – | – | – | – | derived | – | – |
| Sub-agents of a parent that has any | agents | 7.02 | 3 | 14 | 28 | 78 | 160 | 389 | derived | – | claude, codex, grok, t3 |
| Sub-agents of one parent active at once | agents | 2.71 | 1 | 6 | 8 | 15 | 25 | 389 | derived | – | claude, codex, grok, t3 |
| Delegation depth of a session (0: asked for directly) | levels | 0.211 | 0 | 1 | 1 | 2 | 3 | 13.9k | derived | – | claude, codex, grok, t3 |
| Share of sessions that are sub-agents | share | 19.7% | – | – | – | – | – | – | derived | – | claude, codex, grok, t3 |
| Pause between the requests of a session | s | 27.7 | 0.3 | 11.7 | 48.7 | 299 | 336k | 708k | derived | – | antigravity, claude, codex, grok |
| Wait of a requested turn before it started | s | 44.3 | 0.065 | 3.24 | 16.2 | 855.4 | 51.1k | 48.2k | measured | – | t3 |
| Queueing at the provider | s | – | – | – | – | – | – | – | unavailable | – | – |

- Active agents the user asked for: Time-weighted over the whole window, nights included.
- Active agents the user asked for, while any: Time-weighted over the time with at least one.
- Active sub-agents: Time-weighted over the whole window, nights included.
- Active sub-agents, while any: Time-weighted over the time with at least one.
- Active agents and sub-agents: Time-weighted over the whole window, nights included.
- Active agents and sub-agents, while any: Time-weighted over the time with at least one.
- Simultaneous inference requests: Requests whose start is unknown are not in it: divide by the coverage for an upper estimate.
- Simultaneous inference requests, while any: Time-weighted over the time with at least one.
- Share of an agent’s active time spent in inference: One value for each session. The rest is tool time and gaps under 2 minutes.
- Pause between the requests of a session: Tool time, waiting and the user’s own time alike. Its KV cache is idle meanwhile.
- Wait of a requested turn before it started: In T3 Code: mostly behind an earlier turn of the same thread.
- Queueing at the provider: No client records it. It is part of the time to the first token.

## Tokens and contexts

| Metric | Unit | Value or mean | Median | p90 | p95 | p99 | Max | Samples | Basis | Coverage | Sources |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Context of a request | tokens | 159k | 141k | 304k | 351k | 467k | 965k | 765k | measured | 100% | antigravity, claude, codex, grok |
| Uncached input of a request | tokens | 4063 | 1538 | 7736 | 13.1k | 34.1k | 915k | 728k | measured | 95.1% | antigravity, claude, codex |
| Cached input of a request | tokens | 157k | 140k | 303k | 349k | 463k | 964k | 728k | measured | 95.1% | antigravity, claude, codex |
| Output of a request | tokens | 617.1 | 279 | 1333 | 2134 | 5444 | 56k | 728k | measured | 95.1% | antigravity, claude, codex |
| Reasoning output of a request | tokens | 213.8 | 39 | 492 | 936 | 2781 | 54.8k | 728k | measured | 95.1% | antigravity, claude, codex |
| Uncached input of a session | tokens | 229k | 53.9k | 394k | 760k | 2.97M | 31.5M | 13.9k | derived | – | antigravity, claude, codex, grok |
| Cached input of a session | tokens | 8.53M | 525k | 17.1M | 38.5M | 144M | 1.14B | 13.9k | derived | – | antigravity, claude, codex, grok |
| Output of a session | tokens | 34.5k | 4255 | 71.3k | 141k | 548k | 4.04M | 13.9k | derived | – | antigravity, claude, codex, grok |
| Reasoning output of a session | tokens | 12.7k | 707 | 27.4k | 55.6k | 184k | 2.35M | 13.9k | derived | – | antigravity, claude, codex, grok |
| Requests of a session | requests | 55 | 9 | 101 | 203 | 824 | 7735 | 13.9k | derived | – | antigravity, claude, codex, grok |
| Largest context of a session | tokens | 122k | 82.8k | 277k | 366k | 515k | 965k | 13.9k | derived | – | antigravity, claude, codex, grok |
| Uncached input of a task | tokens | 839k | 132k | 1.03M | 2.36M | 15M | 191M | 3792 | derived | – | antigravity, claude, codex, grok |
| Cached input of a task | tokens | 31.3M | 3.24M | 50M | 113M | 442M | 5.59B | 3792 | derived | – | antigravity, claude, codex, grok |
| Output of a task | tokens | 126k | 21.3k | 186k | 402k | 1.76M | 15.7M | 3792 | derived | – | antigravity, claude, codex, grok |
| Reasoning output of a task | tokens | 46.5k | 9352 | 74.3k | 145k | 652k | 6.78M | 3792 | derived | – | antigravity, claude, codex, grok |
| Requests of a task | requests | 201.9 | 33 | 283 | 669 | 2869 | 45.1k | 3792 | derived | – | antigravity, claude, codex, grok |
| Context of all simultaneous requests together | tokens | 826k | 561k | 1.89M | 2.56M | 4.01M | 10.7M | 370.8 h | derived | 96.2% | antigravity, claude, codex, grok |
| Latest context of all active agents together | tokens | 1.38M | 955k | 2.92M | 4.33M | 8.21M | 11.4M | 419.1 h | derived | 100% | antigravity, claude, codex, grok |
| Prompt tokens answered from a prefix cache | share | 97.5% | – | – | – | – | – | – | derived | 95.1% | antigravity, claude, codex |
| Prefix reuse of a request | share | 95.9% | 99% | 99.8% | 99.9% | 99.9% | 100% | 728k | derived | 95.1% | antigravity, claude, codex |
| Context compactions | compactions | 5499 | – | – | – | – | – | – | measured | – | claude, codex, grok |
| Compactions for each 1,000 requests | compactions | 7.18 | – | – | – | – | – | – | derived | – | claude, codex, grok |
| Share of sessions that compacted | share | 9.43% | – | – | – | – | – | – | derived | – | claude, codex, grok |
| Context before a compaction | tokens | 352k | 368k | 373k | 376k | 389k | 968k | 3988 | measured | 72.5% | claude, grok |
| Context after a compaction | tokens | 22.5k | 21k | 31.4k | 36.4k | 48.2k | 69.8k | 3988 | measured | 72.5% | claude, grok |
| Time of a compaction | s | 74.7 | 64.6 | 140 | 179.2 | 285.2 | 1853 | 5499 | measured | 100% | claude, codex, grok |
| Generation speed of a request after its first item | tokens/s | 49.6 | 50.7 | 57.5 | 69.5 | 80.7 | 1491 | 236k | derived | 30.8% | codex |
| Output over the whole time of a request | tokens/s | 112.9 | 112.8 | 146.7 | 159.4 | 183.2 | 876.9 | 251k | derived | 32.8% | claude |
| Time to the first token | s | 5.73 | 2.15 | 14.4 | 22 | 47.4 | 830.8 | 37.3k | measured | 4.87% | grok |
| Time to the first token of a turn | s | 4.14 | 2.56 | 5.03 | 6.63 | 14.8 | 2082 | 9108 | measured | – | codex |
| Prompt processing speed of a request | tokens/s | – | – | – | – | – | – | – | unavailable | – | – |
| Aggregate output in a minute with any | tokens/s | 280.4 | 175.6 | 630.9 | 894.7 | 1880 | 4052 | 24.9k | derived | 87.2% | antigravity, claude, codex, grok |
| Aggregate output, highest 5-minute mean | tokens/s | 3843 | – | – | – | – | – | – | derived | 87.2% | antigravity, claude, codex, grok |
| Aggregate output, highest 60-minute mean | tokens/s | 2546 | – | – | – | – | – | – | derived | 87.2% | antigravity, claude, codex, grok |
| Aggregate uncached input in a minute with any | tokens/s | 1787 | 944.7 | 4449 | 6740 | 11.4k | 45.3k | 24.9k | derived | 87.2% | antigravity, claude, codex, grok |
| Aggregate uncached input, highest 5-minute mean | tokens/s | 30.2k | – | – | – | – | – | – | derived | 87.2% | antigravity, claude, codex, grok |
| Aggregate uncached input, highest 60-minute mean | tokens/s | 11.5k | – | – | – | – | – | – | derived | 87.2% | antigravity, claude, codex, grok |
| Aggregate prompt, cached included in a minute with any | tokens/s | 75.5k | 51.2k | 173k | 234k | 362k | 1.16M | 25.6k | derived | 87.2% | antigravity, claude, codex, grok |
| Aggregate prompt, cached included, highest 5-minute mean | tokens/s | 1.04M | – | – | – | – | – | – | derived | 87.2% | antigravity, claude, codex, grok |
| Aggregate prompt, cached included, highest 60-minute mean | tokens/s | 536k | – | – | – | – | – | – | derived | 87.2% | antigravity, claude, codex, grok |
| Uncached input in the window | tokens | 3.18B | – | – | – | – | – | – | measured | – | antigravity, claude, codex, grok |
| Uncached input in a day | tokens/day | 107M | 79M | 251M | 277M | 448M | 448M | 29 | measured | – | antigravity, claude, codex, grok |
| Uncached input at this rate in 30 days | tokens/30 days | 3.18B | – | – | – | – | – | – | derived | – | antigravity, claude, codex, grok |
| Cached input in the window | tokens | 119B | – | – | – | – | – | – | measured | – | antigravity, claude, codex, grok |
| Cached input in a day | tokens/day | 4.03B | 2.95B | 9.78B | 13.7B | 14.7B | 14.7B | 29 | measured | – | antigravity, claude, codex, grok |
| Cached input at this rate in 30 days | tokens/30 days | 119B | – | – | – | – | – | – | derived | – | antigravity, claude, codex, grok |
| Output in the window | tokens | 480M | – | – | – | – | – | – | measured | – | antigravity, claude, codex, grok |
| Output in a day | tokens/day | 16.2M | 11.5M | 35.7M | 46.4M | 86.9M | 86.9M | 29 | measured | – | antigravity, claude, codex, grok |
| Output at this rate in 30 days | tokens/30 days | 480M | – | – | – | – | – | – | derived | – | antigravity, claude, codex, grok |
| Reasoning output in the window | tokens | 176M | – | – | – | – | – | – | measured | – | antigravity, claude, codex, grok |
| Reasoning output in a day | tokens/day | 5.97M | 3.9M | 14.7M | 16M | 32.6M | 32.6M | 29 | measured | – | antigravity, claude, codex, grok |
| Reasoning output at this rate in 30 days | tokens/30 days | 176M | – | – | – | – | – | – | derived | – | antigravity, claude, codex, grok |

- Reasoning output of a request: Part of the output, not added to it.
- Uncached input of a session: Cumulative over its requests within the window. Not a context.
- Cached input of a session: Cumulative over its requests within the window. Not a context.
- Output of a session: Cumulative over its requests within the window. Not a context.
- Reasoning output of a session: Cumulative over its requests within the window. Not a context.
- Uncached input of a task: Cumulative over its requests within the window. Not a context.
- Cached input of a task: Cumulative over its requests within the window. Not a context.
- Output of a task: Cumulative over its requests within the window. Not a context.
- Reasoning output of a task: Cumulative over its requests within the window. Not a context.
- Context of all simultaneous requests together: Time-weighted while there is any. The least a KV cache must hold.
- Latest context of all active agents together: Time-weighted while there is any. What a KV cache must hold for no active agent to be read again.
- Prompt tokens answered from a prefix cache: Of all prompt tokens, as the providers cached them.
- Context compactions: Antigravity does not record them.
- Generation speed of a request after its first item: Codex only: from the first completed item, so high for short replies.
- Output over the whole time of a request: Observed starts only. Includes prompt processing, queueing and network: a lower bound of the generation speed.
- Time to the first token: Only Grok records it.
- Time to the first token of a turn: Codex records it for each turn, not for each request.
- Prompt processing speed of a request: No source records both uncached tokens and the first token of one request.
- Uncached input in a day: Whole UTC days, the quiet ones included.
- Cached input in a day: Whole UTC days, the quiet ones included.
- Output in a day: Whole UTC days, the quiet ones included.
- Reasoning output in a day: Whole UTC days, the quiet ones included.

### Requests by context length

Basis: measured. Window: 30d. Sources: antigravity, claude, codex, grok.

| Context up to (tokens) | Requests | Cumulative share |
| --- | ---: | ---: |
| 4096 | 208 | 0.0272% |
| 8192 | 626 | 0.109% |
| 16.4k | 4359 | 0.679% |
| 32.8k | 25.7k | 4.04% |
| 65.5k | 96.9k | 16.7% |
| 131k | 224k | 46% |
| 205k | 208k | 73.2% |
| 262k | 91.3k | 85.1% |
| 524k | 113k | 100% |
| 1.05M | 367 | 100% |

### Tokens and contexts by model

Basis: measured. Window: 30d. Sources: antigravity, claude, codex, grok.

| Model | Sessions | Requests | Uncached input tokens | Cached input tokens | Output tokens | Reasoning output tokens | Prefix reuse | Context median | Context p95 | Context max |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| gpt-6.3-astra | 1708 | 258k | 385M | 31.4B | 67.9M | 13M | 98.8% | 122k | 225k | 252k |
| claude-opus-5-5 | 1827 | 104k | 307M | 18.4B | 66.2M | 21.5M | 98.4% | 170k | 340k | 396k |
| claude-sonnet-5-5 | 6048 | 99.5k | 454M | 12.6B | 58M | 18.1M | 96.5% | 104k | 298k | 372k |
| gemini-4-neon | 1343 | 76.4k | 492M | 16.3B | 75M | 35.5M | 97.1% | 204k | 468k | 530k |
| claude-opus-5-6 | 381 | 73.3k | 480M | 16B | 98.6M | 34.5M | 97.1% | 228k | 355k | 965k |
| grok-4.7-build-fast | 385 | 24.9k | 120M | 2.69B | 19M | 13.2M | 95.7% | 116k | 194k | 205k |
| gpt-6.2-astra | 178 | 23.5k | 38.9M | 3.1B | 5.93M | 1.22M | 98.8% | 132k | 234k | 247k |
| gemini-4-hydrogen-orchestrator | 85 | 20.7k | 305M | 5.59B | 23.6M | 10.6M | 94.8% | 293k | 486k | 534k |
| gpt-6-astra | 536 | 19.6k | 48.3M | 2.41B | 7.31M | 2.1M | 98% | 124k | 233k | 253k |
| gpt-6.2-sol | 506 | 18.4k | 35.3M | 1.76B | 3.87M | 730k | 98% | 73k | 259k | 406k |
| gemini-pro-orchestrator-neon | 201 | 15.3k | 228M | 3.44B | 22.4M | 12.6M | 93.8% | 227k | 476k | 569k |
| grok-4.7-build | 322 | 13.1k | 106M | 1.46B | 11.6M | 7.61M | 93.2% | 141k | 197k | 211k |
| claude-fable-5-2 | 83 | 9083 | 40.2M | 1.81B | 8.72M | 3.47M | 97.8% | 200k | 345k | 367k |
| gemini-flash-worker-agy | 22 | 3696 | 75.8M | 941M | 4.39M | 1.15M | 92.5% | 287k | 469k | 516k |
| claude-sonnet-5-5-high | 163 | 2144 | 12.8M | 90.2M | 1.06M | 0 | 87.6% | 41.5k | 95.9k | 172k |
| claude-sonnet-5-6 | 29 | 1433 | 7.46M | 232M | 1.31M | 342k | 96.9% | 161k | 284k | 351k |
| claude-opus-5-5-high | 13 | 671 | 2.26M | 51.1M | 221k | 0 | 95.8% | 77.8k | 153k | 169k |
| gpt-6.1-sol | 20 | 620 | 1.54M | 79.3M | 204k | 84k | 98.1% | 118k | 262k | 315k |
| unknown | 216 | 530 | 35.4M | 221M | 3.67M | 329k | 86.2% | 515k | 531k | 574k |
| claude-haiku-5-5 | 73 | 304 | 3.41M | 14.8M | 423k | 200k | 81.2% | 50k | 150k | 211k |
| gemini-4-carbon | 8 | 145 | 727k | 20.9M | 58.3k | 13.5k | 96.6% | 98.8k | 354k | 365k |
| gemini-4-hydrogen | 7 | 82 | 419k | 3.55M | 50.3k | 28.9k | 89.4% | 32.9k | 114k | 126k |
| grok-4.6-build | 7 | 76 | 638k | 7.05M | 73.2k | 34.1k | 91.7% | – | – | – |
| claude-sonnet-4-6 | 41 | 44 | 530k | 523k | 1645 | 21 | 49.7% | 21.8k | 45.1k | 48k |
| gpt-6.1-terra | 19 | 37 | 418k | 692k | 3554 | 338 | 62.4% | 27.6k | 37.4k | 37.5k |
| gemini-4-hydrogen-tiered-high | 2 | 22 | 377k | 1.21M | 24.4k | 18.5k | 76.2% | 74.4k | 126k | 131k |
| gpt-6-luna | 2 | 17 | 28.9k | 333k | 2819 | 810 | 92% | 19.6k | 27.9k | 27.9k |
| claude-opus-5-5-low | 12 | 12 | 76.8k | 116k | 48 | 0 | 60.2% | 15.5k | 19.1k | 19.1k |
| gemini-4-helium | 2 | 7 | 41.3k | 62.6k | 2436 | 1097 | 60.3% | 14.8k | 15.9k | 15.9k |
| claude-sonnet-5-5-low | 1 | 4 | 28.7k | 79.2k | 1188 | 0 | 73.4% | 21.7k | 34.1k | 34.1k |
| gemini-3.8-flash | 3 | 3 | 26.3k | 0 | 196 | 175 | 0% | 8771 | 8774 | 8774 |
| claude-opus-5-5-medium | 1 | 1 | 15.8k | 10.1k | 37 | 0 | 39% | 25.9k | 25.9k | 25.9k |
| grok-4.6 | 7 | 0 | 0 | 0 | 0 | – | – | 123k | 183k | 199k |
| grok-4.7 | 324 | 0 | 0 | 0 | 0 | – | – | 90.6k | 192k | 205k |

Grok counts tokens for whole turns and contexts for single requests, under two names of the same model.

### Tokens and contexts by provider

Basis: measured. Window: 30d. Sources: antigravity, claude, codex, grok.

| Provider | Sessions | Requests | Uncached input tokens | Cached input tokens | Output tokens | Reasoning output tokens | Prefix reuse | Context median | Context p95 | Context max |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| codex | 2959 | 320k | 509M | 38.7B | 85.2M | 17.2M | 98.7% | 120k | 228k | 406k |
| claude | 8461 | 288k | 1.29B | 49.2B | 233M | 78.1M | 97.4% | 161k | 341k | 965k |
| antigravity | 1782 | 120k | 1.15B | 26.7B | 130M | 60.3M | 95.9% | 221k | 475k | 574k |
| grok | 716 | 38k | 226M | 4.16B | 30.6M | 20.8M | 94.8% | 120k | 195k | 211k |

Grok counts tokens for whole turns and contexts for single requests, under two names of the same model.

### Tokens and contexts by project

Basis: measured. Window: 30d. Sources: antigravity, claude, codex, grok.

| Project | Sessions | Requests | Uncached input tokens | Cached input tokens | Output tokens | Reasoning output tokens | Prefix reuse | Context median | Context p95 | Context max |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| project-7 | 7139 | 316k | 1.42B | 48.1B | 197M | 75.9M | 97.1% | 135k | 359k | 560k |
| project-8 | 1603 | 235k | 967M | 40.8B | 152M | 54.4M | 97.7% | 164k | 360k | 965k |
| project-12 | 302 | 107k | 256M | 16.3B | 54.7M | 17.9M | 98.4% | 147k | 301k | 963k |
| project-18 | 3625 | 32.7k | 181M | 2.28B | 16.1M | 4.38M | 92.7% | 66.6k | 159k | 399k |
| project-22 | 466 | 18k | 168M | 3.42B | 25.7M | 12.2M | 95.3% | 173k | 449k | 535k |
| project-5 | 181 | 14.5k | 38.5M | 1.86B | 7.28M | 2.37M | 98% | 110k | 305k | 550k |
| project-11 | 236 | 13.6k | 39.7M | 1.73B | 7.49M | 2.85M | 97.8% | 112k | 305k | 452k |
| project-13 | 166 | 7721 | 15.4M | 852M | 2.48M | 411k | 98.2% | 90.1k | 256k | 518k |
| project-19 | 67 | 6291 | 18.2M | 999M | 3.54M | 1.01M | 98.2% | 142k | 343k | 376k |
| project-15 | 24 | 5719 | 32.3M | 979M | 3.28M | 766k | 96.8% | 164k | 357k | 523k |
| project-20 | 62 | 5050 | 15.8M | 785M | 4.52M | 1.31M | 98% | 140k | 346k | 529k |
| project-3 | 13 | 2280 | 25.8M | 440M | 4.95M | 2.6M | 94.5% | 195k | 395k | 539k |
| project-9 | 2 | 614 | 1.44M | 59.6M | 134k | 9240 | 97.6% | 97.9k | 173k | 193k |
| project-10 | 10 | 526 | 1.49M | 72M | 258k | 141k | 98% | 138k | 286k | 315k |
| project-2 | 1 | 173 | 65.2k | 7.79M | 15k | 455 | 99.2% | 45.2k | 70k | 71.9k |
| project-14 | 1 | 155 | 342k | 23.8M | 74.6k | 22.5k | 98.6% | 149k | 256k | 259k |
| project-17 | 1 | 136 | 44.6k | 4.82M | 12.8k | 478 | 99.1% | 36.4k | 49.8k | 51.4k |
| project-4 | 15 | 125 | 858k | 11.7M | 215k | 168k | 93.2% | 98k | 197k | 202k |
| project-6 | 1 | 97 | 41.4k | 3.05M | 8407 | 409 | 98.7% | 28.5k | 46.5k | 48.3k |
| project-21 | 1 | 86 | 113k | 6.73M | 17.1k | 2286 | 98.4% | 81.9k | 114k | 119k |
| project-16 | 1 | 76 | 81.5k | 4.85M | 9693 | 1395 | 98.3% | 69.2k | 87k | 87.5k |
| project-1 | 1 | 39 | 128k | 3.24M | 4646 | 201 | 96.2% | 88.3k | 125k | 127k |

Grok counts tokens for whole turns and contexts for single requests, under two names of the same model.

### Tokens by calendar month (UTC)

Basis: measured. Window: 30d. Sources: antigravity, claude, codex, grok.

| Month | Requests | Uncached input tokens | Cached input tokens | Output tokens | Reasoning output tokens |
| --- | ---: | ---: | ---: | ---: | ---: |
| 2026-11 | 7240 | 41.3M | 931M | 5.31M | 2.18M |
| 2026-12 | 758k | 3.14B | 118B | 474M | 174M |

## Tools

| Metric | Unit | Value or mean | Median | p90 | p95 | p99 | Max | Samples | Basis | Coverage | Sources |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Tool calls | calls | 1.02M | – | – | – | – | – | – | measured | – | antigravity, claude, codex, grok |
| Tool calls for each request | calls | 1.33 | – | – | – | – | – | – | derived | – | antigravity, claude, codex, grok |
| Tool calls of a task | calls | 329.3 | 54 | 530 | 1110 | 4647 | 53.4k | 3086 | derived | – | antigravity, claude, codex, grok |
| Time of a tool call | s | 8.07 | 0.106 | 6.2 | 22.1 | 124 | 69.2k | 1M | derived | 98.4% | antigravity, claude, codex, grok |
| Tool calls that failed | share | 6.19% | – | – | – | – | – | – | measured | 100% | antigravity, claude, codex, grok |
| Calls that began while another of the session ran | share | 33.5% | – | – | – | – | – | – | derived | – | antigravity, claude, codex, grok |
| Calls that ran together | calls | 1.5 | 1 | 2 | 3 | 7 | 4629 | 676k | derived | – | antigravity, claude, codex, grok |
| Failed calls repeated with the same tool within 5 minutes | share | 80.4% | – | – | – | – | – | – | derived | – | antigravity, claude, codex, grok |
| Agent time in tools | h | 1327 | – | – | – | – | – | – | derived | – | antigravity, claude, codex, grok |
| Agent time in inference | h | 1716 | – | – | – | – | – | – | derived | – | antigravity, claude, codex, grok |
| Agent time in either | h | 2708 | – | – | – | – | – | – | derived | – | antigravity, claude, codex, grok |
| Share of a session’s working time spent in tools | share | 24.2% | 19.6% | 54.4% | 70.8% | 88.6% | 99.5% | 13.4k | derived | – | antigravity, claude, codex, grok |
| Tool calls running at once | calls | 2.4 | 0 | 6 | 12 | 26 | 193 | 720 h | derived | – | antigravity, claude, codex, grok |
| Tool calls running at once, while any | calls | 5.29 | 3 | 13 | 20 | 31 | 193 | 326.1 h | derived | – | antigravity, claude, codex, grok |
| Builds and tests running at once | calls | 0.529 | 0 | 2 | 3 | 6 | 37 | 720 h | derived | – | antigravity, claude, codex, grok |
| Builds and tests running at once, while any | calls | 2.1 | 1 | 4 | 5 | 9 | 37 | 181.9 h | derived | – | antigravity, claude, codex, grok |

- Tool calls that failed: A command that exits nonzero is a failure, also when that was its answer.
- Calls that ran together: 1 is a sequential call. A long call counts together with every one that ran beside it.
- Failed calls repeated with the same tool within 5 minutes: Whether the arguments were the same is not kept.
- Share of a session’s working time spent in tools: A tool that runs while the model writes counts for both, so this and inference can add up to more than 1.

### Tool calls by kind of work

Basis: derived. Window: 30d. Sources: antigravity, claude, codex, grok.

| Kind | Calls | Share of calls | Failure rate | Median (s) | p95 (s) | Max (s) | Total (h) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| read | 169k | 16.6% | 3.96% | 0.018 | 2.43 | 6831 | 105.5 |
| search | 99.2k | 9.76% | 5.24% | 0.054 | 2.07 | 8161 | 39.4 |
| edit | 61k | 6% | 1.46% | 0.057 | 1.05 | 752.1 | 19 |
| shell | 230k | 22.6% | 9.83% | 0.237 | 61.6 | 69.2k | 1008 |
| build | 23.9k | 2.35% | 15.4% | 3.92 | 107.2 | 29.8k | 181.4 |
| test | 34k | 3.35% | 17.2% | 2.51 | 103 | 27.1k | 247.8 |
| git | 159k | 15.7% | 7.58% | 0.245 | 9.5 | 41.5k | 260.8 |
| ci | 21.3k | 2.1% | 3.65% | 2.1 | 24.3 | 2398 | 55.3 |
| browser | 15.7k | 1.55% | 9.11% | 0.139 | 58.6 | 17.3k | 81.9 |
| web | 3238 | 0.319% | 0.278% | 0.887 | 7.5 | 197.1 | 2.03 |
| delegate | 1936 | 0.19% | 4.25% | 0.086 | 1340 | 20.9k | 117.3 |
| mcp | 82.2k | 8.09% | 0.902% | 0.185 | 1.35 | 1255 | 21.1 |
| wait | 6490 | 0.639% | 4.19% | 0.918 | 70 | 1694 | 46.5 |
| other | 110k | 10.8% | 2.37% | 0.029 | 2.31 | 26.1k | 55.5 |

A shell command counts under the first program that says what it is for.

## Tasks

| Metric | Unit | Value or mean | Median | p90 | p95 | p99 | Max | Samples | Basis | Coverage | Sources |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Tasks worked on | tasks | 3793 | – | – | – | – | – | – | derived | – | antigravity, claude, codex, grok, t3 |
| Tasks whose last turn completed | tasks | 2909 | – | – | – | – | – | – | derived | – | t3 |
| Requests of a task | requests | 201.8 | 33 | 283 | 669 | 2869 | 45.1k | 3793 | derived | – | antigravity, claude, codex, grok, t3 |
| Tokens of a task, cached included | tokens | 32.3M | 3.43M | 51.1M | 115M | 459M | 5.69B | 3793 | derived | – | antigravity, claude, codex, grok, t3 |
| Tool calls of a task | calls | 267.9 | 31 | 395 | 955 | 3717 | 53.4k | 3793 | derived | – | antigravity, claude, codex, grok, t3 |
| Turns of a task | turns | 11.4 | 1 | 16 | 34 | 157 | 4744 | 3793 | derived | – | antigravity, claude, codex, grok, t3 |
| Sub-agents of a task | agents | 0.72 | 0 | 0 | 2 | 15 | 160 | 3793 | derived | – | antigravity, claude, codex, grok, t3 |
| Files inspected by a task that inspected any | files | 58.4 | 5 | 97 | 177 | 1584 | 3446 | 834 | derived | 22% | claude, codex |
| Files changed by a task that changed any | files | 19.1 | 3 | 35 | 73 | 263 | 851 | 554 | derived | 14.6% | claude, codex |
| Packages changed by a task that changed any | packages | 2.39 | 1 | 5 | 7 | 14 | 44 | 554 | derived | 14.6% | claude, codex |
| Lines added and removed by a task that edited any | lines | 1249 | 106 | 1893 | 3565 | 14k | 134k | 512 | derived | 13.5% | claude, codex |
| Provider errors in a task | errors | 0.645 | 0 | 1 | 2 | 8 | 545 | 3793 | derived | – | antigravity, claude, codex, grok, t3 |
| Compactions in a task | compactions | 1.07 | 0 | 1 | 3 | 18 | 412 | 3793 | derived | – | antigravity, claude, codex, grok, t3 |
| Pull requests of a task | pull requests | 0.702 | 0 | 1 | 2 | 9 | 45 | 3793 | derived | – | antigravity, claude, codex, grok, t3 |
| Time a task was worked on | h | 0.603 | 0.118 | 1.14 | 2.53 | 9.58 | 54.5 | 3793 | derived | – | antigravity, claude, codex, grok, t3 |
| Time from a task’s first to its last activity | h | 2.01 | 0.156 | 3.04 | 9.21 | 35.4 | 367.9 | 3793 | derived | – | antigravity, claude, codex, grok, t3 |
| Files of a merged pull request | files | 45.4 | 8 | 65 | 146 | 731 | 7370 | 3068 | measured | 100% | github, t3 |
| Lines added and removed by a merged pull request | lines | 2789 | 215 | 2993 | 7696 | 55.7k | 692k | 3068 | measured | 100% | github, t3 |
| Time from opening to merging a pull request | h | 1.79 | 0.218 | 2.95 | 7.68 | 38.5 | 62.7 | 637 | measured | 20.8% | github, t3 |
| Pull requests whose last commit passed its checks | share | 94.7% | – | – | – | – | – | – | measured | 99.5% | t3, github |

- Tasks whose last turn completed: Only tasks of T3 Code say so.
- Files inspected by a task that inspected any: Files opened with a tool that names them; a shell pipeline shows only some.
- Files changed by a task that changed any: With an editing tool. Grok and Antigravity do not say which file.
- Packages changed by a task that changed any: A directory under packages, apps, services and the like, or the top-level one.
- Pull requests whose last commit passed its checks: Of those with a final outcome. Earlier failures of the same pull request are not kept.

### Tasks by size

Basis: derived. Window: 30d. Sources: antigravity, claude, codex, grok, t3.

| Size | Requests | Tasks | Share of all tokens | Median tool calls | Median files changed, where any | Median sub-agents | Median active hours |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| small | up to 25 requests | 1680 | 1.09% | 7 | 1 | 0 | 0.0225 |
| medium | up to 150 requests | 1508 | 13.6% | 69 | 1 | 0 | 0.225 |
| large | up to 600 requests | 398 | 17.6% | 354 | 6 | 0 | 1.04 |
| very large | more | 207 | 67.7% | 1791 | 17 | 1 | 3.95 |

### Pull requests by state and checks

Basis: measured. Window: 30d. Sources: t3, github.

| State | Checks | Pull requests |
| --- | --- | ---: |
| closed | failing | 30 |
| closed | passing | 53 |
| closed | unknown | 6 |
| merged | failing | 131 |
| merged | passing | 2931 |
| merged | pending | 2 |
| merged | unknown | 4 |
| open | failing | 6 |
| open | passing | 22 |
| unknown | unknown | 3 |

## Homelab

| Metric | Unit | Value or mean | Median | p90 | p95 | p99 | Max | Samples | Basis | Coverage | Sources |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| CPU of machine-2 | % | 5.8 | 1.09 | 18 | 27.8 | 53.9 | 94.2 | 153.4 h | measured | – | beszel |
| Memory of machine-2 | % | 29.4 | 29.9 | 43.1 | 48.4 | 54.8 | 66 | 153.4 h | measured | – | beszel |
| I/O pressure of machine-2 | % of time some task waited | 0.325 | 0.03 | 0.45 | 0.95 | 3.79 | 49 | 183.2 h | measured | – | sysstat |
| CPU of machine-3 | % | 6.22 | 2.49 | 15.6 | 24.2 | 53.4 | 96.9 | 627.4 h | measured | – | beszel |
| Memory of machine-3 | % | 20.7 | 18.5 | 30.5 | 32.3 | 38.2 | 50.2 | 627.4 h | measured | – | beszel |
| I/O pressure of machine-3 | % of time some task waited | 0.395 | 0.04 | 0.44 | 0.93 | 6.16 | 95.3 | 224.3 h | measured | – | sysstat |
| CPU of machine-4 | % | 13.8 | 12.2 | 23.9 | 29 | 42.7 | 42.7 | 637.4 h | measured | – | beszel |
| Memory of machine-4 | % | 68.6 | 68.5 | 75.3 | 76.5 | 78.6 | 80.2 | 637.4 h | measured | – | beszel |
| I/O pressure of machine-4 | % of time some task waited | – | – | – | – | – | – | – | unavailable | – | sysstat |
| CPU of machine-5 | % | 10.5 | 6.36 | 21.9 | 33.8 | 50.5 | 85.6 | 618.4 h | measured | – | beszel |
| Memory of machine-5 | % | 23.7 | 21.2 | 38.5 | 49.3 | 79.9 | 88 | 618.4 h | measured | – | beszel |
| I/O pressure of machine-5 | % of time some task waited | 8.05 | 1.17 | 23.1 | 46.8 | 98.5 | 100 | 222.7 h | measured | – | sysstat |
| CPU of machine-6 | % | 12.6 | 7.42 | 29.9 | 38.2 | 55.2 | 84.8 | 613 h | measured | – | beszel |
| Memory of machine-6 | % | 27.3 | 25.5 | 51.8 | 58.3 | 70.3 | 75.5 | 613 h | measured | – | beszel |
| I/O pressure of machine-6 | % of time some task waited | 2.98 | 0.58 | 6.56 | 13.1 | 47.2 | 76 | 223.5 h | measured | – | sysstat |

### Resources of each machine

Basis: measured. Window: 30d. Sources: beszel, sysstat.

| Machine | Resource | Unit | Mean | Median | p95 | p99 | Max | Samples | Coverage |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| machine-2 | CPU | % | 5.8 | 1.09 | 27.8 | 53.9 | 94.2 | 429 | 21.3% |
| machine-2 | Memory | % | 29.4 | 29.9 | 48.4 | 54.8 | 66 | 429 | 21.3% |
| machine-2 | Swap used | GiB | 1.58 | 0.99 | 3.11 | 3.32 | 3.89 | 409 | 15.8% |
| machine-2 | Disk used | % | 16.4 | 11.2 | 57.6 | 59.2 | 59.3 | 429 | 21.3% |
| machine-2 | Disk read | B/s | 3.33M | 33k | 7.77M | 77.8M | 238M | 429 | 21.3% |
| machine-2 | Disk write | B/s | 2.67M | 578k | 15.5M | 40.1M | 70.3M | 429 | 21.3% |
| machine-2 | Network sent | B/s | 16.2k | 3320 | 82.1k | 118k | 248k | 429 | 21.3% |
| machine-2 | Network received | B/s | 120k | 14.4k | 424k | 2.44M | 12.3M | 429 | 21.3% |
| machine-2 | Hottest sensor | °C | 31 | 30.5 | 40.5 | 44.6 | 47.5 | 429 | 21.3% |
| machine-2 | Load average | processes | 0.843 | 0.14 | 3.97 | 6.39 | 9.18 | 429 | 21.3% |
| machine-2 | CPU pressure | % of time some task waited | 2.24 | 0.42 | 9.93 | 22.4 | 51.3 | 1101 | 25.4% |
| machine-2 | Memory pressure | % of time some task waited | 0.487 | 0 | 0.23 | 26.6 | 66.2 | 1101 | 25.4% |
| machine-2 | I/O pressure | % of time some task waited | 0.325 | 0.03 | 0.95 | 3.79 | 49 | 1101 | 25.4% |
| machine-3 | CPU | % | 6.22 | 2.49 | 24.2 | 53.4 | 96.9 | 489 | 87.1% |
| machine-3 | Memory | % | 20.7 | 18.5 | 32.3 | 38.2 | 50.2 | 489 | 87.1% |
| machine-3 | Swap used | GiB | 1.31 | 0.79 | 3.58 | 5.97 | 5.97 | 445 | 60.8% |
| machine-3 | Disk used | % | 67.8 | 70.8 | 92.5 | 100 | 100 | 489 | 87.1% |
| machine-3 | Disk read | B/s | 4.92M | 210k | 24.5M | 134M | 241M | 489 | 87.1% |
| machine-3 | Disk write | B/s | 2.33M | 1.35M | 6.41M | 12.3M | 47.1M | 489 | 87.1% |
| machine-3 | Network sent | B/s | 34.4k | 6663 | 113k | 229k | 2.81M | 489 | 87.1% |
| machine-3 | Network received | B/s | 141k | 34.5k | 438k | 1.92M | 21.6M | 489 | 87.1% |
| machine-3 | Hottest sensor | °C | 37.3 | 37.6 | 43.2 | 45.3 | 50.3 | 489 | 87.1% |
| machine-3 | Load average | processes | 2.42 | 0.38 | 6.29 | 73.4 | 73.4 | 489 | 87.1% |
| machine-3 | CPU pressure | % of time some task waited | 3.4 | 0.8 | 15.5 | 47.3 | 86.5 | 1346 | 31.2% |
| machine-3 | Memory pressure | % of time some task waited | 0.3 | 0 | 0.09 | 0.75 | 92.3 | 1346 | 31.2% |
| machine-3 | I/O pressure | % of time some task waited | 0.395 | 0.04 | 0.93 | 6.16 | 95.3 | 1346 | 31.2% |
| machine-4 | CPU | % | 13.8 | 12.2 | 29 | 42.7 | 42.7 | 491 | 88.5% |
| machine-4 | Memory | % | 68.6 | 68.5 | 76.5 | 78.6 | 80.2 | 491 | 88.5% |
| machine-4 | Swap used | GiB | 3.61 | 2.57 | 8.13 | 11.1 | 11.1 | 455 | 71.9% |
| machine-4 | Disk used | % | 70 | 67.7 | 84.2 | 86 | 86 | 491 | 88.5% |
| machine-4 | Disk read | B/s | 9.26M | 7.29M | 21.8M | 27.9M | 135M | 491 | 88.5% |
| machine-4 | Disk write | B/s | 2.78M | 1.85M | 7.66M | 23.9M | 23.9M | 491 | 88.5% |
| machine-4 | Network sent | B/s | 243k | 58.7k | 1.18M | 1.55M | 9.15M | 491 | 88.5% |
| machine-4 | Network received | B/s | 385k | 185k | 1.22M | 2.18M | 5.99M | 491 | 88.5% |
| machine-4 | Hottest sensor | °C | 52.9 | 51.8 | 60.1 | 63.5 | 71.5 | 491 | 88.5% |
| machine-4 | Load average | processes | 2.83 | 2.13 | 7.37 | 21.9 | 21.9 | 491 | 88.5% |
| machine-5 | CPU | % | 10.5 | 6.36 | 33.8 | 50.5 | 85.6 | 474 | 85.9% |
| machine-5 | Memory | % | 23.7 | 21.2 | 49.3 | 79.9 | 88 | 474 | 85.9% |
| machine-5 | Swap used | GiB | 2.31 | 2.37 | 4.07 | 8.18 | 16.5 | 392 | 75.2% |
| machine-5 | Disk used | % | 57.1 | 51.4 | 93.9 | 97.4 | 97.8 | 474 | 85.9% |
| machine-5 | Disk read | B/s | 37M | 3.22M | 153M | 431M | 974M | 473 | 85.9% |
| machine-5 | Disk write | B/s | 5.81M | 3.79M | 16.4M | 28.6M | 52.7M | 473 | 85.9% |
| machine-5 | Network sent | B/s | 160k | 74.2k | 529k | 1.93M | 6.07M | 473 | 85.9% |
| machine-5 | Network received | B/s | 288k | 154k | 802k | 2.72M | 9.24M | 473 | 85.9% |
| machine-5 | Hottest sensor | °C | 69.7 | 68.3 | 87.8 | 91.5 | 91.5 | 474 | 85.9% |
| machine-5 | Load average | processes | 22.9 | 3.48 | 38.4 | 478.6 | 1145 | 474 | 85.9% |
| machine-5 | CPU pressure | % of time some task waited | 7.96 | 2.15 | 40.7 | 63.4 | 71.7 | 1336 | 30.9% |
| machine-5 | Memory pressure | % of time some task waited | 2.26 | 0.01 | 17.6 | 45.9 | 87.2 | 1336 | 30.9% |
| machine-5 | I/O pressure | % of time some task waited | 8.05 | 1.17 | 46.8 | 98.5 | 100 | 1336 | 30.9% |
| machine-5 | GPU | % | 0 | 0 | 0 | 0 | 0 | 55 | 0.127% |
| machine-5 | GPU memory | % | 0.0889 | 0.0889 | 0.0889 | 0.0889 | 0.0889 | 55 | 0.127% |
| machine-5 | GPU power | W | 0.0138 | 0.01 | 0.02 | 0.03 | 0.03 | 55 | 0.127% |
| machine-6 | CPU | % | 12.6 | 7.42 | 38.2 | 55.2 | 84.8 | 485 | 85.1% |
| machine-6 | Memory | % | 27.3 | 25.5 | 58.3 | 70.3 | 75.5 | 485 | 85.1% |
| machine-6 | Swap used | GiB | 4.1 | 4.02 | 8.9 | 11.2 | 11.2 | 465 | 78.1% |
| machine-6 | Disk used | % | 41.7 | 45.7 | 71 | 80 | 80 | 485 | 85.1% |
| machine-6 | Disk read | B/s | 49.6M | 6.05M | 194M | 817M | 817M | 483 | 85.1% |
| machine-6 | Disk write | B/s | 6.37M | 4.15M | 20.2M | 30.2M | 68.4M | 483 | 85.1% |
| machine-6 | Network sent | B/s | 78.9k | 51.8k | 268k | 320k | 1.21M | 483 | 85.1% |
| machine-6 | Network received | B/s | 325k | 127k | 1.29M | 2.11M | 12M | 483 | 85.1% |
| machine-6 | Hottest sensor | °C | 68.2 | 66.5 | 87.7 | 90.3 | 90.3 | 485 | 85.1% |
| machine-6 | Load average | processes | 20.8 | 4.75 | 105.9 | 330.3 | 330.3 | 485 | 85.1% |
| machine-6 | CPU pressure | % of time some task waited | 5.24 | 2.59 | 20.3 | 39.7 | 52.6 | 1341 | 31% |
| machine-6 | Memory pressure | % of time some task waited | 1.19 | 0.05 | 4.29 | 21.7 | 69.7 | 1341 | 31% |
| machine-6 | I/O pressure | % of time some task waited | 2.98 | 0.58 | 13.1 | 47.2 | 76 | 1341 | 31% |
| machine-6 | GPU | % | 0 | 0 | 0 | 0 | 0 | 64 | 0.148% |
| machine-6 | GPU memory | % | 0.0889 | 0.0889 | 0.0889 | 0.0889 | 0.0889 | 64 | 0.148% |
| machine-6 | GPU power | W | 0.0123 | 0.01 | 0.02 | 0.03 | 0.03 | 64 | 0.148% |

Time-weighted over averages of 1 minute to 8 hours: the older the sample, the longer it is and the more it hides of a peak. A resource without a row has no samples.

### Resources against the work on the same machine

Basis: derived. Window: 30d. Sources: beszel, sysstat.

| Machine | Resource | With active agents | With requests | With builds and tests | Samples |
| --- | --- | ---: | ---: | ---: | ---: |
| machine-2 | CPU | 0.49 | 0.243 | 0.521 | 429 |
| machine-2 | Memory | 0.533 | 0.316 | 0.526 | 429 |
| machine-2 | Load average | 0.554 | 0.346 | 0.472 | 429 |
| machine-2 | Hottest sensor | 0.611 | 0.445 | 0.429 | 429 |
| machine-2 | CPU pressure | 0.508 | 0.335 | 0.328 | 1101 |
| machine-2 | Memory pressure | 0.123 | 0.0345 | 0.252 | 1101 |
| machine-2 | I/O pressure | 0.153 | 0.0965 | 0.268 | 1101 |
| machine-3 | CPU | 0.566 | 0.315 | 0.389 | 489 |
| machine-3 | Memory | 0.467 | 0.212 | 0.358 | 489 |
| machine-3 | Load average | 0.284 | 0.13 | 0.313 | 489 |
| machine-3 | Hottest sensor | 0.335 | 0.148 | 0.223 | 489 |
| machine-3 | CPU pressure | 0.489 | 0.312 | 0.295 | 1346 |
| machine-3 | Memory pressure | 0.0491 | 0.00388 | 0.0893 | 1346 |
| machine-3 | I/O pressure | 0.0672 | 0.00957 | 0.113 | 1346 |
| machine-4 | CPU | 0.16 | 0.11 | 0.272 | 491 |
| machine-4 | Memory | 0.121 | 0.113 | 0.0035 | 491 |
| machine-4 | Load average | 0.041 | -0.0253 | 0.269 | 491 |
| machine-4 | Hottest sensor | 0.172 | 0.136 | 0.0655 | 491 |
| machine-5 | CPU | 0.682 | 0.563 | 0.476 | 474 |
| machine-5 | Memory | 0.692 | 0.546 | 0.317 | 474 |
| machine-5 | Load average | 0.533 | 0.449 | 0.206 | 474 |
| machine-5 | Hottest sensor | 0.669 | 0.596 | 0.387 | 474 |
| machine-5 | CPU pressure | 0.578 | 0.424 | 0.523 | 1336 |
| machine-5 | Memory pressure | 0.365 | 0.198 | 0.118 | 1336 |
| machine-5 | I/O pressure | 0.538 | 0.343 | 0.22 | 1336 |
| machine-6 | CPU | 0.672 | 0.546 | 0.613 | 485 |
| machine-6 | Memory | 0.664 | 0.457 | 0.582 | 485 |
| machine-6 | Load average | 0.4 | 0.397 | 0.303 | 485 |
| machine-6 | Hottest sensor | 0.429 | 0.393 | 0.304 | 485 |
| machine-6 | CPU pressure | 0.46 | 0.416 | 0.498 | 1341 |
| machine-6 | Memory pressure | 0.154 | 0.0694 | 0.16 | 1341 |
| machine-6 | I/O pressure | 0.348 | 0.18 | 0.251 | 1341 |

Pearson’s r from -1 to 1. It shows what moves together, not what causes it.

### Resources by the number of active agents

Basis: derived. Window: 30d. Sources: beszel, sysstat.

| Machine | Agents, at least | Hours | CPU (%) | Memory (%) | Load | CPU pressure (%) | Memory pressure (%) | I/O pressure (%) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| machine-2 | 0 | 306.9 | 4.49 | 28.7 | 0.685 | 1.37 | 0.322 | 0.218 |
| machine-2 | 1 | 29.5 | 36.3 | 45 | 4.51 | 8.23 | 1.63 | 1.05 |
| machine-2 | 3 | 0.0667 | 4.73 | 29 | 1.55 | – | – | – |
| machine-2 | 6 | 0.167 | – | – | – | 5.4 | 0.03 | 1.32 |
| machine-3 | 0 | 681.8 | 4.22 | 19.8 | 1.95 | 1.26 | 0.0959 | 0.138 |
| machine-3 | 1 | 142 | 16 | 24.7 | 3.57 | 4.52 | 0.7 | 0.843 |
| machine-3 | 3 | 25.4 | 45.5 | 38.7 | 17.9 | 13 | 0.0559 | 0.307 |
| machine-3 | 6 | 2.5 | – | – | – | 28.6 | 0.0599 | 0.601 |
| machine-4 | 0 | 631.2 | 13.8 | 68.6 | 2.83 | – | – | – |
| machine-4 | 1 | 6.18 | 14.2 | 65.2 | 2.37 | – | – | – |
| machine-5 | 0 | 428.2 | 7.15 | 18.5 | 4.45 | 1.84 | 0.109 | 1.03 |
| machine-5 | 1 | 203 | 9.97 | 22.1 | 7.82 | 5.1 | 0.781 | 2.25 |
| machine-5 | 3 | 112.4 | 17.7 | 35.5 | 65.5 | 9.74 | 2.74 | 9.64 |
| machine-5 | 6 | 45 | 12 | 40.1 | 64.8 | 9.32 | 4.18 | 12.8 |
| machine-5 | 10 | 32.7 | 44 | 55.4 | 224.2 | 18.7 | 3.65 | 23.5 |
| machine-5 | 15 | 19 | 48.7 | 74.9 | 268 | 29.9 | 17 | 43.1 |
| machine-5 | 25 | 0.832 | – | – | – | 57.4 | 8.56 | 25.3 |
| machine-6 | 0 | 433.7 | 7.26 | 24.6 | 13 | 1.75 | 0.0665 | 1.31 |
| machine-6 | 1 | 169.8 | 11.4 | 23.2 | 6.97 | 4.15 | 0.921 | 1.61 |
| machine-6 | 3 | 141.3 | 19.4 | 32.1 | 49.7 | 7.59 | 3.16 | 3.83 |
| machine-6 | 6 | 65.2 | 32.4 | 39.8 | 39.1 | 10.9 | 1.93 | 6.43 |
| machine-6 | 10 | 22.2 | 51.7 | 54 | 40.7 | 13.2 | 2.11 | 9.64 |
| machine-6 | 15 | 4 | 72.8 | 60 | 59.1 | 15.8 | 2.65 | 17.3 |
| machine-6 | 25 | 0.5 | – | – | – | 9.05 | 0.623 | 2.72 |

Hours add up those of both sources, which overlap.

### Builds and tests on each machine

Basis: derived. Window: 30d. Sources: claude, codex, grok, antigravity, t3.

| Machine | Hours with any | Share of it with several | Mean while any | p95 while any | Max |
| --- | ---: | ---: | ---: | ---: | ---: |
| machine-2 | 3.72 | 0.483% | 1 | 1 | 2 |
| machine-3 | 32.3 | 22.3% | 1.39 | 3 | 13 |
| machine-4 | 4.9 | 4.46% | 1.05 | 1 | 3 |
| machine-5 | 90.8 | 30.1% | 1.52 | 4 | 13 |
| machine-6 | 108 | 37.5% | 1.75 | 4 | 36 |

### Times tasks waited for the disk

Basis: derived. Window: 30d. Sources: beszel, sysstat.

| Machine | Hours at 30% or more | Highest (%) | Share of it with memory pressure over 10% | Active agents then | Active agents otherwise | Disk read then (B/s) | Disk read otherwise (B/s) | Memory then (%) | Agents it takes, at least | Points to |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| machine-2 | 0.5 | 49 | 66.7% | 0.572 | 0.23 | 47.9M | 3.13M | 52.4 | – | short memory: files are dropped and read again |
| machine-3 | 0.499 | 95.3 | 100% | 1.93 | 1 | – | 4.92M | – | – | short memory: files are dropped and read again |
| machine-5 | 18 | 100 | 58.3% | 12.3 | 3.45 | 301M | 32.2M | 70.9 | 6 | short memory: files are dropped and read again |
| machine-6 | 4.84 | 76 | 17.2% | 7.98 | 2.97 | 91.5M | 48.8M | 47.2 | – | reads, with memory to spare |

Pressure is the share of the time some task waited. “Agents it takes” is the fewest at once with which the mean I/O pressure is 20% or more. The cause follows from what was high at the same time; it is not proof.

## Costs and limits

| Metric | Unit | Value or mean | Median | p90 | p95 | p99 | Max | Samples | Basis | Coverage | Sources |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Cost of the window at API list prices | USD | 54k | – | – | – | – | – | – | estimated | 99% | antigravity, claude, codex, grok, list prices |
| Cost at API list prices at this rate in 30 days | USD/30 days | 54k | – | – | – | – | – | – | estimated | 99% | antigravity, claude, codex, grok, list prices |
| Cost of a completed task at list prices | USD | 18.4 | 1.59 | 23.8 | 52.7 | 310.4 | 3460 | 2394 | estimated | 99% | antigravity, claude, codex, grok, list prices |
| Pull requests of agents merged | pull requests | 3068 | – | – | – | – | – | – | measured | – | t3, claude, github |
| Cost of a merged pull request at list prices | USD | 14.6 | – | – | – | – | – | – | estimated | 99% | antigravity, claude, codex, grok, list prices |
| All cost for each merged pull request at list prices | USD | 17.6 | – | – | – | – | – | – | estimated | 99% | antigravity, claude, codex, grok, list prices |
| Requests or turns refused by a rate limit or quota | refusals | 1722 | – | – | – | – | – | – | measured | – | claude, t3 |
| Time an account was over its limit | h | 412.2 | – | – | – | – | – | – | derived | 40.3% | claude, codex, t3 |
| Subscriptions actually paid in a month | USD/month | 1500 | – | – | – | – | – | – | estimated | – | assumptions |

- Cost of the window at API list prices: What the tokens would cost through the APIs today, not what was paid.
- Cost of a completed task at list prices: Its requests within the window, sub-agents included.
- Cost of a merged pull request at list prices: All of the tasks that merged one, divided by the pull requests they merged.
- All cost for each merged pull request at list prices: Work that led to none is in it.
- Time an account was over its limit: Of every provider together, overlaps counted once. Other accounts may have carried on: an upper bound of the downtime.
- Subscriptions actually paid in a month: No history records it. Set subscriptions, or monthlySubscriptionUsd, in the assumptions.

### List-price cost by provider and model

Basis: estimated. Window: 30d. Sources: antigravity, claude, codex, grok, list prices.

| Provider | Model | Tokens | Cost (USD) | Share of cost |
| --- | --- | ---: | ---: | ---: |
| codex | gpt-6.3-astra | 31.8B | 18.3k | 34% |
| claude | claude-opus-5-6 | 16.6B | 7579 | 14% |
| claude | claude-opus-5-5 | 18.8B | 6550 | 12.1% |
| antigravity | gemini-4-neon | 16.9B | 5049 | 9.35% |
| codex | gpt-6-astra | 2.47B | 3261 | 6.04% |
| grok | grok-4.7-build-fast | 2.83B | 3225 | 5.97% |
| claude | claude-sonnet-5-5 | 13.2B | 2979 | 5.52% |
| codex | gpt-6.2-astra | 3.14B | 1789 | 3.31% |
| antigravity | gemini-pro-orchestrator-neon | 3.69B | 1536 | 2.84% |
| claude | claude-fable-5-2 | 1.86B | 1112 | 2.06% |
| antigravity | gemini-4-hydrogen-orchestrator | 5.92B | 1054 | 1.95% |
| grok | grok-4.7-build | 1.58B | 1045 | 1.94% |
| codex | gpt-6.2-sol | 1.8B | 310.1 | 0.574% |
| claude | claude-sonnet-5-6 | 240M | 54.9 | 0.102% |
| antigravity | claude-sonnet-5-5-high | 104M | 45.2 | 0.0837% |
| antigravity | claude-opus-5-5-high | 53.6M | 23.7 | 0.0439% |
| codex | gpt-6.1-sol | 81M | 14.1 | 0.0261% |
| antigravity | gemini-4-carbon | 21.7M | 8.26 | 0.0153% |
| grok | grok-4.6-build | 7.76M | 5.26 | 0.00975% |
| claude | claude-sonnet-4-6 | 1.05M | 2.17 | 0.00402% |
| claude | claude-haiku-5-5 | 18.6M | 1.66 | 0.00308% |
| antigravity | gemini-4-hydrogen | 4.02M | 1.27 | 0.00236% |
| antigravity | gemini-4-hydrogen-tiered-high | 1.61M | 0.839 | 0.00155% |
| codex | gpt-6.1-terra | 1.11M | 0.47 | 0.000871% |
| antigravity | claude-opus-5-5-low | 193k | 0.331 | 0.000614% |
| antigravity | claude-sonnet-5-5-low | 109k | 0.0771 | 0.000143% |
| antigravity | claude-opus-5-5-medium | 26k | 0.066 | 0.000122% |
| antigravity | gemini-3.8-flash | 26.5k | 0.0205 | 0.0000379% |
| codex | gpt-6-luna | 365k | 0.00763 | 0.0000141% |
| grok | grok-4.6 | 0 | 0 | 0% |
| grok | grok-4.7 | 0 | 0 | 0% |
| antigravity | gemini-4-helium | 106k | – | – |
| antigravity | gemini-flash-worker-agy | 1.02B | – | – |
| antigravity | unknown | 260M | – | – |

A blank cost: no list price is known for the name.

### Rate limits by provider

Basis: derived. Window: 30d. Sources: claude, codex, t3.

| Provider | Refusals in the client’s history | Refused turns in T3 Code | Usage windows seen full | Hours over a limit, at most | Share of these with a known end |
| --- | ---: | ---: | ---: | ---: | ---: |
| antigravity | 0 | 107 | 0 | 69.6 | 5.61% |
| claude | 685 | 606 | 0 | 290.1 | 53.1% |
| codex | 0 | 312 | 4 | 379 | 1.27% |
| grok | 0 | 6 | 0 | – | 0% |
| other | 0 | 6 | 0 | – | 0% |

A refusal can be in a client’s history and in T3 Code. Hours run from a refusal, or from the first sight of a full window, to the reset that was named, overlaps counted once. Other accounts may have carried on. Blank where nothing named an end. Claude records refusals; Codex refusals and full windows; Grok and Antigravity are known through T3 Code.

### Cost figures for one unit

Basis: estimated. Window: 30d. Sources: assumptions.

| Hardware | Share of work served | Price (USD) | Electricity (USD/month) | Months against subscriptions | Months against list price |
| --- | ---: | ---: | ---: | ---: | ---: |
| RTX 5090 | 25% | 6900 | 37.8 | 20.5 | 0.513 |
| RTX 5090 | 50% | 6900 | 37.8 | 9.69 | 0.256 |
| RTX 5090 | 100% | 6900 | 37.8 | 4.72 | 0.128 |
| RTX PRO 6000 Blackwell Workstation | 25% | 17k | 39.4 | 50.7 | 1.26 |
| RTX PRO 6000 Blackwell Workstation | 50% | 17k | 39.4 | 23.9 | 0.631 |
| RTX PRO 6000 Blackwell Workstation | 100% | 17k | 39.4 | 11.6 | 0.315 |
| RTX PRO 6000 Blackwell Max-Q | 25% | – | 19.7 | – | – |
| RTX PRO 6000 Blackwell Max-Q | 50% | – | 19.7 | – | – |
| RTX PRO 6000 Blackwell Max-Q | 100% | – | 19.7 | – | – |
| RTX PRO 6000 Blackwell Server | 25% | – | 39.4 | – | – |
| RTX PRO 6000 Blackwell Server | 50% | – | 39.4 | – | – |
| RTX PRO 6000 Blackwell Server | 100% | – | 39.4 | – | – |
| DGX Spark | 25% | – | 15.8 | – | – |
| DGX Spark | 50% | – | 15.8 | – | – |
| DGX Spark | 100% | – | 15.8 | – | – |

Needs priceUsd of the hardware, electricityUsdPerKwh and, for the first of the two, subscriptions or monthlySubscriptionUsd in the assumptions. Blank where a price is not in the assumptions, or where the difference is not above zero. Only the subscription column is a charge, and it ends only with the subscription. It says nothing about whether the local model does the work as well.

## Capacity for local inference

### Demand to plan for, 25% headroom included

Basis: estimated. Window: 30d. Sources: antigravity, claude, codex, grok, assumptions.

| Demand | Unit | 1× | 2× | 5× | 10× |
| --- | --- | ---: | ---: | ---: | ---: |
| Simultaneous requests, p99 of the time | requests | 23.4 | 46.8 | 116.9 | 233.8 |
| Simultaneous requests, most | requests | 63.7 | 127.3 | 318.3 | 636.5 |
| Context and output in flight, p99 of the time | tokens | 4.31M | 8.63M | 21.6M | 43.1M |
| Contexts of all active agents, p99 of the time | tokens | 9.16M | 18.3M | 45.8M | 91.6M |
| Output, p95 of busy minutes | tokens/s | 1118 | 2237 | 5592 | 11.2k |
| Uncached input, p95 of busy minutes | tokens/s | 8425 | 16.8k | 42.1k | 84.2k |
| Context of one request, p95 | tokens | 351k | 351k | 351k | 351k |

Growth is linear: that many times the same work at the same hours. Simultaneous requests are scaled up for those whose time is unknown.

### KV cache of one token and of one request

Basis: estimated. Window: 30d. Sources: model configurations, published engine logs.

| Model | KV precision | By the formula (bytes/token) | Of it for drafts | In an engine’s log (bytes/token) | Planned with (bytes/token) | Fixed for each request (MiB) | 32K context (GiB) | 64K context (GiB) | 128K context (GiB) | 256K context (GiB) | 512K context (GiB) | 1M context (GiB) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Muse-Glimmer-1.5-30B | NVFP4 | 3744 | 0 | 4618 | 4618 | 79 | 0.218 | 0.359 | 0.641 | 1.2 | 2.33 | 4.59 |
| Muse-Glimmer-1.5-30B | FP8 | 6656 | 0 | 7177 | 7177 | 79 | 0.296 | 0.515 | 0.953 | 1.83 | 3.58 | 7.09 |
| Muse-Glimmer-1.5-30B | BF16 | 13.3k | 0 | – | 16.4k | 118 | 0.616 | 1.12 | 2.12 | 4.12 | 8.13 | 16.2 |
| Qwen4-35B-A3B | NVFP4 | 6688 | 608 | – | 7966 | 60 | 0.302 | 0.545 | 1.03 | 2 | 3.95 | 7.84 |
| Qwen4-35B-A3B | FP8 | 11.6k | 1056 | 13.8k | 13.8k | 60 | 0.481 | 0.903 | 1.75 | 3.44 | 6.81 | 13.6 |
| Qwen4-35B-A3B | BF16 | 23.2k | 2112 | – | 27.7k | 60 | 0.903 | 1.75 | 3.44 | 6.81 | 13.6 | 27.1 |
| Qwen3.8-27B | 2 bytes | 65.5k | 0 | – | 65.5k | 0 | 2 | 4 | 8 | 16 | – | – |
| gpt-oss-20b | 2 bytes | 24.6k | 0 | – | 24.6k | 3 | 0.753 | 1.5 | 3 | – | – | – |
| gpt-oss-120b | 2 bytes | 36.9k | 0 | – | 36.9k | 4.5 | 1.13 | 2.25 | 4.5 | – | – | – |
| Qwen3-Coder-30B-A3B | 2 bytes | 98.3k | 0 | – | 98.3k | 0 | 3 | 6 | 12 | 24 | – | – |
| Qwen3-Coder-Next-80B-A3B | 2 bytes | 24.6k | 0 | – | 24.6k | 0 | 0.75 | 1.5 | 3 | 6 | – | – |
| Qwen3.5-35B-A3B | 2 bytes | 20.5k | 0 | – | 20.5k | 0 | 0.625 | 1.25 | 2.5 | 5 | – | – |
| Qwen3.6-27B | 2 bytes | 65.5k | 0 | – | 65.5k | 0 | 2 | 4 | 8 | 16 | – | – |
| GLM-4.5-Air | 2 bytes | 188k | 0 | – | 188k | 0 | 5.75 | 11.5 | 23 | – | – | – |
| Devstral-Small-2-24B | 2 bytes | 164k | 0 | – | 164k | 0 | 5 | 10 | 20 | 40 | – | – |

The formula: 2 × KV heads × head size × bytes for each value, over the layers that keep every token, with the index of sparse attention. Fixed parts are sliding windows, recurrent states and the drafter’s window. An engine’s log is its cache in bytes over the tokens it says it holds, as others published it; it includes padding and state checkpoints. The plan uses the larger, and applies the excess to precisions without a log. A blank length is beyond the model.

### What one GPU holds, by memory alone

Basis: estimated. Window: 30d. Sources: antigravity, claude, codex, grok, assumptions.

| Hardware | Model | Precision | KV precision | Longest context | Requests that fit it | Requests at once | Replicas 1×, requests in flight | Replicas 2×, requests in flight | Replicas 5×, requests in flight | Replicas 10×, requests in flight | Replicas 1×, all active agents cached |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| RTX 5090 | Muse-Glimmer-1.5-30B | NVFP4 | NVFP4 | 1.05M | 100% | 6 | 3 | 5 | 11 | 21 | 5 |
| RTX 5090 | Qwen4-35B-A3B | GGUF UD-IQ2_XXS | NVFP4 | 814k | 100% | 2 | 6 | 11 | 28 | 55 | 12 |
| RTX 5090 | Qwen3.8-27B | 4-bit | 2 bytes | 203k | 72.6% | 1 | 18 | 35 | 86 | 172 | 36 |
| RTX 5090 | gpt-oss-20b | MXFP4 | 2 bytes | 131k | 46% | 5 | 4 | 8 | 20 | 40 | 8 |
| RTX 5090 | Qwen3-Coder-30B-A3B | 4-bit | 2 bytes | 118k | 40.6% | 1 | 21 | 42 | 103 | 206 | 40 |
| RTX 5090 | Qwen3.5-35B-A3B | 4-bit | 2 bytes | 262k | 85.1% | 1 | 10 | 20 | 48 | 96 | 21 |
| RTX 5090 | Qwen3.6-27B | 4-bit | 2 bytes | 203k | 72.6% | 1 | 18 | 35 | 86 | 172 | 36 |
| RTX 5090 | Devstral-Small-2-24B | 4-bit | 2 bytes | 94.9k | 30.7% | 1 | 22 | 43 | 107 | 213 | 41 |
| RTX PRO 6000 Blackwell Workstation / Max-Q / Server | Muse-Glimmer-1.5-30B | BF16 | NVFP4 | 1.05M | 100% | 19 | 1 | 2 | 4 | 7 | 2 |
| RTX PRO 6000 Blackwell Workstation / Max-Q / Server | Qwen4-35B-A3B | FP8 | NVFP4 | 1.05M | 100% | 11 | 2 | 3 | 6 | 11 | 3 |
| RTX PRO 6000 Blackwell Workstation / Max-Q / Server | Qwen3.8-27B | BF16 | 2 bytes | 262k | 85.1% | 2 | 7 | 14 | 34 | 67 | 15 |
| RTX PRO 6000 Blackwell Workstation / Max-Q / Server | gpt-oss-20b | MXFP4 | 2 bytes | 131k | 46% | 24 | 1 | 2 | 5 | 9 | 2 |
| RTX PRO 6000 Blackwell Workstation / Max-Q / Server | gpt-oss-120b | MXFP4 | 2 bytes | 131k | 46% | 6 | 4 | 7 | 17 | 34 | 7 |
| RTX PRO 6000 Blackwell Workstation / Max-Q / Server | Qwen3-Coder-30B-A3B | BF16 | 2 bytes | 262k | 85.1% | 1 | 12 | 24 | 58 | 116 | 25 |
| RTX PRO 6000 Blackwell Workstation / Max-Q / Server | Qwen3-Coder-Next-80B-A3B | 8-bit | 2 bytes | 262k | 85.1% | 1 | 10 | 20 | 50 | 100 | 22 |
| RTX PRO 6000 Blackwell Workstation / Max-Q / Server | Qwen3.5-35B-A3B | BF16 | 2 bytes | 262k | 85.1% | 4 | 4 | 8 | 18 | 36 | 8 |
| RTX PRO 6000 Blackwell Workstation / Max-Q / Server | Qwen3.6-27B | BF16 | 2 bytes | 262k | 85.1% | 2 | 7 | 14 | 34 | 67 | 15 |
| RTX PRO 6000 Blackwell Workstation / Max-Q / Server | GLM-4.5-Air | 4-bit | 2 bytes | 131k | 46% | 1 | 18 | 36 | 89 | 177 | 35 |
| RTX PRO 6000 Blackwell Workstation / Max-Q / Server | Devstral-Small-2-24B | FP8 | 2 bytes | 393k | 97.2% | 1 | 11 | 21 | 52 | 103 | 22 |
| DGX Spark | Muse-Glimmer-1.5-30B | BF16 | NVFP4 | 1.05M | 100% | 30 | 1 | 1 | 3 | 5 | 1 |
| DGX Spark | Qwen4-35B-A3B | FP8 | NVFP4 | 1.05M | 100% | 18 | 1 | 2 | 4 | 7 | 2 |
| DGX Spark | Qwen3.8-27B | BF16 | 2 bytes | 262k | 85.1% | 3 | 5 | 9 | 23 | 45 | 10 |
| DGX Spark | gpt-oss-20b | MXFP4 | 2 bytes | 131k | 46% | 30 | 1 | 2 | 4 | 7 | 2 |
| DGX Spark | gpt-oss-120b | MXFP4 | 2 bytes | 131k | 46% | 9 | 3 | 5 | 11 | 21 | 4 |
| DGX Spark | Qwen3-Coder-30B-A3B | BF16 | 2 bytes | 262k | 85.1% | 2 | 8 | 15 | 38 | 75 | 16 |
| DGX Spark | Qwen3-Coder-Next-80B-A3B | 8-bit | 2 bytes | 262k | 85.1% | 4 | 4 | 7 | 17 | 34 | 8 |
| DGX Spark | Qwen3.5-35B-A3B | BF16 | 2 bytes | 262k | 85.1% | 7 | 2 | 4 | 10 | 20 | 5 |
| DGX Spark | Qwen3.6-27B | BF16 | 2 bytes | 262k | 85.1% | 3 | 5 | 9 | 23 | 45 | 10 |
| DGX Spark | GLM-4.5-Air | 4-bit | 2 bytes | 131k | 46% | 1 | 11 | 22 | 53 | 106 | 21 |
| DGX Spark | Devstral-Small-2-24B | FP8 | 2 bytes | 393k | 97.2% | 1 | 9 | 17 | 41 | 81 | 18 |

For each model the most precise variant that takes the planning context, or else the longest. Replicas are a lower bound: contexts are taken to fill each one without gaps. Whether a replica is fast enough only a benchmark shows. A longer request counts as compacted to the longest context.

### Replicas by measured throughput

Basis: estimated. Window: 30d. Sources: antigravity, claude, codex, grok, assumptions.

Unavailable: nothing was recorded.

Unavailable: no benchmark was imported. Nothing here is guessed from a data sheet.

### Slots needed on the busiest day

Basis: estimated. Window: 2026-12-22. Sources: antigravity, claude, codex, grok.

| Growth | Requests | Slots for 95% to wait at most 5 s |
| --- | ---: | ---: |
| 1 | 68k | 20 |
| 2 | 136k | 37 |
| 5 | 340k | 89 |
| 10 | 680k | 171 |

Recorded arrivals, first come first served, each request as long as it took in the cloud. Local hardware that is slower for each request needs more in proportion. Agents that wait would also ask later, so this is an upper bound.

### Waiting on the busiest day, today’s demand

Basis: estimated. Window: 2026-12-22. Sources: antigravity, claude, codex, grok.

| Slots | Share that waits | Median wait (s) | p95 wait (s) | Max wait (s) |
| --- | ---: | ---: | ---: | ---: |
| 1 | 100% | 368k | 696k | 744k |
| 2 | 100% | 157k | 307k | 329k |
| 4 | 95.9% | 58.9k | 120k | 129k |
| 8 | 88.4% | 15.5k | 32.5k | 35.2k |
| 16 | 50.6% | 0.251 | 326.3 | 399.7 |
| 32 | 0% | 0 | 0 | 0 |
| 64 | 0% | 0 | 0 | 0 |
| 128 | 0% | 0 | 0 | 0 |

### Fewest replicas that carry the recorded work

Basis: estimated. Window: 30d. Sources: antigravity, claude, codex, grok, assumptions.

| Hardware | Model | Precision | KV precision | Speeds | Load | Requests | Replicas | p95 queue (s) | Median first token (s) | p95 first token (s) | Median time per token (ms) | Share of prompt cached | Share recomputed after eviction | Output of a busy replica (tokens/s) | Uncached prompt of a busy replica (tokens/s) | Share of time busy | Share of cache used at most | Agents’ time against recorded | Share cut to the longest context | Longest prompt with a known speed |
| --- | --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| RTX 5090 | Muse-Glimmer-1.5-30B | NVFP4 | NVFP4 | published | busiest day, 2026-12-22 | 68k | 8 | 0 | 1.43 | 11.6 | 7.76 | 95.6% | 1.3% | 194.6 | 1400 | 62.6% | 100% | 1.03 | 0% | 1.05M |
| RTX 5090 | Muse-Glimmer-1.5-30B | NVFP4 | NVFP4 | published | last 7 days | 309k | 8 | 0 | 0.378 | 4.71 | 5.47 | 97% | 0.513% | 186.3 | 1269 | 23.9% | 100% | 0.913 | 0% | 1.05M |
| RTX 5090 | Muse-Glimmer-1.5-30B | NVFP4 | NVFP4 | published | 30d | 699k | 8 | 0 | 0.288 | 3.5 | 5.28 | 97.4% | 0.373% | 181.5 | 1242 | 11.1% | 100% | 0.9 | 0% | 1.05M |
| RTX PRO 6000 Blackwell Workstation | Muse-Glimmer-1.5-30B | NVFP4 | NVFP4 | published | busiest day, 2026-12-22 | 68k | 3 | 0 | 1.82 | 27.8 | 20 | 95.1% | 1.82% | 329.6 | 2648 | 81.9% | 100% | 1.4 | 0% | 557k |
| RTX PRO 6000 Blackwell Workstation | Muse-Glimmer-1.5-30B | NVFP4 | NVFP4 | published | last 7 days | 309k | 3 | 0 | 0.303 | 8.07 | 5.78 | 96.8% | 0.797% | 266.2 | 1982 | 44.6% | 100% | 1.03 | 0% | 557k |
| RTX PRO 6000 Blackwell Workstation | Muse-Glimmer-1.5-30B | NVFP4 | NVFP4 | published | 30d | 699k | 3 | 0 | 0.225 | 5.09 | 5.47 | 97.2% | 0.588% | 246.7 | 1825 | 21.8% | 100% | 0.963 | 0% | 557k |
| RTX PRO 6000 Blackwell Workstation | Qwen4-35B-A3B | NVFP4 | NVFP4 | published | busiest day, 2026-12-22 | 68k | 5 | 0 | 3.18 | 24.9 | 5.9 | 96.6% | 0.313% | 285.5 | 1593 | 67.7% | 100% | 1.05 | 0% | 8192 |
| RTX PRO 6000 Blackwell Workstation | Qwen4-35B-A3B | NVFP4 | NVFP4 | published | last 7 days | 309k | 4 | 0 | 0.81 | 25.9 | 4.06 | 97.2% | 0.322% | 252.4 | 1606 | 35.2% | 100% | 0.992 | 0% | 8192 |
| RTX PRO 6000 Blackwell Workstation | Qwen4-35B-A3B | NVFP4 | NVFP4 | published | 30d | 699k | 4 | 0 | 0.58 | 16.9 | 3.52 | 97.5% | 0.285% | 239.7 | 1580 | 16.8% | 100% | 0.943 | 0% | 8192 |
| DGX Spark | Muse-Glimmer-1.5-30B | NVFP4 | FP8 | published | busiest day, 2026-12-22 | 68k | more than 32 | 0 | 19.2 | 85.2 | 17.8 | 96.7% | 0.231% | 59.3 | 322.6 | 29.4% | 100% | 1.84 | 0% | 500k |
| DGX Spark | Muse-Glimmer-1.5-30B | NVFP4 | FP8 | published | last 7 days | 309k | more than 32 | 0 | 5.44 | 53 | 14.5 | 97.3% | 0.204% | 57.8 | 351.9 | 18.9% | 100% | 1.46 | 0% | 500k |
| DGX Spark | Muse-Glimmer-1.5-30B | NVFP4 | FP8 | published | 30d | 699k | more than 32 | 0 | 3.81 | 39.8 | 13 | 97.6% | 0.243% | 54.6 | 352.7 | 9.21% | 100% | 1.34 | 0% | 500k |
| RTX 5090 | Qwen4-35B-A3B | – | – | none: unavailable | – | – | – | – | – | – | – | – | – | – | – | – | – | – | – | – |
| RTX 5090 | Qwen3.8-27B | – | – | none: unavailable | – | – | – | – | – | – | – | – | – | – | – | – | – | – | – | – |
| RTX PRO 6000 Blackwell Workstation | Qwen3.8-27B | – | – | none: unavailable | – | – | – | – | – | – | – | – | – | – | – | – | – | – | – | – |
| RTX PRO 6000 Blackwell Max-Q | Muse-Glimmer-1.5-30B | – | – | none: unavailable | – | – | – | – | – | – | – | – | – | – | – | – | – | – | – | – |
| RTX PRO 6000 Blackwell Max-Q | Qwen4-35B-A3B | – | – | none: unavailable | – | – | – | – | – | – | – | – | – | – | – | – | – | – | – | – |
| RTX PRO 6000 Blackwell Max-Q | Qwen3.8-27B | – | – | none: unavailable | – | – | – | – | – | – | – | – | – | – | – | – | – | – | – | – |
| RTX PRO 6000 Blackwell Server | Muse-Glimmer-1.5-30B | – | – | none: unavailable | – | – | – | – | – | – | – | – | – | – | – | – | – | – | – | – |
| RTX PRO 6000 Blackwell Server | Qwen4-35B-A3B | – | – | none: unavailable | – | – | – | – | – | – | – | – | – | – | – | – | – | – | – | – |
| RTX PRO 6000 Blackwell Server | Qwen3.8-27B | – | – | none: unavailable | – | – | – | – | – | – | – | – | – | – | – | – | – | – | – | – |
| DGX Spark | Qwen4-35B-A3B | – | – | none: unavailable | – | – | – | – | – | – | – | – | – | – | – | – | – | – | – | – |
| DGX Spark | Qwen3.8-27B | – | – | none: unavailable | – | – | – | – | – | – | – | – | – | – | – | – | – | – | – | – |

A simulation, not a measurement. Enough replicas: 95% of requests queue at most 5 s and have their first token within 30 s, and the agents take at most 1.5 times their recorded time. Each session goes to the replica that would answer first, its cached prefix counted; the least recently used prefixes are evicted; a request starts only when its whole prompt and reply fit. “Published” speeds were measured by others, mostly on short prompts. Where an engine’s step was timed at long contexts too, decoding slows down with the context of all requests; elsewhere it does not, and the replicas are a lower bound. A model and hardware without a published speed at one and at several streams and for a cold prompt has no row of numbers.

### Replicas for the busiest day as the work grows or the hardware is slower

Basis: estimated. Window: 30d. Sources: antigravity, claude, codex, grok, assumptions.

| Hardware | Model | Precision | KV precision | Speeds | Replicas 1× | Replicas 2× | Replicas 5× | Replicas 10× | Replicas at half the speed |
| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| RTX 5090 | Muse-Glimmer-1.5-30B | NVFP4 | NVFP4 | published | 8 | 16 | – | – | 11 |
| RTX PRO 6000 Blackwell Workstation | Muse-Glimmer-1.5-30B | NVFP4 | NVFP4 | published | 3 | 7 | – | – | 7 |
| RTX PRO 6000 Blackwell Workstation | Qwen4-35B-A3B | NVFP4 | NVFP4 | published | 5 | 10 | – | – | 10 |
| DGX Spark | Muse-Glimmer-1.5-30B | NVFP4 | FP8 | published | – | – | – | – | – |

Copies of the same sessions, each 397 seconds later. Beyond 2× nothing is simulated. Blank where no number of replicas up to the most allowed meets the targets. The last column is today’s work on hardware half as fast as its speeds say.

### Cost figures for the replicas for the busiest day

Basis: estimated. Window: 30d. Sources: antigravity, claude, codex, grok, assumptions.

| Hardware | Model | Precision | KV precision | Speeds | Replicas | Hardware (USD) | Electricity (USD/month) | Subscriptions paid (USD/month) | Months to equal the price, with 25% of subscriptions ended | Months to equal the price, with 50% of subscriptions ended | Months to equal the price, with 100% of subscriptions ended | Unit price that takes 24 months, 25% (USD) | Unit price that takes 24 months, 50% (USD) | Unit price that takes 24 months, 100% (USD) |
| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| RTX 5090 | Muse-Glimmer-1.5-30B | NVFP4 | NVFP4 | published | 8 | 55.2k | 302.1 | 1500 | 756.7 | 123.2 | 46.1 | 218.8 | 1344 | 3594 |
| RTX PRO 6000 Blackwell Workstation | Muse-Glimmer-1.5-30B | NVFP4 | NVFP4 | published | 3 | 51k | 118.2 | 1500 | 198.6 | 80.7 | 36.9 | 2054 | 5054 | 11.1k |
| RTX PRO 6000 Blackwell Workstation | Qwen4-35B-A3B | NVFP4 | NVFP4 | published | 5 | 85k | 197 | 1500 | 477.5 | 153.7 | 65.2 | 854.4 | 2654 | 6254 |
| DGX Spark | Muse-Glimmer-1.5-30B | NVFP4 | FP8 | published | – | – | – | 1500 | – | – | – | – | – | – |

The columns are blank where the assumptions hold no subscriptions, priceUsd of the hardware or electricityUsdPerKwh. Months are blank as well when electricity costs more than the subscriptions ended. The machine around a GPU, repairs and resale are not in it.

### Speeds others published

Basis: published. Window: 30d. Sources: published.

| Hardware | Model | Precision | Workload | Requests at once | Prompt | Output (tokens/s) | Output is | Cold prompt (tokens/s) | Used | Source |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| RTX 5090 | Muse-Glimmer-1.5-30B | NVFP4 | code | 1 | – | 256.1 | while decoding | – | yes | https://github.com/mxfp0/Muse-Glimmer-1.5-30B-NVFP4-RTX-5090 |
| RTX 5090 | Muse-Glimmer-1.5-30B | NVFP4 | 512 tokens each | 4 | – | 817.7 | while decoding | – | yes | https://github.com/mxfp0/Muse-Glimmer-1.5-30B-NVFP4-RTX-5090 |
| RTX 5090 | Muse-Glimmer-1.5-30B | NVFP4 | tutorial, 173 for each stream | 8 | – | 1384 | while decoding | – | yes | https://github.com/mxfp0/Muse-Glimmer-1.5-30B-NVFP4-RTX-5090 |
| RTX 5090 | Muse-Glimmer-1.5-30B | NVFP4 | 512 in, 256 out | 64 | 512 | 1869 | end to end | – | yes | https://dev.to/runcrate/benchmarking-grpo-rl-qwen3-8b-muse-glimmer-15-30b-nvfp4-and-nemotron-labs-cascade-3-across-rtx-3kh2 |
| RTX 5090 | Muse-Glimmer-1.5-30B | NVFP4 | 4,096 in, 512 out | 32 | 4096 | 666.9 | end to end | – | yes | https://dev.to/runcrate/benchmarking-grpo-rl-qwen3-8b-muse-glimmer-15-30b-nvfp4-and-nemotron-labs-cascade-3-across-rtx-3kh2 |
| RTX 5090 | Muse-Glimmer-1.5-30B | NVFP4 | 4,096 in, 512 out | 64 | 4096 | 597.7 | end to end | – | yes | https://dev.to/runcrate/benchmarking-grpo-rl-qwen3-8b-muse-glimmer-15-30b-nvfp4-and-nemotron-labs-cascade-3-across-rtx-3kh2 |
| RTX 5090 | Muse-Glimmer-1.5-30B | NVFP4 | cold prompt | 1 | 4096 | – | – | 12k | yes | https://github.com/mxfp0/Muse-Glimmer-1.5-30B-NVFP4-RTX-5090 |
| RTX 5090 | Muse-Glimmer-1.5-30B | NVFP4 | cold prompt | 1 | 32.8k | – | – | 11.3k | yes | https://github.com/mxfp0/Muse-Glimmer-1.5-30B-NVFP4-RTX-5090 |
| RTX 5090 | Muse-Glimmer-1.5-30B | NVFP4 | cold prompt | 1 | 262k | – | – | 6818 | yes | https://github.com/mxfp0/Muse-Glimmer-1.5-30B-NVFP4-RTX-5090 |
| RTX 5090 | Muse-Glimmer-1.5-30B | NVFP4 | cold prompt | 1 | 1.05M | – | – | 2972 | yes | https://github.com/mxfp0/Muse-Glimmer-1.5-30B-NVFP4-RTX-5090 |
| RTX PRO 6000 Blackwell Workstation | Muse-Glimmer-1.5-30B | NVFP4 | reasoning | 1 | – | 342.7 | while decoding | – | yes | https://github.com/SSHdotCodes/muse-glimmer-1.5-sm120 |
| RTX PRO 6000 Blackwell Workstation | Muse-Glimmer-1.5-30B | NVFP4 | code, greedy | 1 | – | 272.9 | while decoding | – | yes | https://github.com/SSHdotCodes/muse-glimmer-1.5-sm120 |
| RTX PRO 6000 Blackwell Workstation | Muse-Glimmer-1.5-30B | NVFP4 | reasoning | 64 | – | 4806 | while decoding | – | yes | https://github.com/SSHdotCodes/muse-glimmer-1.5-sm120 |
| RTX PRO 6000 Blackwell Workstation | Muse-Glimmer-1.5-30B | NVFP4 | 512 in, 256 out | 64 | 512 | 3353 | end to end | – | yes | https://dev.to/runcrate/benchmarking-grpo-rl-qwen3-8b-muse-glimmer-15-30b-nvfp4-and-nemotron-labs-cascade-3-across-rtx-3kh2 |
| RTX PRO 6000 Blackwell Workstation | Muse-Glimmer-1.5-30B | NVFP4 | 4,096 in, 512 out | 64 | 4096 | 1970 | end to end | – | yes | https://dev.to/runcrate/benchmarking-grpo-rl-qwen3-8b-muse-glimmer-15-30b-nvfp4-and-nemotron-labs-cascade-3-across-rtx-3kh2 |
| RTX PRO 6000 Blackwell Workstation | Muse-Glimmer-1.5-30B | NVFP4 | cold prompt | 1 | 65.5k | – | – | 13.8k | yes | https://github.com/SSHdotCodes/muse-glimmer-1.5-sm120 |
| RTX PRO 6000 Blackwell Workstation | Muse-Glimmer-1.5-30B | NVFP4 | cold prompt | 1 | 131k | – | – | 12.4k | yes | https://github.com/SSHdotCodes/muse-glimmer-1.5-sm120 |
| RTX PRO 6000 Blackwell Workstation | Muse-Glimmer-1.5-30B | NVFP4 | cold prompt | 1 | 262k | – | – | 10.3k | yes | https://github.com/SSHdotCodes/muse-glimmer-1.5-sm120 |
| RTX PRO 6000 Blackwell Workstation | Muse-Glimmer-1.5-30B | NVFP4 | cold prompt | 1 | 557k | – | – | 7680 | yes | https://github.com/SSHdotCodes/muse-glimmer-1.5-sm120 |
| RTX PRO 6000 Blackwell Max-Q | Muse-Glimmer-1.5-30B | NVFP4 | general, repacked weights | 1 | – | 145.9 | while decoding | – | yes | https://github.com/rluisr/Muse-Glimmer-1.5-30B-tensorfold-receipe |
| DGX Spark | Muse-Glimmer-1.5-30B | NVFP4 | code | 1 | – | 76.7 | while decoding | – | yes | https://github.com/tonyd2wild/Muse-Glimmer-1.5-30B-NVFP4-DGX-Spark |
| DGX Spark | Muse-Glimmer-1.5-30B | NVFP4 | code | 2 | – | 180.6 | while decoding | – | yes | https://github.com/tonyd2wild/Muse-Glimmer-1.5-30B-NVFP4-DGX-Spark |
| DGX Spark | Muse-Glimmer-1.5-30B | NVFP4 | code | 4 | – | 334.9 | while decoding | – | yes | https://github.com/tonyd2wild/Muse-Glimmer-1.5-30B-NVFP4-DGX-Spark |
| DGX Spark | Muse-Glimmer-1.5-30B | NVFP4 | code | 8 | – | 589.9 | while decoding | – | yes | https://github.com/tonyd2wild/Muse-Glimmer-1.5-30B-NVFP4-DGX-Spark |
| DGX Spark | Muse-Glimmer-1.5-30B | NVFP4 | code | 16 | – | 852.9 | while decoding | – | yes | https://github.com/tonyd2wild/Muse-Glimmer-1.5-30B-NVFP4-DGX-Spark |
| DGX Spark | Muse-Glimmer-1.5-30B | NVFP4 | code | 32 | – | 1128 | while decoding | – | yes | https://github.com/tonyd2wild/Muse-Glimmer-1.5-30B-NVFP4-DGX-Spark |
| DGX Spark | Muse-Glimmer-1.5-30B | NVFP4 | code | 64 | – | 1273 | while decoding | – | yes | https://github.com/tonyd2wild/Muse-Glimmer-1.5-30B-NVFP4-DGX-Spark |
| DGX Spark | Muse-Glimmer-1.5-30B | NVFP4 | cold prompt | 1 | 8192 | – | – | 2288 | yes | https://github.com/tonyd2wild/Muse-Glimmer-1.5-30B-NVFP4-DGX-Spark |
| DGX Spark | Muse-Glimmer-1.5-30B | NVFP4 | cold prompt | 1 | 32.8k | – | – | 2023 | yes | https://github.com/tonyd2wild/Muse-Glimmer-1.5-30B-NVFP4-DGX-Spark |
| DGX Spark | Muse-Glimmer-1.5-30B | NVFP4 | cold prompt | 1 | 100k | – | – | 1382 | yes | https://github.com/tonyd2wild/Muse-Glimmer-1.5-30B-NVFP4-DGX-Spark |
| DGX Spark | Muse-Glimmer-1.5-30B | NVFP4 | cold prompt | 1 | 500k | – | – | 493 | yes | https://github.com/tonyd2wild/Muse-Glimmer-1.5-30B-NVFP4-DGX-Spark |
| RTX PRO 6000 Blackwell Workstation | Qwen4-35B-A3B | NVFP4 | ShareGPT | 1 | – | 320.3 | while decoding | – | yes | https://docs.sglang.io/cookbook/autoregressive/Qwen/Qwen4-35B-A3B.md |
| RTX PRO 6000 Blackwell Workstation | Qwen4-35B-A3B | NVFP4 | ShareGPT | 8 | – | 1168 | while decoding | – | yes | https://docs.sglang.io/cookbook/autoregressive/Qwen/Qwen4-35B-A3B.md |
| RTX PRO 6000 Blackwell Workstation | Qwen4-35B-A3B | NVFP4 | ShareGPT | 32 | – | 1757 | while decoding | – | yes | https://docs.sglang.io/cookbook/autoregressive/Qwen/Qwen4-35B-A3B.md |
| RTX PRO 6000 Blackwell Workstation | Qwen4-35B-A3B | NVFP4 | 8,192 in, 1,024 out | 1 | 8192 | 204.2 | end to end | 3908 | yes | https://docs.sglang.io/cookbook/autoregressive/Qwen/Qwen4-35B-A3B.md |
| RTX 5090 | Qwen4-35B-A3B | NVFP4 | 8,192 in, 1,024 out | 1 | 8192 | 248.7 | end to end | – | no: host memory | https://docs.sglang.io/cookbook/autoregressive/Qwen/Qwen4-35B-A3B.md |
| RTX 5090 | Qwen4-35B-A3B | NVFP4 | short prompts | 1 | – | 260 | while decoding | – | no: 2 GPUs | https://github.com/macdad222/vllm-qwen4-35b-a3b |
| DGX Spark | Qwen4-35B-A3B | NVFP4 | about 9,000 in | 1 | 9000 | 48.1 | while decoding | – | no: disk | https://github.com/tonyd2wild/Qwen4-35B-A3B-DGX-Spark |
| DGX Spark | Qwen4-35B-A3B | NVFP4 | about 9,000 in | 4 | 9000 | 140.9 | while decoding | – | no: disk | https://github.com/tonyd2wild/Qwen4-35B-A3B-DGX-Spark |
| DGX Spark | Qwen4-35B-A3B | FP8 | short prompts | 1 | – | 42.8 | while decoding | – | no: host memory | https://github.com/tonyd2wild/Qwen4-35B-A3B-DGX-Spark |
| DGX Spark | Qwen4-35B-A3B | FP8 | short prompts | 4 | – | 103.6 | while decoding | – | no: host memory | https://github.com/tonyd2wild/Qwen4-35B-A3B-DGX-Spark |

Measured by the authors of each source on their machine, not here and not by homelab. Those that split the model or offloaded part of it are listed but used for nothing.

### Engineering tasks each model resolved

Basis: unavailable. Window: 30d. Sources: homelab workload --evaluate.

Unavailable: nothing was recorded.

Unavailable: no model was evaluated. Speed and memory say nothing about whether a model can do the work.

## Coverage and missing telemetry

### Whether the token counts add up

Basis: measured. Window: 30d. Sources: antigravity, claude, codex, grok.

| Source | Check | Records | Exceptions | Share of records | What is done |
| --- | --- | ---: | ---: | ---: | ---: |
| antigravity | Reasoning is within the output | 120k | 0 | 0% | Reasoning is shown as part of the output, never added to it |
| antigravity | Uncached, cached and cache-written input add up to the context | 120k | 0 | 0% | Each provider’s own fields are brought to this form |
| antigravity | No request is recorded under two sessions | 120k | 0 | 0% | The copy is left out of every total |
| antigravity | Tokens are of one request, not of a whole turn | 120k | 0 | 0% | Turn totals count in volumes, never as a context or a speed |
| claude | Reasoning is within the output | 288k | 0 | 0% | Reasoning is shown as part of the output, never added to it |
| claude | Uncached, cached and cache-written input add up to the context | 288k | 0 | 0% | Each provider’s own fields are brought to this form |
| claude | No request is recorded under two sessions | 288k | 0 | 0% | The copy is left out of every total |
| claude | Tokens are of one request, not of a whole turn | 288k | 0 | 0% | Turn totals count in volumes, never as a context or a speed |
| codex | Reasoning is within the output | 320k | 0 | 0% | Reasoning is shown as part of the output, never added to it |
| codex | Uncached, cached and cache-written input add up to the context | 320k | 0 | 0% | Each provider’s own fields are brought to this form |
| codex | No request is recorded under two sessions | 320k | 0 | 0% | The copy is left out of every total |
| codex | Tokens are of one request, not of a whole turn | 320k | 0 | 0% | Turn totals count in volumes, never as a context or a speed |
| grok | Reasoning is within the output | 2138 | 0 | 0% | Reasoning is shown as part of the output, never added to it |
| grok | No request is recorded under two sessions | 2138 | 0 | 0% | The copy is left out of every total |
| grok | Tokens are of one request, not of a whole turn | 39.4k | 2138 | 5.43% | Turn totals count in volumes, never as a context or a speed |
| grok | No turn is counted by its total and by its requests | 39.4k | 0 | 0% | Requests of such a source carry a context and no tokens |

Against an outside count, see “Tokens still in the histories against T3 Code’s daily counts” in the coverage report.

### Sources of each machine at the last ingestion

Basis: measured. Window: 30d. Sources: claude, codex, grok, antigravity, t3, sysstat, beszel, github.

| Machine | Source | Status | Format or reason | Files | Bytes | Malformed lines |
| --- | --- | --- | --- | ---: | ---: | ---: |
| machine-1 | beszel | available | api | 424 | 0 | 0 |
| machine-1 | github | available | api | 30 | 0 | 0 |
| machine-2 | antigravity | available | t3-cache | 1 | 519k | 0 |
| machine-2 | claude | available | jsonl | 31 | 6.18B | 0 |
| machine-2 | codex | available | jsonl | 12 | 118M | 0 |
| machine-2 | grok | available | jsonl | 2 | 2894 | 0 |
| machine-2 | sysstat | available | sadf-json | 10 | 0 | 0 |
| machine-2 | t3 | available | migration-179 | 1 | 296M | 0 |
| machine-3 | antigravity | available | t3-cache | 1 | 9.28M | 0 |
| machine-3 | claude | available | jsonl | 565 | 16.3B | 0 |
| machine-3 | codex | available | jsonl | 426 | 1.36B | 1 |
| machine-3 | grok | available | jsonl | 486 | 83.6M | 0 |
| machine-3 | sysstat | available | sadf-json | 9 | 0 | 0 |
| machine-3 | t3 | available | migration-179 | 1 | 3.29B | 0 |
| machine-4 | antigravity | available | t3-cache | 1 | 3.54M | 0 |
| machine-4 | claude | available | jsonl | 6175 | 5.65B | 0 |
| machine-4 | codex | available | jsonl | 1175 | 1.14B | 0 |
| machine-4 | grok | available | jsonl | 654 | 201M | 0 |
| machine-4 | sysstat | unavailable | WORKLOAD_SOURCE_NOT_ON_MACOS | 0 | 0 | 0 |
| machine-4 | t3 | available | migration-178 | 1 | 5.21B | 0 |
| machine-5 | antigravity | available | t3-cache | 1 | 19.9M | 0 |
| machine-5 | claude | available | jsonl | 1331 | 18.3B | 12 |
| machine-5 | codex | available | jsonl | 1341 | 17.2B | 2 |
| machine-5 | grok | available | jsonl | 1010 | 420M | 0 |
| machine-5 | sysstat | available | sadf-json | 9 | 0 | 0 |
| machine-5 | t3 | available | migration-181 | 1 | 11.6B | 0 |
| machine-6 | antigravity | available | t3-cache | 1 | 46.4M | 0 |
| machine-6 | claude | available | jsonl | 1332 | 7.11B | 3 |
| machine-6 | codex | available | jsonl | 940 | 3.45B | 8 |
| machine-6 | grok | available | jsonl | 224 | 768M | 3 |
| machine-6 | sysstat | available | sadf-json | 9 | 0 | 0 |
| machine-6 | t3 | available | migration-179 | 1 | 9.52B | 0 |

### What each source says of a request

Basis: measured. Window: 30d. Sources: claude, codex, grok, antigravity, t3, sysstat, beszel, github.

| Source | Requests | Start observed | Start derived | Start unknown | Start implausible | Context known | Reasoning known | First seen |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| claude | 288k | 87.3% | 12.7% | 0% | 0.00939% | 100% | 100% | 2026-11-24 |
| codex | 320k | 0% | 100% | 0% | 0.015% | 100% | 100% | 2026-11-24 |
| grok | 37.3k | 100% | 0% | 0% | 0% | 100% | 0% | 2026-11-27 |
| antigravity | 120k | 0% | 75.9% | 23.8% | 0.281% | 100% | 100% | 2026-11-24 |

Implausible: derived, and more than 10 minutes before the end. Left out of concurrency, kept in tokens.

### Tokens still in the histories against T3 Code’s daily counts

Basis: measured. Window: 30d. Sources: t3.

| Source | From | To | Counted by T3 Code | Found | Share |
| --- | --- | --- | ---: | ---: | ---: |
| antigravity | 2026-11-24 | 2026-12-23 | 27.8B | 27.3B | 98.3% |
| claude | 2026-11-24 | 2026-12-23 | 50.5B | 49.6B | 98.2% |
| codex | 2026-11-24 | 2026-12-23 | 39.5B | 39.3B | 99.5% |

Below 1: transcripts were deleted before they were ingested. Above 1: sessions T3 Code does not scan.

### What no source records

Basis: measured. Window: 30d.

| Missing | Why | What would measure it |
| --- | --- | --- |
| Prompt processing speed | No client records the first token and the uncached tokens of one request. | Record the time to the first token in the clients, or send them through a gateway that does. |
| Queueing at the provider | Providers do not report it. | Measure it on the local endpoint: vLLM and llama.cpp export their queue. |
| Start of Codex and older Claude requests | Their histories record when a reply was complete, so the start is taken from the input before it. | Codex: a start on its token count events. |
| Start of some Antigravity requests | Its cache holds ends only. Starts come from T3 Code’s tool items, which not every request has. | A start in T3 Code’s cached conversation usage. |
| Time of long Antigravity tool calls | Their end is when T3 Code last wrote the item, which it repeats when a paused conversation goes on. An end more than 2 minutes after the start counts as unknown. | An end on T3 Code’s Antigravity tool items. |
| Tokens of single Grok requests | Its history adds up whole turns. | Usage on each streamed request. |
| What was paid | Subscriptions are in no history. | Set subscriptions, or monthlySubscriptionUsd, in the assumptions. |
| Pressure of macOS machines | macOS keeps no pressure stall information. | Nothing: their disk throughput is measured. |

---

# Workload coverage

As of 2026-12-24T16:12:15.622Z. Window: 30d, from 2026-11-24T16:12:15.622Z. The history covers all of it.

**Measured** was recorded by a source and only counted here. **Derived** was computed from records by a stated rule. **Published** was measured by someone else on their machine. **Estimated** rests on a price, an assumption, a published speed or a simulation. **Unavailable** is in no source and is never shown as zero.

## Metrics without data

- Queueing at the provider: No client records it. It is part of the time to the first token.
- Prompt processing speed of a request: No source records both uncached tokens and the first token of one request.
- I/O pressure of machine-4

## Coverage and missing telemetry

### Whether the token counts add up

Basis: measured. Window: 30d. Sources: antigravity, claude, codex, grok.

| Source | Check | Records | Exceptions | Share of records | What is done |
| --- | --- | ---: | ---: | ---: | ---: |
| antigravity | Reasoning is within the output | 120k | 0 | 0% | Reasoning is shown as part of the output, never added to it |
| antigravity | Uncached, cached and cache-written input add up to the context | 120k | 0 | 0% | Each provider’s own fields are brought to this form |
| antigravity | No request is recorded under two sessions | 120k | 0 | 0% | The copy is left out of every total |
| antigravity | Tokens are of one request, not of a whole turn | 120k | 0 | 0% | Turn totals count in volumes, never as a context or a speed |
| claude | Reasoning is within the output | 288k | 0 | 0% | Reasoning is shown as part of the output, never added to it |
| claude | Uncached, cached and cache-written input add up to the context | 288k | 0 | 0% | Each provider’s own fields are brought to this form |
| claude | No request is recorded under two sessions | 288k | 0 | 0% | The copy is left out of every total |
| claude | Tokens are of one request, not of a whole turn | 288k | 0 | 0% | Turn totals count in volumes, never as a context or a speed |
| codex | Reasoning is within the output | 320k | 0 | 0% | Reasoning is shown as part of the output, never added to it |
| codex | Uncached, cached and cache-written input add up to the context | 320k | 0 | 0% | Each provider’s own fields are brought to this form |
| codex | No request is recorded under two sessions | 320k | 0 | 0% | The copy is left out of every total |
| codex | Tokens are of one request, not of a whole turn | 320k | 0 | 0% | Turn totals count in volumes, never as a context or a speed |
| grok | Reasoning is within the output | 2138 | 0 | 0% | Reasoning is shown as part of the output, never added to it |
| grok | No request is recorded under two sessions | 2138 | 0 | 0% | The copy is left out of every total |
| grok | Tokens are of one request, not of a whole turn | 39.4k | 2138 | 5.43% | Turn totals count in volumes, never as a context or a speed |
| grok | No turn is counted by its total and by its requests | 39.4k | 0 | 0% | Requests of such a source carry a context and no tokens |

Against an outside count, see “Tokens still in the histories against T3 Code’s daily counts” in the coverage report.

### Sources of each machine at the last ingestion

Basis: measured. Window: 30d. Sources: claude, codex, grok, antigravity, t3, sysstat, beszel, github.

| Machine | Source | Status | Format or reason | Files | Bytes | Malformed lines |
| --- | --- | --- | --- | ---: | ---: | ---: |
| machine-1 | beszel | available | api | 424 | 0 | 0 |
| machine-1 | github | available | api | 30 | 0 | 0 |
| machine-2 | antigravity | available | t3-cache | 1 | 519k | 0 |
| machine-2 | claude | available | jsonl | 31 | 6.18B | 0 |
| machine-2 | codex | available | jsonl | 12 | 118M | 0 |
| machine-2 | grok | available | jsonl | 2 | 2894 | 0 |
| machine-2 | sysstat | available | sadf-json | 10 | 0 | 0 |
| machine-2 | t3 | available | migration-179 | 1 | 296M | 0 |
| machine-3 | antigravity | available | t3-cache | 1 | 9.28M | 0 |
| machine-3 | claude | available | jsonl | 565 | 16.3B | 0 |
| machine-3 | codex | available | jsonl | 426 | 1.36B | 1 |
| machine-3 | grok | available | jsonl | 486 | 83.6M | 0 |
| machine-3 | sysstat | available | sadf-json | 9 | 0 | 0 |
| machine-3 | t3 | available | migration-179 | 1 | 3.29B | 0 |
| machine-4 | antigravity | available | t3-cache | 1 | 3.54M | 0 |
| machine-4 | claude | available | jsonl | 6175 | 5.65B | 0 |
| machine-4 | codex | available | jsonl | 1175 | 1.14B | 0 |
| machine-4 | grok | available | jsonl | 654 | 201M | 0 |
| machine-4 | sysstat | unavailable | WORKLOAD_SOURCE_NOT_ON_MACOS | 0 | 0 | 0 |
| machine-4 | t3 | available | migration-178 | 1 | 5.21B | 0 |
| machine-5 | antigravity | available | t3-cache | 1 | 19.9M | 0 |
| machine-5 | claude | available | jsonl | 1331 | 18.3B | 12 |
| machine-5 | codex | available | jsonl | 1341 | 17.2B | 2 |
| machine-5 | grok | available | jsonl | 1010 | 420M | 0 |
| machine-5 | sysstat | available | sadf-json | 9 | 0 | 0 |
| machine-5 | t3 | available | migration-181 | 1 | 11.6B | 0 |
| machine-6 | antigravity | available | t3-cache | 1 | 46.4M | 0 |
| machine-6 | claude | available | jsonl | 1332 | 7.11B | 3 |
| machine-6 | codex | available | jsonl | 940 | 3.45B | 8 |
| machine-6 | grok | available | jsonl | 224 | 768M | 3 |
| machine-6 | sysstat | available | sadf-json | 9 | 0 | 0 |
| machine-6 | t3 | available | migration-179 | 1 | 9.52B | 0 |

### What each source says of a request

Basis: measured. Window: 30d. Sources: claude, codex, grok, antigravity, t3, sysstat, beszel, github.

| Source | Requests | Start observed | Start derived | Start unknown | Start implausible | Context known | Reasoning known | First seen |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| claude | 288k | 87.3% | 12.7% | 0% | 0.00939% | 100% | 100% | 2026-11-24 |
| codex | 320k | 0% | 100% | 0% | 0.015% | 100% | 100% | 2026-11-24 |
| grok | 37.3k | 100% | 0% | 0% | 0% | 100% | 0% | 2026-11-27 |
| antigravity | 120k | 0% | 75.9% | 23.8% | 0.281% | 100% | 100% | 2026-11-24 |

Implausible: derived, and more than 10 minutes before the end. Left out of concurrency, kept in tokens.

### Tokens still in the histories against T3 Code’s daily counts

Basis: measured. Window: 30d. Sources: t3.

| Source | From | To | Counted by T3 Code | Found | Share |
| --- | --- | --- | ---: | ---: | ---: |
| antigravity | 2026-11-24 | 2026-12-23 | 27.8B | 27.3B | 98.3% |
| claude | 2026-11-24 | 2026-12-23 | 50.5B | 49.6B | 98.2% |
| codex | 2026-11-24 | 2026-12-23 | 39.5B | 39.3B | 99.5% |

Below 1: transcripts were deleted before they were ingested. Above 1: sessions T3 Code does not scan.

### What no source records

Basis: measured. Window: 30d.

| Missing | Why | What would measure it |
| --- | --- | --- |
| Prompt processing speed | No client records the first token and the uncached tokens of one request. | Record the time to the first token in the clients, or send them through a gateway that does. |
| Queueing at the provider | Providers do not report it. | Measure it on the local endpoint: vLLM and llama.cpp export their queue. |
| Start of Codex and older Claude requests | Their histories record when a reply was complete, so the start is taken from the input before it. | Codex: a start on its token count events. |
| Start of some Antigravity requests | Its cache holds ends only. Starts come from T3 Code’s tool items, which not every request has. | A start in T3 Code’s cached conversation usage. |
| Time of long Antigravity tool calls | Their end is when T3 Code last wrote the item, which it repeats when a paused conversation goes on. An end more than 2 minutes after the start counts as unknown. | An end on T3 Code’s Antigravity tool items. |
| Tokens of single Grok requests | Its history adds up whole turns. | Usage on each streamed request. |
| What was paid | Subscriptions are in no history. | Set subscriptions, or monthlySubscriptionUsd, in the assumptions. |
| Pressure of macOS machines | macOS keeps no pressure stall information. | Nothing: their disk throughput is measured. |
