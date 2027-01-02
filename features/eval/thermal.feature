Feature: Sustained thermal and power soak records 1 Hz telemetry, cooldown decay and ambient drift
  Hardware and cooling experiments need a deterministic load, 1 Hz GPU/CPU
  telemetry, slowdown counters, a post-load cooldown curve, and host ambient
  or chassis sensor drift checks.

  Rule: Sustained soak captures GPU thermals, power, fans, clocks, throttle counters and cooldown decay

    Scenario: A sustained soak with cooldown computes thermal headroom, throttle counters and cooldown curve
      Given a local inference endpoint serving "model-soak"
      And the host "local" reports this 1 Hz telemetry sequence:
        | tempC | memTempC | fanPct | fanRpm | powerW | capW | smMhz | memMhz | utilPct | memUsedMiB | memTotalMiB | swTherm | hwTherm | swPwr | hwBrake | tLimitMarginC | cpuC | ambientC | chassisC |
        | 36    | 44       | 30     | 1100   | 45     | 450  | 900   | 5000   | 5       | 14336      | 32768       | Not Active | Not Active | Not Active | Not Active | 49 | 42 | 22.0 | 28.0 |
        | 68    | 74       | 65     | 2100   | 410    | 450  | 2550  | 14000  | 98      | 24576      | 32768       | Not Active | Not Active | Not Active | Not Active | 17 | 58 | 22.1 | 30.0 |
        | 78    | 84       | 80     | 2650   | 448    | 450  | 2480  | 14000  | 99      | 24576      | 32768       | Not Active | Not Active | Active     | Not Active | 7  | 62 | 22.2 | 31.0 |
        | 83    | 88       | 92     | 3050   | 430    | 450  | 2320  | 14000  | 99      | 24576      | 32768       | Active     | Not Active | Active     | Not Active | 2  | 64 | 22.3 | 31.5 |
        | 74    | 78       | 75     | 2450   | 60     | 450  | 1200  | 5000   | 0       | 24576      | 32768       | Not Active | Not Active | Not Active | Not Active | 11 | 52 | 22.3 | 30.5 |
        | 56    | 62       | 50     | 1650   | 45     | 450  | 900   | 5000   | 0       | 24576      | 32768       | Not Active | Not Active | Not Active | Not Active | 29 | 46 | 22.3 | 29.5 |
        | 40    | 48       | 35     | 1200   | 42     | 450  | 900   | 5000   | 0       | 24576      | 32768       | Not Active | Not Active | Not Active | Not Active | 45 | 43 | 22.3 | 28.5 |
      When the operator runs "homelab eval --endpoint http://127.0.0.1:8000/v1 --model model-soak --suite soak --host local --concurrency 2 --prompt-tokens 512 --output-tokens 64 --duration 3 --cooldown 2 --telemetry-interval 1000 --cooling push-pull-intake"
      Then the eval exits with 0
      And the bundle thermal summary reports:
        | peakGpuTempC                  | 83   |
        | minTLimitHeadroomC            | 2    |
        | maxFanPercent                 | 92   |
        | maxFanRpm                     | 3050 |
        | throttleSeconds.swThermal     | 1    |
        | throttleSeconds.swPowerCap    | 2    |
        | throttleSeconds.hwThermal     | 0    |
        | throttleSeconds.hwPowerBrake  | 0    |
      And the bundle cooldown curve shows a positive temperature drop and finite time to half drop
      And the bundle wrote "telemetry.jsonl" with at least 6 samples
      And the bundle metadata records:
        | hardware.cooling | push-pull-intake |

    Scenario: Significant ambient temperature drift during a run is flagged
      Given a local inference endpoint serving "model-drift"
      And the host "local" reports this 1 Hz telemetry sequence:
        | tempC | memTempC | fanPct | fanRpm | powerW | capW | smMhz | memMhz | utilPct | memUsedMiB | memTotalMiB | swTherm | hwTherm | swPwr | hwBrake | tLimitMarginC | cpuC | ambientC | chassisC |
        | 40    | 46       | 30     | 1100   | 45     | 450  | 900   | 5000   | 5       | 14336      | 32768       | Not Active | Not Active | Not Active | Not Active | 45 | 42 | 21.0 | 28.0 |
        | 72    | 78       | 70     | 2200   | 410    | 450  | 2500  | 14000  | 99      | 24576      | 32768       | Not Active | Not Active | Not Active | Not Active | 13 | 60 | 24.5 | 33.0 |
        | 74    | 80       | 74     | 2300   | 415    | 450  | 2490  | 14000  | 99      | 24576      | 32768       | Not Active | Not Active | Not Active | Not Active | 11 | 61 | 25.0 | 34.0 |
      When the operator runs "homelab eval --endpoint http://127.0.0.1:8000/v1 --model model-drift --suite soak --host local --concurrency 1 --prompt-tokens 256 --output-tokens 32 --duration 2 --cooldown 0 --telemetry-interval 1000"
      Then the eval exits with 0
      And the bundle flags significant ambient drift of 4 degrees
