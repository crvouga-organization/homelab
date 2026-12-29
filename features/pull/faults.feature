Feature: A worker shows what is wrong with it as failed services
  The monitoring hub lists the failed services of a machine and alerts on them.
  It takes no other finding. So a worker has a service for each kind of fault,
  which fails while homelab knows of one and says which it is.

  Background:
    Given a pull bucket and a worker "worker-one"
    And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v1"}'

  Rule: A fault its checks find fails the service of its kind

    Scenario Outline: <fault> belongs to the <kind>
      Given the check "<check>" of the worker <finds> "<fault> (what was measured)"
      When worker "worker-one" reconciles
      Then the service of a fault in the <kind> fails with "<check> <fault>"
      And no other service of a fault fails

      Examples:
        | check                  | finds      | fault                         | kind     |
        | worker:drive-health    | warns with | DRIVE_WEARING_FAST            | drives   |
        | worker:drive-health    | fails with | DRIVE_FAILING                 | drives   |
        | worker:hardware-health | warns with | DRIVE_WRITE_BUDGET_EXCEEDED   | drives   |
        | worker:hardware-health | fails with | HARDWARE_GPU_MISSING          | gpu      |
        | worker:hardware-health | warns with | HARDWARE_MEMORY_ECC_CORRECTED | hardware |
        | worker:units           | warns with | WORKER_UNITS_FAILED           | services |

    Scenario Outline: <what> is no fault for the hub
      Given the check "<check>" of the worker <finds> "<code> (what was measured)"
      When worker "worker-one" reconciles
      Then no service of a fault fails

      Examples:
        | what                                   | check                  | finds      | code                    |
        | Heat, which has an alert of its own    | worker:hardware-health | warns with | HARDWARE_RUNNING_HOT    |
        | Heat near the limit                    | worker:hardware-health | fails with | HARDWARE_OVERHEATING    |
        | A warm drive                           | worker:drive-health    | warns with | DRIVE_HOT               |
        | A reading that is missing              | worker:drive-health    | warns with | DRIVE_HEALTH_UNMEASURED |
        | A power cut of last week               | worker:hardware-health | warns with | DRIVE_UNSAFE_SHUTDOWNS  |
        | A package that waits for its new pin   | worker:package:sudo    | warns with | PACKAGE_NEWER_THAN_PIN  |
        | A fault that a check says is not there | worker:drive-health    | passes with | DRIVE_FAILING          |

    Scenario: One check can find faults of two kinds
      Given the check "worker:hardware-health" of the worker warns with "HARDWARE_GPU_LINK_NARROW (x4 of x8), HARDWARE_GUARD_STALE"
      When worker "worker-one" reconciles
      Then the service of a fault in the gpu fails with "worker:hardware-health HARDWARE_GPU_LINK_NARROW"
      And the service of a fault in the hardware fails with "worker:hardware-health HARDWARE_GUARD_STALE"

  Rule: A fault stands until its check runs again

    Background:
      Given the check "worker:drive-health" of the worker warns with "DRIVE_WEARING_FAST (what was measured)"
      And worker "worker-one" converged with that

    Scenario: What the check no longer finds is gone
      Given the check "worker:drive-health" of the worker passes with "Every drive is well."
      When worker "worker-one" is forced to reconcile
      Then no service of a fault fails

    Scenario: A check that a newer release no longer has leaves no fault behind
      Given the worker no longer has the check "worker:drive-health"
      When worker "worker-one" is forced to reconcile
      Then no service of a fault fails

    Scenario: A converge that fails still says what its checks found
      Given the check "worker:drive-health" of the worker passes with "Every drive is well."
      And the check "git:identity" of the worker fails with "GIT_IDENTITY_UNSET"
      When worker "worker-one" is forced to reconcile
      Then no service of a fault fails

    Scenario: A converge that stops before the checks says nothing about the drives
      Given worker "worker-one" cannot converge
      When worker "worker-one" is forced to reconcile
      Then the service of a fault in the drives fails with "worker:drive-health DRIVE_WEARING_FAST"
      And no other service of a fault fails

  Rule: A worker that cannot converge has a fault of its own

    Background:
      Given worker "worker-one" cannot converge

    Scenario: A failure that the next attempts may mend is no fault yet
      Given worker "worker-one" failed to converge 1 time in a row
      When worker "worker-one" is forced to reconcile
      Then no service of a fault fails

    Scenario: The third failure in a row is one
      Given worker "worker-one" failed to converge 2 times in a row
      When worker "worker-one" is forced to reconcile
      Then the service of a fault in the converge fails with "worker:pull-sync"

    Scenario: So is the third in a row to get the release
      Given worker "worker-one" can converge again
      And the bucket lost the bundle of the revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      And worker "worker-one" failed to converge 2 times in a row
      When worker "worker-one" is forced to reconcile
      Then the service of a fault in the converge fails with "worker:pull-sync"

    Scenario: The next deployment, which fails as well, does not end it
      Given worker "worker-one" failed to converge 3 times in a row
      And the manager published revision "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" with config '{"version":3,"mark":"v1"}'
      When worker "worker-one" is forced to reconcile
      Then the service of a fault in the converge fails with "worker:pull-sync"

    Scenario: It ends when the worker converges
      Given worker "worker-one" failed to converge 3 times in a row
      And worker "worker-one" can converge again
      When worker "worker-one" is forced to reconcile
      Then no service of a fault fails

  Rule: A worker whose pull has nothing to converge is still looked after
    The service of the converge also fails once no pull has ended for three
    hours: its timer stopped, or the bucket does not answer. A worker converges
    at least once an hour, except where it is meant to wait.

    Scenario Outline: One that <waits> counts as looked after
      Given worker "worker-one" has already reconciled at "2026-12-01T10:00:00.000Z"
      And the manager published revision "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" with <why>
      When worker "worker-one" reconciles at "2026-12-01T18:00:00.000Z"
      Then the last pull of worker "worker-one" is said to have ended at "2026-12-01T18:00:00.000Z"

      Examples:
        | waits                | why                         |
        | waits for the canary | canary "worker-two"         |
        | is parked            | parked workers "worker-one" |

    Scenario: A worker that never converged has nothing to say
      Then no service of a fault fails
