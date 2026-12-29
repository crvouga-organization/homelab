Feature: A worker whose clock battery ran empty says so
  A small battery on the mainboard keeps the clock while there is no power.
  Once it is empty, every outage sets the clock back, and a Mac also forgets
  that it has to power on after one. Nobody sees it on a running worker,
  because network time sets the clock again at every start.

  Scenario Outline: A clock that <history> <verdict>
    Given the clock of a worker said this at its starts: "<starts>"
    When the clock battery of a physical worker is checked
    Then the check is "worker:clock-battery"
    And the check <verdict>
    And the summary of the check contains "<summary>"

    Examples:
      | history                                | starts                                                                     | verdict | summary                                                   |
      | kept its time                          | 2026-12-01T08:00:00Z, 2026-12-09T08:00:00Z, 2026-12-28T08:00:00Z           | passes  | at every start in the journal (3)                         |
      | went from local time to UTC            | 2026-12-28T17:00:00Z, 2026-12-28T10:05:00Z                                 | passes  | at every start in the journal (2)                         |
      | was set back by the last outage        | 2026-12-26T18:56:41Z, 1970-01-01T00:07:41Z                                 | warns   | HARDWARE_CLOCK_BATTERY_EMPTY: this worker started with its clock at 1970-01-01, |
      | was set back, and restarted since      | 2026-12-26T18:56:41Z, 1970-01-01T00:07:41Z, 2026-12-29T03:00:00Z           | warns   | at 1970-01-01                                             |
      | was set back at the only start known   | 1970-01-01T00:01:24Z                                                       | warns   | at 1970-01-01                                             |
      | returns to the day the board was made  | 2026-12-26T18:56:41Z, 2026-03-02T00:00:07Z                                 | warns   | at 2026-03-02                                             |
      | was set back twice                     | 2026-12-26T18:56:41Z, 2000-01-01T00:00:05Z, 2025-01-01T00:00:05Z           | warns   | at 2025-01-01                                             |

  Rule: A power-loss test recorded since, and a start that had the time, end the warning
    A restart keeps the power on, so it says nothing about the battery.

    Scenario Outline: One whose test <when> <verdict>
      Given the clock of a worker said this at its starts: "<starts>"
      And fleet.json records a power-loss test of that worker on "<tested>"
      When the clock battery of a physical worker is checked
      Then the check <verdict>

      Examples:
        | when                                     | tested     | starts                                                                     | verdict |
        | followed a new battery                   | 2026-12-30 | 2026-12-26T18:56:41Z, 1970-01-01T00:07:41Z, 2026-12-31T04:00:00Z           | passes  |
        | is older than the outage that set it back | 2026-12-20 | 2026-12-26T18:56:41Z, 1970-01-01T00:07:41Z, 2026-12-31T04:00:00Z          | warns   |
        | started it with a clock set back         | 2026-12-30 | 2026-12-26T18:56:41Z, 1970-01-01T00:07:41Z                                 | warns   |
        | is followed by another outage            | 2026-12-30 | 2026-12-26T18:56:41Z, 1970-01-01T00:07:41Z, 2026-12-31T04:00:00Z, 1970-01-01T00:00:09Z | warns   |

  Rule: What the journal does not say is no finding

    Scenario: A journal without a start says nothing
      Given the clock of a worker said this at its starts: ""
      When the clock battery of a physical worker is checked
      Then the check is skipped
      And the summary of the check contains "CLOCK_BATTERY_UNOBSERVED"

    Scenario: A virtual worker has no battery
      When the clock battery of a virtual worker is checked
      Then the check is not applicable
