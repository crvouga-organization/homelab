Feature: A release reaches the fleet through its canaries
  Canary workers take the newest release first. Every other worker takes it
  only after each canary has reported that release healthy in the bucket for
  the whole soak period. A canary that fails leaves the rest of the fleet on
  the release it already runs.

  Background:
    Given the newest release was built from the commit "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    And the soak period is 30 minutes
    And the time is "2026-12-20T12:00:00Z"

  Scenario: Without canaries every worker applies the release
    Given no worker is a canary
    When "worker-b" decides about the release
    Then it applies the release because there are "no-canaries"

  Scenario: A canary applies the release as soon as it sees it
    Given "worker-a" is a canary
    When "worker-a" decides about the release
    Then it applies the release because it is a "canary"

  Scenario: Other workers wait for a canary that has not reported the release
    Given "worker-a" is a canary
    And "worker-a" last reported the commit "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" converged at "2026-12-20T11:00:00Z"
    When "worker-b" decides about the release
    Then it waits because "canary-pending" for "worker-a"

  Scenario: Other workers wait for a canary that has reported nothing
    Given "worker-a" is a canary
    When "worker-b" decides about the release
    Then it waits because "canary-pending" for "worker-a"

  Scenario: Other workers wait while the canary is still soaking
    Given "worker-a" is a canary
    And "worker-a" reported the release converged at "2026-12-20T11:45:00Z", verified at "2026-12-20T11:59:00Z"
    When "worker-b" decides about the release
    Then it waits until "2026-12-20T12:15:00Z" because it is "soaking"

  Scenario: Other workers apply once the canary has soaked
    Given "worker-a" is a canary
    And "worker-a" reported the release converged at "2026-12-20T11:20:00Z", verified at "2026-12-20T11:59:00Z"
    When "worker-b" decides about the release
    Then it applies the release because it is "promoted"

  Scenario: Every canary must have soaked
    Given "worker-a" is a canary
    And "worker-c" is a canary
    And "worker-a" reported the release converged at "2026-12-20T11:00:00Z", verified at "2026-12-20T11:59:00Z"
    And "worker-c" reported the release converged at "2026-12-20T11:50:00Z", verified at "2026-12-20T11:59:00Z"
    When "worker-b" decides about the release
    Then it waits until "2026-12-20T12:20:00Z" because it is "soaking"

  Scenario: A failed canary holds the rest of the fleet
    Given "worker-a" is a canary
    And "worker-c" is a canary
    And "worker-a" reported the release failed at "2026-12-20T11:59:00Z"
    And "worker-c" reported the release converged at "2026-12-20T11:00:00Z", verified at "2026-12-20T11:59:00Z"
    When "worker-b" decides about the release
    Then it is held because "canary-failed" for "worker-a"

  Scenario: A canary that stopped verifying does not clear the release
    The drift check refreshes a healthy canary's report every hour. A report
    older than two drift intervals says nothing about the canary now.
    Given "worker-a" is a canary
    And "worker-a" reported the release converged at "2026-12-20T05:00:00Z", verified at "2026-12-20T07:00:00Z"
    When "worker-b" decides about the release
    Then it waits because "canary-pending" for "worker-a"

  Scenario: A parked canary does not clear the release
    Given "worker-a" is a canary
    And "worker-a" reported the release parked at "2026-12-20T11:59:00Z"
    When "worker-b" decides about the release
    Then it waits because "canary-pending" for "worker-a"
