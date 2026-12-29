Feature: The fleet tells someone when a worker becomes unhealthy
  notify runs check --workers, compares what it sees with the
  previous run and notifies the targets fleet.json names under "notify" when a
  worker changes between ready and degraded, or needs attention for something
  else than before. A notification carries node and check IDs and homelab's
  own codes only: never a secret, the address of a target or what a command
  printed. Every run also leaves a heartbeat in the bucket, which a check off
  the manager reads.

  Background:
    Given a webhook receiver on this machine
    And the bucket is a directory
    And the fleet configuration says:
      """
      { "notify": { "targets": ["webhook"], "repeatHours": 24 } }
      """

  Rule: A notification is sent on a transition only

    Scenario: Losing the desktop credential degrades a worker until it is readable again
      When the watcher runs at these times, while check sees these failing checks:
        | time                 | worker-a              | worker-b |
        | 2026-11-11T00:00:00Z |                       |          |
        | 2026-11-11T00:15:00Z | worker:rdp-credential |          |
        | 2026-11-11T00:30:00Z |                       |          |
      Then the webhook receiver got, in order:
        | event     | node     | checks                |
        | degraded  | worker-a | worker:rdp-credential |
        | recovered | worker-a |                       |

    Scenario: Stopping a worker sends one notification, and recovering one more
      When the watcher runs at these times, while check sees these failing checks:
        | time                 | worker-a                                       | worker-b |
        | 2026-11-11T00:00:00Z |                                                |          |
        | 2026-11-11T00:15:00Z | tailscale:reachability, worker:service:docker  |          |
        | 2026-11-11T00:30:00Z | tailscale:reachability, worker:service:docker  |          |
        | 2026-11-11T00:45:00Z | tailscale:reachability                         |          |
        | 2026-11-11T01:00:00Z |                                                |          |
        | 2026-11-11T01:15:00Z |                                                |          |
        | 2026-11-12T01:15:00Z |                                                |          |
      Then the webhook receiver got, in order:
        | event     | node     | checks                                        |
        | degraded  | worker-a | tailscale:reachability, worker:service:docker |
        | recovered | worker-a |                                               |
      And nothing the receiver got contains "PRIVATE"

    Scenario: A worker that stays degraded is mentioned again after the repeat interval
      When the watcher runs at these times, while check sees these failing checks:
        | time                 | worker-a      |
        | 2026-11-11T00:00:00Z | worker:ubuntu |
        | 2026-11-11T12:00:00Z | worker:ubuntu |
        | 2026-11-12T00:00:00Z | worker:ubuntu |
        | 2026-11-12T00:15:00Z | worker:ubuntu |
      Then the webhook receiver got, in order:
        | event          | node     | checks        |
        | degraded       | worker-a | worker:ubuntu |
        | still-degraded | worker-a | worker:ubuntu |

    Scenario: Another failure of a degraded worker is told, once until it is ready again
      When the watcher runs at these times, while check sees these failing checks:
        | time                 | worker-a                     |
        | 2026-11-11T00:00:00Z | worker:ubuntu                |
        | 2026-11-11T00:15:00Z | worker:ubuntu, worker:online |
        | 2026-11-11T00:30:00Z | worker:ubuntu                |
        | 2026-11-11T00:45:00Z | worker:ubuntu, worker:online |
        | 2026-11-11T01:00:00Z |                              |
        | 2026-11-11T01:15:00Z | worker:online                |
      Then the webhook receiver got, in order:
        | event     | node     | checks        |
        | degraded  | worker-a | worker:ubuntu |
        | degraded  | worker-a | worker:online |
        | recovered | worker-a |               |
        | degraded  | worker-a | worker:online |

    Scenario: A fleet that is ready sends nothing and leaves a heartbeat
      Given check sees every worker ready
      When the watcher runs
      Then the receiver got 0 notifications
      And notify exits with 0 and its check "watch:heartbeat" passes
      And the bucket holds a heartbeat from "2026-11-11T00:00:00Z"

  Rule: A warning somebody has to act on is told apart from what fails
    A drive wears out, a GPU is gone, a service no longer starts: the worker
    does its work all the same. Such a warning can stand for months, and must
    hide neither an outage nor the next warning.

    Scenario Outline: <code> of "<check>" is told
      Given check warns about "<check>" on "worker-a" saying "<code> and what it measured"
      When the watcher runs
      Then the webhook receiver got, in order:
        | event   | node     | checks  | codes  |
        | warning | worker-a | <check> | <code> |

      Examples:
        | check                  | code                          |
        | worker:drive-health    | DRIVE_HOT                     |
        | worker:drive-health    | DRIVE_WEARING_FAST            |
        | worker:drive-health    | DRIVE_WORN                    |
        | worker:hardware-health | HARDWARE_RUNNING_HOT          |
        | worker:hardware-health | HARDWARE_GUARD_STALE          |
        | worker:hardware-health | HARDWARE_MEMORY_ECC_CORRECTED |
        | worker:hardware-health | HARDWARE_GPU_MISSING          |
        | worker:hardware-health | HARDWARE_GPU_MEMORY_FAILING   |
        | worker:hardware-health | DRIVE_ENDURANCE_TREND         |
        | worker:units           | WORKER_UNITS_FAILED           |
        | worker:units           | WORKER_UNITS_RESTARTING       |
        | worker:clock-battery   | HARDWARE_CLOCK_BATTERY_EMPTY  |
        | manager:battery-health | MANAGER_BATTERY_DEGRADED      |

    Scenario: A drive that fails is told as a failure only
      When the watcher runs at these times, while "worker-a" is as follows:
        | time                 | warns                          | fails                             |
        | 2026-11-11T00:00:00Z | worker:drive-health DRIVE_WORN |                                   |
        | 2026-11-11T00:15:00Z |                                | worker:drive-health DRIVE_FAILING |
      Then the webhook receiver got, in order:
        | event    | node     | checks              | codes      |
        | warning  | worker-a | worker:drive-health | DRIVE_WORN |
        | degraded | worker-a | worker:drive-health |            |

    Scenario: A check nobody requires is not told when it fails
      Given the optional check "worker:session-size" fails on "worker-a"
      When the watcher runs
      Then the receiver got 0 notifications

    Scenario: Low disk space is told before the worker fails
      Given check warns about "worker:capacity:disk" on "worker-a"
      When the watcher runs
      Then the webhook receiver got, in order:
        | event   | node     | checks               | codes |
        | warning | worker-a | worker:capacity:disk |       |

    Scenario Outline: What nobody can act on is not told: <code>
      One power cut keeps the counter of unsafe shutdowns up for a month.
      Given check warns about "<check>" on "worker-a" saying "<code>"
      When the watcher runs
      Then the receiver got 0 notifications

      Examples:
        | check                  | code                       |
        | worker:drive-health    | DRIVE_HEALTH_UNMEASURED    |
        | worker:hardware-health | HARDWARE_HEALTH_UNMEASURED |
        | worker:hardware-health | DRIVE_UNSAFE_SHUTDOWNS     |
        | worker:units           | WORKER_UNITS_UNMEASURED    |
        | t3:running-version     | T3_RESTART_PENDING         |

    Scenario: A drive that was not measured does not hide what another one warns of
      Given check warns about "worker:drive-health" on "worker-a" saying "DRIVE_HOT (temperature 67°C) nvme0: 10% of its rated endurance used; DRIVE_HEALTH_UNMEASURED nvme1."
      When the watcher runs
      Then the webhook receiver got, in order:
        | event   | node     | checks              | codes     |
        | warning | worker-a | worker:drive-health | DRIVE_HOT |

    Scenario: A drive that wears out hides neither an outage nor its end
      When the watcher runs at these times, while "worker-a" is as follows:
        | time                 | warns                                  | fails         |
        | 2026-11-11T00:00:00Z | worker:drive-health DRIVE_WEARING_FAST |               |
        | 2026-11-11T00:15:00Z | worker:drive-health DRIVE_WEARING_FAST | worker:online |
        | 2026-11-11T00:30:00Z | worker:drive-health DRIVE_WEARING_FAST |               |
      Then the webhook receiver got, in order:
        | event     | node     | checks              | codes              |
        | warning   | worker-a | worker:drive-health | DRIVE_WEARING_FAST |
        | degraded  | worker-a | worker:online       |                    |
        | recovered | worker-a |                     |                    |

    Scenario: A second warning of the same check is told by itself
      When the watcher runs at these times, while "worker-a" is as follows:
        | time                 | warns                                                             | fails |
        | 2026-11-11T00:00:00Z | worker:hardware-health HARDWARE_RUNNING_HOT                       |       |
        | 2026-11-11T00:15:00Z | worker:hardware-health HARDWARE_RUNNING_HOT, HARDWARE_GPU_MISSING |       |
      Then the webhook receiver got, in order:
        | event   | node     | checks                 | codes                |
        | warning | worker-a | worker:hardware-health | HARDWARE_RUNNING_HOT |
        | warning | worker-a | worker:hardware-health | HARDWARE_GPU_MISSING |

    Scenario: Everything that still warns is mentioned again after the repeat interval
      When the watcher runs at these times, while "worker-a" is as follows:
        | time                 | warns                                                                     | fails |
        | 2026-11-11T00:00:00Z | worker:drive-health DRIVE_WORN                                            |       |
        | 2026-11-11T12:00:00Z | worker:drive-health DRIVE_WORN; worker:units WORKER_UNITS_FAILED          |       |
        | 2026-11-12T11:45:00Z | worker:drive-health DRIVE_WORN; worker:units WORKER_UNITS_FAILED          |       |
        | 2026-11-12T12:00:00Z | worker:drive-health DRIVE_WORN; worker:units WORKER_UNITS_FAILED          |       |
      Then the webhook receiver got, in order:
        | event   | node     | checks                            | codes                           |
        | warning | worker-a | worker:drive-health               | DRIVE_WORN                      |
        | warning | worker-a | worker:units                      | WORKER_UNITS_FAILED             |
        | warning | worker-a | worker:drive-health, worker:units | DRIVE_WORN, WORKER_UNITS_FAILED |

    Scenario: Heat that comes and goes with the load is told once a day
      When the watcher runs at these times, while "worker-a" is as follows:
        | time                 | warns                                       | fails |
        | 2026-11-11T00:00:00Z | worker:hardware-health HARDWARE_RUNNING_HOT |       |
        | 2026-11-11T06:00:00Z |                                             |       |
        | 2026-11-11T12:00:00Z | worker:hardware-health HARDWARE_RUNNING_HOT |       |
        | 2026-11-11T18:00:00Z |                                             |       |
        | 2026-11-12T00:00:00Z |                                             |       |
        | 2026-11-12T06:00:00Z | worker:hardware-health HARDWARE_RUNNING_HOT |       |
        | 2026-11-12T12:00:00Z | worker:hardware-health HARDWARE_RUNNING_HOT |       |
      Then the receiver got 2 notifications

    Scenario Outline: A warning that was gone for <hours> hours <is told again>
      Given the fleet configuration says:
        """
        { "notify": { "targets": ["webhook"], "repeatHours": 0 } }
        """
      When the watcher runs at these times, while "worker-a" is as follows:
        | time                 | warns                          | fails |
        | 2026-11-11T00:00:00Z | worker:drive-health DRIVE_WORN |       |
        | 2026-11-11T00:15:00Z |                                |       |
        | <back>               | worker:drive-health DRIVE_WORN |       |
      Then the receiver got <count> notifications

      Examples:
        | hours | back                 | is told again     | count |
        | 23    | 2026-11-11T23:00:00Z | is not told again | 1     |
        | 24    | 2026-11-12T00:00:00Z | is told again     | 2     |

    Scenario: The text says what it is about
      Given an ntfy receiver on this machine
      And the fleet configuration says:
        """
        { "notify": { "targets": ["ntfy"] } }
        """
      And check warns about "worker:hardware-health" on "worker-a" saying "HARDWARE_GPU_MISSING (no NVIDIA GPU is on the PCI bus)."
      When the watcher runs
      Then the ntfy receiver got the text "homelab: worker-a needs attention: HARDWARE_GPU_MISSING (worker:hardware-health)"

  Rule: A notification no target took is sent again by the next run
    The watcher remembers a change only once somebody was told of it.

    Scenario Outline: A "<event>" that was not delivered is sent once the webhook answers
      When the watcher runs at these times, while the webhook answers as follows:
        | time                 | worker-a | answer   |
        | 2026-11-11T00:00:00Z | <before> | 200      |
        | 2026-11-11T00:15:00Z | <after>  | 500      |
        | 2026-11-11T00:30:00Z | <after>  | 500      |
        | 2026-11-11T00:45:00Z | <after>  | 200      |
        | 2026-11-11T01:00:00Z | <after>  | 200      |
      Then the webhook took these notifications last:
        | event   | node     | checks  |
        | <event> | worker-a | <after> |

      Examples:
        | event     | before        | after         |
        | degraded  |               | worker:ubuntu |
        | recovered | worker:ubuntu |               |

    Scenario: A warning that was not delivered is sent again, without what was
      Given the webhook receiver answers a warning with 500
      And the watcher ran while "worker-a" failed "worker:online" and warned "worker:drive-health DRIVE_WORN"
      And the webhook receiver answers a warning with 200
      When the watcher runs again
      Then the webhook took, in order:
        | event    | node     | checks              |
        | degraded | worker-a | worker:online       |
        | warning  | worker-a | worker:drive-health |

    Scenario: A failure that was not delivered is sent again, without the warning that was
      Given the webhook receiver answers 500
      And the webhook receiver answers a warning with 200
      And the watcher ran while "worker-a" failed "worker:online" and warned "worker:drive-health DRIVE_WORN"
      And the webhook receiver answers 200
      When the watcher runs again
      Then the webhook took, in order:
        | event    | node     | checks              |
        | warning  | worker-a | worker:drive-health |
        | degraded | worker-a | worker:online       |

    Scenario: A reminder that was not delivered does not wait for another interval
      When the watcher runs at these times, while the webhook answers as follows:
        | time                 | worker-a      | answer |
        | 2026-11-11T00:00:00Z | worker:ubuntu | 200    |
        | 2026-11-12T00:00:00Z | worker:ubuntu | 500    |
        | 2026-11-12T00:15:00Z | worker:ubuntu | 200    |
        | 2026-11-12T00:30:00Z | worker:ubuntu | 200    |
      Then the webhook took these notifications last:
        | event          | node     | checks        |
        | still-degraded | worker-a | worker:ubuntu |

    Scenario: A new approved revision that was not delivered is sent again
      Given check sees every worker ready
      And the watcher ran while the fleet state said of the approved revision:
        """
        { "approved": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "applied": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }
        """
      And the webhook receiver answers 500
      And the watcher ran while the fleet state said of the approved revision:
        """
        { "approved": "cccccccccccccccccccccccccccccccccccccccc", "applied": "cccccccccccccccccccccccccccccccccccccccc" }
        """
      And the webhook receiver answers 200
      When the watcher runs twice
      Then the webhook took 1 notification

    Scenario: A notification one of two targets took is not sent to both again
      Given the fleet configuration says:
        """
        { "notify": { "targets": ["webhook", "ntfy"] } }
        """
      When the watcher runs at these times, while check sees these failing checks:
        | time                 | worker-a      |
        | 2026-11-11T00:00:00Z | worker:ubuntu |
        | 2026-11-11T00:15:00Z | worker:ubuntu |
      Then the receiver got 1 notification

  Rule: Every run says which revision the fleet is to run and what selected it
    The fleet state records what made a revision the approved one: fixed
    words and a worker's fleet id, never an account or a command line.

    Scenario: The approved revision is reported with what selected it and when
      Given check sees every worker ready
      And the fleet state says of the approved revision:
        """
        {
          "approved": "cccccccccccccccccccccccccccccccccccccccc",
          "applied": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          "selectedBy": {
            "by": "checkout",
            "handOff": { "worker": "worker-a" },
            "allowUnmerged": true,
            "at": "2026-11-10T23:50:00.000Z"
          }
        }
        """
      When the watcher runs
      Then notify reports the revision:
        """
        {
          "approved": "cccccccccccccccccccccccccccccccccccccccc",
          "applied": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          "selectedBy": {
            "by": "checkout",
            "handOff": { "worker": "worker-a" },
            "allowUnmerged": true,
            "at": "2026-11-10T23:50:00.000Z"
          }
        }
        """
      And notify prints "revision cccccccccccc selected by the HEAD of the checkout converge was started in, handed off from worker-a (--allow-unmerged) at 2026-11-10T23:50:00.000Z (not applied to the whole fleet)"

    Scenario: A fleet state that does not say what selected the revision still names it
      Fleet states written before this was recorded have no such record.
      Given check sees every worker ready
      And the fleet state says of the approved revision:
        """
        {
          "approved": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          "applied": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
        }
        """
      When the watcher runs
      Then notify prints "revision bbbbbbbbbbbb"

    Scenario: Before the first converge there is no revision to report
      Given check sees every worker ready
      When the watcher runs
      Then notify reports no revision

  Rule: A changed approved revision is a notification
    The watcher remembers the approved revision it saw. A run that finds
    another one says so once, with what selected it: fixed words and a
    worker's fleet id only.

    Scenario: The first revision the watcher sees is only remembered
      Given check sees every worker ready
      And the fleet state says of the approved revision:
        """
        { "approved": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "applied": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }
        """
      When the watcher runs
      Then the receiver got 0 notifications

    Scenario: A new approved revision is notified once, with what selected it
      Given check sees every worker ready
      And the watcher ran while the fleet state said of the approved revision:
        """
        { "approved": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "applied": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }
        """
      And the fleet state says of the approved revision:
        """
        {
          "approved": "cccccccccccccccccccccccccccccccccccccccc",
          "applied": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          "selectedBy": {
            "by": "checkout",
            "handOff": { "worker": "worker-a" },
            "allowUnmerged": true,
            "at": "2026-11-10T23:50:00.000Z"
          }
        }
        """
      When the watcher runs twice
      Then the receiver got 1 notification
      And the webhook receiver was told of the revision:
        """
        {
          "event": "revision-changed",
          "node": "fleet",
          "revision": {
            "approved": "cccccccccccccccccccccccccccccccccccccccc",
            "replaced": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            "selectedBy": "the HEAD of the checkout converge was started in, handed off from worker-a (--allow-unmerged)"
          },
          "text": "homelab: the approved revision of the fleet changed from bbbbbbbbbbbb to cccccccccccc, selected by the HEAD of the checkout converge was started in, handed off from worker-a (--allow-unmerged)"
        }
        """

    Scenario: A fleet state that cannot be read does not forget the revision
      The next run that reads it compares with the revision seen last.
      Given check sees every worker ready
      And the watcher ran while the fleet state said of the approved revision:
        """
        { "approved": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "applied": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }
        """
      And the watcher ran while the fleet state could not be read
      And the fleet state says of the approved revision:
        """
        { "approved": "cccccccccccccccccccccccccccccccccccccccc", "applied": "cccccccccccccccccccccccccccccccccccccccc" }
        """
      When the watcher runs
      Then the receiver got 1 notification

  Rule: A test notification proves a target works, without a fleet to watch

    Scenario: The test reaches the webhook
      When the watcher sends a test notification
      Then the receiver got 1 notification
      And notify exits with 0 and its check "notify:webhook" passes
      And nothing notify reported contains "PRIVATE-TOKEN"

    Scenario: The test reaches an ntfy topic as text
      Given an ntfy receiver on this machine
      And the fleet configuration says:
        """
        { "notify": { "targets": ["ntfy"] } }
        """
      When the watcher sends a test notification
      Then the ntfy receiver got the text "homelab: notify sent a test notification"

    Scenario: A target that refuses fails, without repeating its answer
      Given a webhook receiver on this machine, answering 500
      When the watcher sends a test notification
      Then notify exits with 1 and its check "notify:webhook" fails
      And nothing notify reported contains "PRIVATE"

    Scenario: A target whose address is not stored fails with a remedy
      Given the fleet configuration says:
        """
        { "notify": { "targets": ["ntfy"] } }
        """
      When the watcher sends a test notification
      Then notify exits with 1 and its check "notify:ntfy" fails
      And the check "notify:ntfy" of notify says "NOTIFY_TARGET_UNAVAILABLE"

    Scenario Outline: A target whose address the manager could not read is blocked by the manager's login, not missing
      Nothing is to be stored: the manager <fault> its secrets provider, and
      the check that owns that says what to do.
      Given the fleet configuration says:
        """
        { "notify": { "targets": ["ntfy"] } }
        """
      And the manager <fault> its secrets provider
      When the watcher sends a test notification
      Then notify exits with 1 and its check "notify:ntfy" fails
      And the check "notify:ntfy" of notify says "SECRET_READ_BLOCKED by manager:vault-renewal"
      And nothing notify reported contains "NOTIFY_TARGET_UNAVAILABLE"

      Examples:
        | fault               |
        | is not logged in to |
        | cannot reach        |

    Scenario: A fleet with no notify block is told how to add one
      Given the fleet configuration has no notify block
      And check sees every worker ready
      When the watcher runs
      Then notify exits with 0 and its check "notify:configured" warns

  Rule: The notify block names known targets only

    Scenario Outline: The notify block <block> is refused
      Then the notify block '<block>' is refused

      Examples:
        | block                                         |
        | {"targets": []}                               |
        | {"targets": ["pager"]}                        |
        | {"targets": ["webhook", "webhook"]}           |
        | {"targets": ["webhook"], "repeatHours": -1}   |
        | {"targets": ["webhook"], "url": "https://x"}  |
