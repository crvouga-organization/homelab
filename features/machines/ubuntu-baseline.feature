Feature: A cold worker has a bounded installation budget and a clear timeout
  Downloading cold snapshot indexes can take more than fifteen minutes.
  The baseline has thirty minutes; a deadline remains a failure, distinct
  from a playbook that exits with an error. No subprocess output is reported.

  Background:
    Given a fresh Ubuntu baseline fixture

  Scenario: A cold baseline receives thirty minutes
    Given every other command succeeds
    When the Ubuntu baseline is applied
    Then the baseline command has a deadline of 1800000 milliseconds
    And the check passes

  Scenario: Reaching the installation deadline reports a timeout without raw output
    Given every command times out, printing "PRIVATE_SENTINEL" on both streams
    When the Ubuntu baseline is applied
    Then the check fails
    And the summary of the check is "UBUNTU_BASELINE_TIMEOUT"
    And the remedy of the check contains "snapshot connectivity"
    And the baseline report contains no "PRIVATE_SENTINEL"

  Scenario Outline: A playbook that stopped on <stop> is reported as <code>
    Given every other command fails printing FAILED! msg: <stop>; PRIVATE_SENTINEL
    When the Ubuntu baseline is applied
    Then the check fails
    And the summary of the check is "<code>"
    And the remedy of the check contains "<remedy>"
    And the baseline report contains no "PRIVATE_SENTINEL"

    Examples:
      | stop               | code                       | remedy                                    |
      | APT_LOCK_CONTENDED | APT_LOCK_CONTENDED         | the first update of a new machine         |
      | APT_STATE_BROKEN   | APT_STATE_BROKEN           | sudo dpkg --audit                         |
      | a failed task      | UBUNTU_BASELINE_INCOMPLETE | to see the task that stops                |
