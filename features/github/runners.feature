Feature: Self-hosted runners follow GitHub's scale set and the fleet's placement
  GitHub's scale-set listener decides how many runners to run. The worker is
  the one the fleet's existing placement already chooses. Nothing here ranks
  jobs or workers a second time.

  Scenario: The host answer is the worker and the spare slots placement reported
    Given the fleet declares a runner scale set
    And placement chooses "worker-one" with spare slots 2 and 1
    When the runner host is asked
    Then the runner host is "worker-one" with capacity 3
    And the next runner name is "hl.worker-one.1"

  Scenario: A start sends the jit config on the helper's stdin and the report omits it
    Given the fleet declares a runner scale set
    When a runner named "hl.worker-one.1" is started on "worker-one" with jit config "JITSECRETVALUE"
    Then the helper's stdin contains "JITSECRETVALUE"
    And the report does not contain "JITSECRETVALUE"
    And the helper command does not contain "JITSECRETVALUE"

  Scenario: A dry run plans the scale set and mints nothing
    Given the fleet declares a runner scale set
    And placement chooses "worker-one" with spare slots 1
    When the runner listener is planned
    Then the plan names scale set "homelab" for "example-org"
    And the listener was not started
    And the App key was not read
