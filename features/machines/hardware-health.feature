Feature: A physical worker's temperatures, throttling and memory errors are measured
  Sustained heat, thermal throttling and memory errors shorten hardware life
  before a machine stops answering. A physical worker exposes them through the
  read-only hardware telemetry reader.

  Scenario Outline: A <kind> worker reports hardware health as not applicable
    Given every command fails
    When the hardware health of a <kind> worker is checked
    Then the check is "worker:hardware-health"
    And the check is not applicable
    And 0 commands ran

    Examples:
      | kind        |
      | virtual     |
      | unsupported |

  Rule: A physical worker is judged against the longevity thermal and memory thresholds

    Scenario: Cool sensors with no throttling or memory errors pass
      Given the command "/usr/bin/python3 -I -B /usr/local/lib/homelab-hardware-health.py" prints {"cpuMaxC":64.5,"gpuMaxC":52.0,"dimmMaxC":51.0,"driveMaxC":48.0,"edacCorrectable":0,"edacUncorrectable":0,"cpuThrottleCount":0}
      When the hardware health of a physical worker is checked
      Then the check is "worker:hardware-health"
      And the check passes
      And the summary of the check contains "CPU 64.5°C"

    Scenario: Normal sustained 2.6 GHz load stays below warning thresholds
      Given the command "/usr/bin/python3 -I -B /usr/local/lib/homelab-hardware-health.py" prints {"cpuMaxC":78.0,"gpuMaxC":75.0,"dimmMaxC":64.9,"driveMaxC":59.9,"edacCorrectable":0,"edacUncorrectable":0,"cpuThrottleCount":0}
      When the hardware health of a physical worker is checked
      Then the check is "worker:hardware-health"
      And the check passes

    Scenario: Recent writes exceed a drive's ten-year budget
      Given the command "/usr/bin/python3 -I -B /usr/local/lib/homelab-hardware-health.py" prints {"cpuMaxC":56,"gpuMaxC":null,"dimmMaxC":null,"driveMaxC":50,"edacCorrectable":null,"edacUncorrectable":null,"cpuThrottleCount":null,"overBudget":true,"dailyGB":101.2,"unsafeDelta":2,"wearDays":890}
      When the hardware health of a physical worker is checked
      Then the check warns
      And the summary of the check contains "DRIVE_WRITE_BUDGET_EXCEEDED"
      And the summary of the check contains "101.2 GB/day"
      And the summary of the check contains "890 days"
      And the summary of the check contains "DRIVE_UNSAFE_SHUTDOWNS"

    Scenario: Unreadable hardware telemetry warns instead of passing
      Given the command "/usr/bin/python3 -I -B /usr/local/lib/homelab-hardware-health.py" fails
      When the hardware health of a physical worker is checked
      Then the check warns
      And the summary of the check contains "HARDWARE_HEALTH_UNMEASURED"

    Scenario Outline: <condition> produces <verdict> naming <code>
      Given the command "/usr/bin/python3 -I -B /usr/local/lib/homelab-hardware-health.py" prints <payload>
      When the hardware health of a physical worker is checked
      Then the check <verdict>
      And the summary of the check contains "<code>"

      Examples:
        | condition              | payload                                                                                                                            | verdict | code                            |
        | Hot CPU                | {"cpuMaxC":82.0,"gpuMaxC":null,"dimmMaxC":null,"driveMaxC":null,"edacCorrectable":null,"edacUncorrectable":null,"cpuThrottleCount":null} | warns   | HARDWARE_RUNNING_HOT            |
        | Hot GPU                | {"cpuMaxC":null,"gpuMaxC":80.0,"dimmMaxC":null,"driveMaxC":null,"edacCorrectable":null,"edacUncorrectable":null,"cpuThrottleCount":null} | warns   | HARDWARE_RUNNING_HOT            |
        | Hot DIMM               | {"cpuMaxC":null,"gpuMaxC":null,"dimmMaxC":70.0,"driveMaxC":null,"edacCorrectable":null,"edacUncorrectable":null,"cpuThrottleCount":null} | warns   | HARDWARE_RUNNING_HOT            |
        | Hot NVMe               | {"cpuMaxC":null,"gpuMaxC":null,"dimmMaxC":null,"driveMaxC":65.0,"edacCorrectable":null,"edacUncorrectable":null,"cpuThrottleCount":null} | warns   | HARDWARE_RUNNING_HOT            |
        | CPU thermal throttling | {"cpuMaxC":70.0,"gpuMaxC":null,"dimmMaxC":null,"driveMaxC":null,"edacCorrectable":null,"edacUncorrectable":null,"cpuThrottleCount":3}    | warns   | HARDWARE_THERMAL_THROTTLED      |
        | Correctable ECC errors | {"cpuMaxC":60.0,"gpuMaxC":null,"dimmMaxC":null,"driveMaxC":null,"edacCorrectable":2,"edacUncorrectable":0,"cpuThrottleCount":0}          | warns   | HARDWARE_MEMORY_ECC_CORRECTED   |
        | Overheating CPU        | {"cpuMaxC":90.0,"gpuMaxC":null,"dimmMaxC":null,"driveMaxC":null,"edacCorrectable":null,"edacUncorrectable":null,"cpuThrottleCount":null} | fails   | HARDWARE_OVERHEATING            |
        | Uncorrectable ECC      | {"cpuMaxC":60.0,"gpuMaxC":null,"dimmMaxC":null,"driveMaxC":null,"edacCorrectable":0,"edacUncorrectable":1,"cpuThrottleCount":0}          | fails   | HARDWARE_MEMORY_ERRORS          |

  Rule: A GPU that is gone or silent is a warning, for the worker does the rest of its work without it

    Scenario Outline: A GPU that is <fault> is named with what brings it back
      Given the command "/usr/bin/python3 -I -B /usr/local/lib/homelab-hardware-health.py" prints {"cpuMaxC":64.5,"gpuMaxC":null,"gpuFault":"<fault>","dimmMaxC":null,"driveMaxC":null,"edacCorrectable":null,"edacUncorrectable":null,"cpuThrottleCount":null}
      When the hardware health of a physical worker is checked
      Then the check warns
      And the summary of the check contains "<code>"
      And the remedy of the check contains "reboots itself once"

      Examples:
        | fault        | code                      |
        | missing      | HARDWARE_GPU_MISSING      |
        | unresponsive | HARDWARE_GPU_UNRESPONSIVE |

    Scenario: A missing GPU does not soften an overheating CPU
      Given the command "/usr/bin/python3 -I -B /usr/local/lib/homelab-hardware-health.py" prints {"cpuMaxC":90.0,"gpuMaxC":null,"gpuFault":"missing","dimmMaxC":null,"driveMaxC":null,"edacCorrectable":null,"edacUncorrectable":null,"cpuThrottleCount":null}
      When the hardware health of a physical worker is checked
      Then the check fails
      And the summary of the check contains "HARDWARE_OVERHEATING"
      And the summary of the check contains "HARDWARE_GPU_MISSING"

    Scenario: A worker that has not taken this release yet reports no GPU fault
      Given the command "/usr/bin/python3 -I -B /usr/local/lib/homelab-hardware-health.py" prints {"cpuMaxC":64.5,"gpuMaxC":52.0,"dimmMaxC":null,"driveMaxC":null,"edacCorrectable":null,"edacUncorrectable":null,"cpuThrottleCount":null}
      When the hardware health of a physical worker is checked
      Then the check passes

    Scenario: The GPU comes last in the baseline and cannot fail it
      A hung driver or a refused limit keeps SSH, the firewall and T3 from nothing.
      When the steps of the worker baseline are read
      Then the last of them limits the power of the GPU
      And nothing it asks the GPU can fail the baseline
