Feature: The anchor watches the fleet
  It stores the heartbeat and notifies while the manager sleeps, from what the
  workers report to the bucket and which of them the tailnet sees. It logs in
  to none of them.

  Background:
    Given the fleet names the anchor "worker-two"
    And the manager published the commit "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    And "worker-one" reported the deployment converged at "2026-12-20T11:50:00Z"
    And "worker-two" reported the deployment converged at "2026-12-20T11:50:00Z"

  Scenario: Every worker is well
    When the pull agent of "worker-two" wakes at "2026-12-20T12:00:00Z"
    Then the bucket holds a heartbeat from "2026-12-20T12:00:00Z"
    And the watcher finds these failing checks:
      | worker     | failing |
      | worker-one |         |
      | worker-two |         |

  Scenario: The manager is not watched: it may sleep
    When the pull agent of "worker-two" wakes at "2026-12-20T12:00:00Z"
    Then the watcher says nothing of "manager-mac"

  Scenario: A worker that is off is noticed at the next watch
    Given the tailnet does not see "worker-one"
    When the pull agent of "worker-two" wakes at "2026-12-20T12:00:00Z"
    Then the watcher finds these failing checks:
      | worker     | failing       |
      | worker-one | worker:online |
      | worker-two |               |

  Scenario: A tailnet that does not answer says nothing about a worker
    Given Tailscale does not answer
    When the pull agent of "worker-two" wakes at "2026-12-20T12:00:00Z"
    Then the watcher finds these failing checks:
      | worker     | failing |
      | worker-one |         |
      | worker-two |         |

  Scenario: A worker that stopped pulling is unhealthy
    When the pull agent of "worker-two" wakes at "2026-12-20T14:30:00Z"
    Then the watcher finds these failing checks:
      | worker     | failing          |
      | worker-one | worker:pull-sync |
      | worker-two | worker:pull-sync |

  Scenario: What a worker's own pull found is what the watcher sees
    Given "worker-one" reported the check "t3:health" failing at "2026-12-20T11:55:00Z"
    When the pull agent of "worker-two" wakes at "2026-12-20T12:00:00Z"
    Then the watcher finds these failing checks:
      | worker     | failing                     |
      | worker-one | t3:health, worker:pull-sync |
      | worker-two |                             |

  Scenario: A parked worker is not watched
    Given the manager published the commit "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with "worker-one" parked
    And "worker-one" reported the deployment parked at "2026-12-20T11:55:00Z"
    And "worker-two" reported the deployment converged at "2026-12-20T11:55:00Z"
    And the tailnet does not see "worker-one"
    When the pull agent of "worker-two" wakes at "2026-12-20T12:00:00Z"
    Then the watcher finds these failing checks:
      | worker     | failing |
      | worker-one |         |
      | worker-two |         |

  Scenario: A parked worker that was switched off long ago is not watched either
    A machine that is off reports nothing, so its last report grows stale.
    Given the manager published the commit "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with "worker-one" parked
    And "worker-two" reported the deployment converged at "2026-12-20T11:55:00Z"
    And the tailnet does not see "worker-one"
    When the pull agent of "worker-two" wakes at "2026-12-20T12:00:00Z"
    Then the watcher finds these failing checks:
      | worker     | failing |
      | worker-one |         |
      | worker-two |         |

  Scenario Outline: It watches every 15 minutes: woken <later>, it <does>
    Given the pull agent of "worker-two" woke at "2026-12-20T12:00:00Z"
    When the pull agent of "worker-two" wakes at "<later>"
    Then the bucket holds a heartbeat from "<heartbeat>"

    Examples:
      | later                | does          | heartbeat            |
      | 2026-12-20T12:14:00Z | leaves it     | 2026-12-20T12:00:00Z |
      | 2026-12-20T12:15:00Z | watches again | 2026-12-20T12:15:00Z |

  Scenario Outline: Releases that have failed for <time> <effect>
    One failed look is a hiccup. An anchor that cannot publish for hours has
    stopped updating the fleet, and whoever is notified hears of it.
    Given the anchor is told to follow releases
    And looking for a release breaks
    And the pull agent of "worker-two" woke at "2026-12-20T12:00:00Z"
    And "worker-one" reported the deployment converged at "<reported>"
    And "worker-two" reported the deployment converged at "<reported>"
    When the pull agent of "worker-two" wakes at "<later>"
    Then the watcher finds these failing checks:
      | worker     | failing   |
      | worker-one |           |
      | worker-two | <failing> |

    Examples:
      | time        | effect                 | reported             | later                | failing         |
      | an hour     | do not make it unwell  | 2026-12-20T12:55:00Z | 2026-12-20T13:00:00Z |                 |
      | three hours | make the anchor unwell | 2026-12-20T14:55:00Z | 2026-12-20T15:00:00Z | anchor:releases |

  Scenario: A release that fails does not keep it from watching
    Given the anchor is told to follow releases
    And looking for a release breaks
    When the pull agent of "worker-two" wakes at "2026-12-20T12:00:00Z"
    Then the bucket holds a heartbeat from "2026-12-20T12:00:00Z"
    And the anchor recorded the failure "ANCHOR_RELEASE_FAILED"

  Rule: A watch that tells nobody is reported, and tries again
    Nobody reads the anchor's journal, so what the watch could not do is kept
    in the bucket, where check finds it.

    Scenario Outline: A change nobody was told of, because of a webhook <fault>, is told at the next watch
      Given the fleet notifies a webhook <fault>
      And the tailnet does not see "worker-one"
      And the pull agent of "worker-two" woke at "2026-12-20T12:00:00Z"
      And the fleet notifies a webhook that answers
      When the pull agent of "worker-two" wakes at "2026-12-20T12:15:00Z"
      Then the webhook was told "degraded worker-one"
      And the anchor recorded that its watch failed ""

      Examples:
        | fault                                |
        | that does not answer                 |
        | whose address the anchor cannot read |

    Scenario Outline: A watch with a webhook <fault> is recorded as failing
      Given the fleet notifies a webhook <fault>
      And the tailnet does not see "worker-one"
      When the pull agent of "worker-two" wakes at "2026-12-20T12:00:00Z"
      Then the anchor recorded that its watch failed "notify:webhook"
      And the journal of the anchor names "notify:webhook"
      And the bucket holds a heartbeat from "2026-12-20T12:00:00Z"

      Examples:
        | fault                                |
        | that does not answer                 |
        | whose address the anchor cannot read |

    Scenario: A worker that is unwell is not a failure of the watch
      Given the fleet notifies a webhook that answers
      And "worker-one" reported the check "t3:health" failing at "2026-12-20T11:55:00Z"
      When the pull agent of "worker-two" wakes at "2026-12-20T12:00:00Z"
      Then the webhook was told "degraded worker-one"
      And the anchor recorded that its watch failed ""
      And the journal of the anchor is empty
