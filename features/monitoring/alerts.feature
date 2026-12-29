Feature: Every enrolled machine has the declared alerts on the hub
  The alerts and their thresholds are in ansible/monitoring/policy.json. After
  a machine is enrolled the manager compares them with what the hub holds for
  its own account and writes only what differs, so a hub that was rebuilt gets
  them back and a repeat changes nothing. An alert homelab does not declare
  belongs to a person.

  Background:
    Given a hub of release "0.21.2" whose key is "ssh-ed25519 fixture"
    And the hub already lists these system records:
      """
      [{"id":"abcdefghijklmno","info":{"t":16}}]
      """

  Scenario: A machine without alerts gets every declared one
    The hub compares a load average with an absolute number: 75% of 16 threads
    is 12.
    When the alerts of the machine "devbox" are converged
    Then the check "beszel:alerts" passes
    And the hub holds exactly these alerts:
      | name          | value | min |
      | Disk          | 75    | 10  |
      | LoadAvg15     | 12    | 15  |
      | Memory        | 90    | 10  |
      | Status        | 0     | 10  |
      | SystemdFailed | 0     | 0   |
      | Temperature   | 78    | 2   |

  Scenario: Converging again writes nothing
    Given the alerts of the machine "devbox" were converged
    When the alerts of the machine "devbox" are converged
    Then the check "beszel:alerts" passes
    And 6 alerts were written to the hub in all

  Scenario: Only a declared alert that differs is written, and a person's own stays
    Given the alerts of the machine "devbox" were converged
    And a person sets these alerts in the hub:
      | name    | value | min |
      | Disk    | 95    | 10  |
      | Battery | 20    | 5   |
    When the alerts of the machine "devbox" are converged
    Then the hub holds exactly these alerts:
      | name          | value | min |
      | Battery       | 20    | 5   |
      | Disk          | 75    | 10  |
      | LoadAvg15     | 12    | 15  |
      | Memory        | 90    | 10  |
      | Status        | 0     | 10  |
      | SystemdFailed | 0     | 0   |
      | Temperature   | 78    | 2   |
    And 7 alerts were written to the hub in all
    And nothing was deleted from the hub

  Scenario: Before the first sample only the alert relative to the threads waits
    Given the hub already lists these system records:
      """
      [{"id":"abcdefghijklmno","info":null}]
      """
    When the alerts of the machine "devbox" are converged
    Then the check "beszel:alerts" warns with "BESZEL_ALERTS_PENDING"
    And the hub holds exactly these alerts:
      | name          | value | min |
      | Disk          | 75    | 10  |
      | Memory        | 90    | 10  |
      | Status        | 0     | 10  |
      | SystemdFailed | 0     | 0   |
      | Temperature   | 78    | 2   |

  Scenario: An alert the hub accepts and does not keep is reported
    The hub answers success for a system the account may not access.
    Given the hub keeps no alert it is sent
    When the alerts of the machine "devbox" are converged
    Then the check "beszel:alerts" warns with "BESZEL_ALERTS_UNSET"

  Scenario Outline: A machine the hub holds <times> gets no alert
    Given the hub already lists these system records:
      """
      <records>
      """
    When the alerts of the machine "devbox" are converged
    Then the check "beszel:alerts" warns with "BESZEL_ALERTS_UNSET"
    And nothing was written to the hub

    Examples:
      | times        | records                                             |
      | not at all   | []                                                  |
      | twice        | [{"id":"abcdefghijklmno"},{"id":"abcdefghijklmnp"}] |
