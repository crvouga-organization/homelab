Feature: The wear of a worker's drives is measured
  Agents build, clone and install around the clock, and an SSD takes only so
  many writes. A drive that would be used up within the year is reported
  while there is still time to move what writes or to order another.

  Scenario: A virtual worker has no drive of its own to measure
    Given every command fails
    When the drives of a virtual worker are checked
    Then the check is "worker:drive-health"
    And the check is not applicable
    And 0 commands ran

  Scenario: A physical worker without an NVMe drive has nothing to measure
    Given these commands answer:
      | command                                         | answer                                                         |
      | sudo -n /usr/sbin/smartctl --json=c --scan-open | prints {"devices":[{"name":"/dev/sda","protocol":"SCSI"}]}      |
    When the drives of a physical worker are checked
    Then the check is not applicable

  Rule: An NVMe drive is judged by its own counters and the thresholds of the policy

    Background:
      Given these commands answer:
        | command                                         | answer                                                          |
        | sudo -n /usr/sbin/smartctl --json=c --scan-open | prints {"devices":[{"name":"/dev/nvme0","protocol":"NVMe"}]}     |

    Scenario Outline: A drive with <condition> <verdict>
      Given the command "sudo -n /usr/sbin/smartctl --json=c --health --attributes /dev/nvme0" <exit> {"nvme_smart_health_information_log":{"critical_warning":<critical>,"available_spare":<spare>,"available_spare_threshold":10,"percentage_used":<used>,"data_units_written":43203242,"power_on_hours":<hours>,"media_errors":<errors>}}
      When the drives of a physical worker are checked
      Then the check <verdict>
      And the summary of the check contains "<summary>"

      Examples:
        | condition                         | exit           | critical | spare | used | hours | errors | verdict | summary                                   |
        | little wear                       | prints         | 0        | 100   | 10   | 4915  | 0      | passes  | 22.1 TB written in 4915 powered-on hours  |
        | too little wear to project        | prints         | 0        | 100   | 1    | 20    | 0      | passes  | 1% of its rated endurance used            |
        | a year of writes used in days     | prints         | 0        | 100   | 18   | 282   | 0      | warns   | about 53 powered-on days left             |
        | most of its endurance used slowly | prints         | 0        | 100   | 85   | 90000 | 0      | warns   | DRIVE_WORN                                |
        | all of its endurance used         | prints         | 0        | 100   | 100  | 90000 | 0      | fails   | worn out                                  |
        | a critical warning                | fails printing | 4        | 100   | 5    | 9000  | 0      | fails   | critical warning                          |
        | no spare left                     | fails printing | 0        | 10    | 5    | 9000  | 0      | fails   | spare exhausted                           |
        | media errors                      | prints         | 0        | 100   | 5    | 9000  | 3      | fails   | 3 media errors                            |

    Scenario: A drive that cannot be read is a warning, not a pass
      Given the command "sudo -n /usr/sbin/smartctl --json=c --health --attributes /dev/nvme0" fails
      When the drives of a physical worker are checked
      Then the check warns
      And the summary of the check contains "DRIVE_HEALTH_UNMEASURED nvme0"
