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

  Scenario: A playbook error remains distinct from a deadline
    Given every other command fails saying PRIVATE_SENTINEL
    When the Ubuntu baseline is applied
    Then the check fails
    And the summary of the check is "UBUNTU_BASELINE_INCOMPLETE"
    And the baseline report contains no "PRIVATE_SENTINEL"

Scenario Outline: A package lock held past the wait reports the lock, however it is worded
    Unattended updates hold the lock while they install; the next converge
    goes on, so the failure names the lock and not an incomplete baseline.
    Given every other command fails printing "<message>"
    When the Ubuntu baseline is applied
    Then the check fails
    And the summary of the check is "APT_LOCK_HELD"
    And the remedy of the check contains "unattended updates may be installing"
    And the baseline report contains no "PRIVATE_SENTINEL"

    Examples:
      | message                                                                                                                 |
      | E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 4242 (unattended-upgrade)                      |
      | E: Unable to acquire the dpkg frontend lock (/var/lib/dpkg/lock-frontend), is another process using it?                  |
      | E: Unable to lock the administration directory (/var/lib/dpkg/), is another process using it?                            |
      | dpkg: error: dpkg frontend lock was locked by another process with pid 4242                                             |
      | fatal: APT_LOCK_HELD; another package process holds the dpkg lock past the wait; PRIVATE_SENTINEL                         |
