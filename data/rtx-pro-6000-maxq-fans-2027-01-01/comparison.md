# GPU Thermal Inference Eval: `fans-off` vs `fans-on-max`

| Metric | fans-off | fans-on-max | Delta (fans-on-max - fans-off) | % Change |
|---|---:|---:|---:|---:|
| starting idle GPU temp (confounder check) | 38.46 °C | 37.292 °C | -1.168 °C | -3.0% |
| peak GPU temp | 74.566 °C | 73.281 °C | -1.285 °C | -1.7% |
| steady-state GPU temp (final 120s of soak) | 72.734 °C | 71.503 °C | -1.231 °C | -1.7% |
| steady-state temp rise above baseline | 34.274 °C | 34.211 °C | -0.063 °C | -0.2% |
| power-normalized thermal resistance | 0.137 °C/W | 0.1369 °C/W | -0.000 °C/W | -0.1% |
| minimum T.Limit thermal headroom | 17.0 °C | 19.0 °C | +2.000 °C | +11.8% |
| steady-state GPU blower fan % | 66.008 % | 59.367 % | -6.641 % | -10.1% |
| steady-state GPU blower fan RPM | 2208.9 RPM | 1984.0 RPM | -224.900 RPM | -10.2% |
| peak GPU blower fan RPM | 2381.0 RPM | 2184.0 RPM | -197.000 RPM | -8.3% |
| steady-state GPU power draw | 250.097 W | 249.96 W | -0.137 W | -0.1% |
| steady-state graphics clock | 1814.4 MHz | 1848.9 MHz | +34.500 MHz | +1.9% |
| soak decode throughput | 152.57 tok/s | 152.95 tok/s | +0.380 tok/s | +0.2% |
| soak total throughput | 1104.95 tok/s | 1107.73 tok/s | +2.780 tok/s | +0.2% |
| cooldown half-life | 56.01 s | 48.43 s | -7.580 s | -13.5% |
| cooldown exponential tau | 141.16 s | 139.75 s | -1.410 s | -1.0% |
| temperature drop 60s after load | 16.945 °C | 18.566 °C | +1.621 °C | +9.6% |
