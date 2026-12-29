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

    Scenario Outline: A CPU that was <rise>°C warmer at the same power than in its best week <verdict>
      A CPU that works more is warmer as well. That says nothing about its cooler.
      Given the command "/usr/bin/python3 -I -B /usr/local/lib/homelab-hardware-health.py" prints {"cpuMaxC":70,"gpuMaxC":null,"dimmMaxC":null,"driveMaxC":50,"edacCorrectable":null,"edacUncorrectable":null,"cpuThrottleCount":null,"coolingRiseC":<rise>}
      When the hardware health of a physical worker is checked
      Then the check <verdict>

      Examples:
        | rise | verdict |
        | -3.0 | passes  |
        | 11.9 | passes  |
        | 12.0 | warns   |

    Scenario: Worse cooling is named with what to do about it
      Given the command "/usr/bin/python3 -I -B /usr/local/lib/homelab-hardware-health.py" prints {"cpuMaxC":70,"gpuMaxC":null,"dimmMaxC":null,"driveMaxC":50,"edacCorrectable":null,"edacUncorrectable":null,"cpuThrottleCount":null,"coolingRiseC":14.2}
      When the hardware health of a physical worker is checked
      Then the summary of the check contains "HARDWARE_COOLING_WORSE (CPU 14.2°C warmer than in its best week, at the same power)"
      And the remedy of the check contains "dust"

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

  Rule: Errors on a link of PCI Express are told before a drive, a cable or a contact fails

    Scenario Outline: A link that <condition> is named
      Given the command "/usr/bin/python3 -I -B /usr/local/lib/homelab-hardware-health.py" prints {"cpuMaxC":64.5,"gpuMaxC":null,"dimmMaxC":null,"driveMaxC":null,"edacCorrectable":null,"edacUncorrectable":null,"cpuThrottleCount":null,<reading>}
      When the hardware health of a physical worker is checked
      Then the check warns
      And the summary of the check contains "<finding>"
      And the remedy of the check contains "<remedy>"

      Examples:
        | condition                         | reading                                                                                                                                 | finding                                                                         | remedy           |
        | repeats a transfer an hour        | "pcieErrors":[{"device":"A drive at 0000:08:00.0","repeatedPerDay":24,"lost":0}]                                                        | HARDWARE_PCIE_ERRORS (A drive at 0000:08:00.0 repeated 24 transfers a day)      | reseat           |
        | lost a transfer                   | "pcieErrors":[{"device":"nvidia at 0000:07:00.0","repeatedPerDay":0,"lost":2}]                                                          | (nvidia at 0000:07:00.0 repeated 0 transfers a day and lost 2)                  | external GPU     |
        | is bad next to one that is well   | "pcieErrors":[{"device":"igc at 0000:04:00.0","repeatedPerDay":23,"lost":0},{"device":"A at 08","repeatedPerDay":113,"lost":0}]         | HARDWARE_PCIE_ERRORS (A at 08 repeated 113 transfers a day)                     | drives.rules     |
        | is bad next to another bad one    | "pcieErrors":[{"device":"B at 04","repeatedPerDay":30,"lost":0},{"device":"A at 08","repeatedPerDay":113,"lost":0}]                     | (B at 04 repeated 30 transfers a day; A at 08 repeated 113 transfers a day)     | contact          |
        | the kernel was told not to report | "pcieErrors":[],"pcieUnseen":true                                                                                                       | HARDWARE_PCIE_UNSEEN (the kernel was started with pcie_aspm=off or pci=noaer    | update-grub      |

    Scenario Outline: A worker whose links <condition> has nothing to report
      Given the command "/usr/bin/python3 -I -B /usr/local/lib/homelab-hardware-health.py" prints {"cpuMaxC":64.5,"gpuMaxC":null,"dimmMaxC":null,"driveMaxC":null,"edacCorrectable":null,"edacUncorrectable":null,"cpuThrottleCount":null,<reading>}
      When the hardware health of a physical worker is checked
      Then the check passes

      Examples:
        | condition                              | reading                                                                                                 |
        | made no error                          | "pcieErrors":[],"pcieUnseen":false                                                                      |
        | repeat less than one transfer an hour  | "pcieErrors":[{"device":"A drive at 0000:08:00.0","repeatedPerDay":23,"lost":0}],"pcieUnseen":false     |

  Rule: What is wrong with a GPU is a warning, for the worker does the rest of its work without it

    Scenario Outline: A GPU reported as "<fault>" is named with what brings it back
      Given the command "/usr/bin/python3 -I -B /usr/local/lib/homelab-hardware-health.py" prints {"cpuMaxC":64.5,"gpuMaxC":null,"gpuFault":"<fault>","dimmMaxC":null,"driveMaxC":null,"edacCorrectable":null,"edacUncorrectable":null,"cpuThrottleCount":null}
      When the hardware health of a physical worker is checked
      Then the check warns
      And the summary of the check contains "<code>"
      And the remedy of the check contains "reboots itself once"

      Examples:
        | fault        | code                      |
        | missing      | HARDWARE_GPU_MISSING      |
        | unresponsive | HARDWARE_GPU_UNRESPONSIVE |
        | needs-reset  | HARDWARE_GPU_NEEDS_RESET  |

    Scenario Outline: A GPU <condition> is reported with what to do about it
      Given the command "/usr/bin/python3 -I -B /usr/local/lib/homelab-hardware-health.py" prints {"cpuMaxC":64.5,"gpuMaxC":52.0,"gpuFault":null,<reading>,"dimmMaxC":null,"driveMaxC":null,"edacCorrectable":null,"edacUncorrectable":null,"cpuThrottleCount":null}
      When the hardware health of a physical worker is checked
      Then the check warns
      And the summary of the check contains "<finding>"
      And the remedy of the check contains "<remedy>"

      Examples:
        | condition                                    | reading                                                           | finding                                                                                  | remedy              |
        | whose memory returned wrong data             | "gpuMemoryErrors":2                                               | HARDWARE_GPU_MEMORY_ERRORS (2 uncorrectable since the worker started)                    | replace the card if |
        | whose faulty memory could not be replaced    | "gpuMemoryFailing":true                                           | HARDWARE_GPU_MEMORY_FAILING                                                              | replace the card.   |
        | that was too hot for a minute                | "gpuHotSeconds":60                                                | HARDWARE_GPU_THROTTLED (too hot for 1 min since the worker started)                      | airflow             |
        | that its power supply slowed for two minutes | "gpuPowerBrakeSeconds":125                                        | HARDWARE_GPU_POWER_BRAKE (slowed by its power supply for 2 min since the worker started) | power cables        |
        | whose cable carries one lane of four         | "gpuNarrowLinks":[{"lanes":1,"widest":4}]                         | HARDWARE_GPU_LINK_NARROW (x1, and x4 before)                                             | OCuLink             |
        | and a second one, each with fewer lanes      | "gpuNarrowLinks":[{"lanes":1,"widest":4},{"lanes":8,"widest":16}] | HARDWARE_GPU_LINK_NARROW (x1, and x4 before; x8, and x16 before)                         | links.json          |

    Scenario Outline: A GPU that <condition> has nothing to report
      Given the command "/usr/bin/python3 -I -B /usr/local/lib/homelab-hardware-health.py" prints {"cpuMaxC":64.5,"gpuMaxC":39.5,"gpuFault":null,<reading>,"dimmMaxC":null,"driveMaxC":null,"edacCorrectable":null,"edacUncorrectable":null,"cpuThrottleCount":null}
      When the hardware health of a physical worker is checked
      Then the check passes

      Examples:
        | condition                                   | reading                                                                                                              |
        | works without ECC                           | "gpuMemoryErrors":null,"gpuMemoryFailing":false,"gpuHotSeconds":0,"gpuPowerBrakeSeconds":0,"gpuNarrowLinks":[]       |
        | slowed down for less than a minute          | "gpuMemoryErrors":0,"gpuMemoryFailing":false,"gpuHotSeconds":59,"gpuPowerBrakeSeconds":59,"gpuNarrowLinks":[]        |
        | has a driver that says only its temperature | "gpuMemoryErrors":null,"gpuMemoryFailing":false,"gpuHotSeconds":null,"gpuPowerBrakeSeconds":null,"gpuNarrowLinks":[] |

    Scenario: Everything wrong with a GPU is named at once
      Given the command "/usr/bin/python3 -I -B /usr/local/lib/homelab-hardware-health.py" prints {"cpuMaxC":64.5,"gpuMaxC":null,"gpuFault":"needs-reset","gpuMemoryErrors":1,"gpuMemoryFailing":true,"dimmMaxC":null,"driveMaxC":null,"edacCorrectable":null,"edacUncorrectable":null,"cpuThrottleCount":null}
      When the hardware health of a physical worker is checked
      Then the check warns
      And the summary of the check contains "HARDWARE_GPU_NEEDS_RESET"
      And the summary of the check contains "HARDWARE_GPU_MEMORY_ERRORS"
      And the summary of the check contains "HARDWARE_GPU_MEMORY_FAILING"
      And the remedy of the check contains "reboots itself once"
      And the remedy of the check contains "replace the card"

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
