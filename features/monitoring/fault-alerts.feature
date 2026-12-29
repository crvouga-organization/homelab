@agent-box @slow
Feature: A fault of a worker becomes an alert of the monitoring hub
  A worker shows what is wrong with it as failed services, which is all the hub
  takes from it (features/pull/faults.feature). Here the pinned hub watches a
  disposable Ubuntu machine through the pinned agent, so a release of Beszel
  that no longer reads those services, or no longer alerts on them, fails here.
  Only the waiting is cut short: the services start every quarter of an hour
  and the agent looks at them every ten minutes. Runs only when
  HOMELAB_TEST_AGENT_BOX is set, because it downloads the hub and the agent.

  Background:
    Given a worker that the monitoring hub watches with the declared alerts

  Scenario: The hub alerts on a drive that wears out
    When a converge of that worker finds "DRIVE_WEARING_FAST" with "worker:drive-health"
    Then the hub alerts on a failed service of the worker
    And the only one it shows as failed is "homelab-fault@drives"
    And that service logged "worker:drive-health DRIVE_WEARING_FAST"

  Scenario: The alert ends with the fault
    Given a converge of that worker found "DRIVE_WEARING_FAST" with "worker:drive-health"
    And the hub alerts on a failed service of the worker
    When a converge of that worker finds nothing with "worker:drive-health"
    Then the hub no longer alerts on a failed service of the worker
