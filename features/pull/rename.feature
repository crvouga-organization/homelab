Feature: A renamed worker takes its new id through the pull
  A worker is told its id by its own pull unit, so after a rename it still
  calls itself by the old one, and the release it runs may know nothing of
  renames. The deployment therefore names it by the id it answers to, and the
  configuration in it says what it is called now (`renamedFrom`). Converging
  that deployment rewrites the unit; nothing is pushed over SSH.

  Background:
    Given a pull bucket and a worker "worker-old"
    And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"workers":[{"id":"worker-old"},{"id":"worker-two"}]}'
    And worker "worker-old" has already reconciled at "2026-12-01T10:00:00.000Z"

  Rule: The worker takes the deployment under its old id

    Scenario: The canary is named by the id it still has
      Given the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with "worker-old" renamed to "worker-new" as the canary
      Then the published canary is "worker-old"
      When worker "worker-old" reconciles at "2026-12-01T10:02:00.000Z"
      Then the reconcile outcome is "applied"
      And worker "worker-new"'s installed configuration declares it

    Scenario: The other workers go on once the canary converged under its old id
      Given the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with "worker-old" renamed to "worker-new" as the canary
      And worker "worker-old" has already reconciled at "2026-12-01T10:02:00.000Z"
      When worker "worker-two" reconciles at "2026-12-01T10:03:00.000Z"
      Then the reconcile outcome is "applied"

    Scenario: A parked worker is parked under both ids
      Given the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with "worker-old" renamed to "worker-new" as the parked worker
      Then the published parked workers are "worker-new, worker-old"

    Scenario Outline: The converge a worker starts as "<argument>" gives it the declared id
      Given the machine's configuration says "worker-one" was renamed from "worker-old"
      When node-converge is started for "<argument>"
      Then everything it writes is for "<node>"

      Examples:
        | argument   | node       |
        | worker-old | worker-one |
        | worker-one | worker-one |
        | worker-two | worker-two |

  Rule: The worker reports under its new id as soon as it has it

    Background:
      Given the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with "worker-old" renamed to "worker-new" as the canary
      And worker "worker-old" has already reconciled at "2026-12-01T10:02:00.000Z"
      And the converge of worker "worker-old" rewrote its pull unit to "worker-new"

    Scenario: The next pull does not wait for the drift check
      When worker "worker-new" reconciles at "2026-12-01T10:04:00.000Z"
      Then the reconcile outcome is "applied"
      And worker "worker-new" reported status "converged" for the current deployment

    Scenario: The pull after that has nothing to do
      Given worker "worker-new" has already reconciled at "2026-12-01T10:04:00.000Z"
      When worker "worker-new" reconciles at "2026-12-01T10:06:00.000Z"
      Then the reconcile outcome is "up-to-date"

    Scenario: Until then the fleet's overview shows it by its last report
      When the timer has stopped and the overview for "worker-new" is inspected at "2026-12-01T10:03:00.000Z"
      Then the overview says "worker-new" is "converged"

    Scenario: A worker that waits for the canary under its new id is not taken for one that is gone
      Given the manager published revision "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" with "worker-old" renamed to "worker-new" and another canary, "worker-two"
      And worker "worker-new" waited for the canary at "2026-12-01T15:00:00Z"
      When the timer has stopped and the overview for "worker-new" is inspected at "2026-12-01T17:00:00Z"
      Then the pull overview counts are:
        | worker     | state   |
        | worker-new | pending |

    Scenario: Other workers accept the canary's report under either id
      Given worker "worker-new" has already reconciled at "2026-12-01T12:30:00.000Z"
      When worker "worker-two" reconciles at "2026-12-01T13:00:00.000Z"
      Then the reconcile outcome is "applied"

    Scenario: The next deployment names the canary by its new id
      Given worker "worker-new" has already reconciled at "2026-12-01T10:04:00.000Z"
      When the manager publishes revision "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" with "worker-old" renamed to "worker-new" as the canary
      Then the published canary is "worker-new"

  Rule: The manager waits for the worker whichever id it reports under

    Scenario: A report under the old id is the renamed worker's
      Given the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with "worker-old" renamed to "worker-new" as the canary
      And worker "worker-old" reconciles
      When the manager waits for worker "worker-new"
      Then the manager confirms the worker pulled the deployment
