Feature: Workers automatically pull the approved deployment from the bucket
  The manager publishes an immutable deployment manifest, a content-addressed
  revision bundle and an atomic current pointer to the fleet bucket. Each
  enrolled worker polls the bucket, verifies digests, converges locally and
  reports structured status back to the bucket.

  Rule: Publishing writes immutable artifacts before updating the current pointer

    Scenario: Publishing a deployment uploads the bundle and updates the current pointer
      Given a pull bucket
      When the manager publishes revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"one"}'
      Then the current pointer names revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      And the revision bundle was uploaded
      And the published manifest verifies its config and bundle digests

    Scenario: Publishing a config-only change reuses the uploaded bundle and advances the deployment ID
      Given a pull bucket
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"one"}'
      When the manager publishes revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"two"}'
      Then the revision bundle was not re-uploaded
      And the deployment ID changed

    Scenario: Republishing overwrites a corrupted bundle in the bucket
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"one"}'
      And the revision bundle in the bucket is corrupted
      When the manager publishes revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"one"}'
      Then the revision bundle was uploaded
      And the published manifest verifies its config and bundle digests

  Rule: Workers reconcile efficiently and safely from the bucket

    Scenario: A worker pulls a new deployment, converges locally and reports success
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v1"}'
      When worker "worker-one" reconciles
      Then the reconcile outcome is "applied"
      And worker "worker-one" reported status "converged" for the current deployment
      And the worker's installed configuration matches '{"version":3,"mark":"v1"}'

    Scenario: A busy canary still takes a good release
      Load is the machine at that moment, not the revision. The check stays
      in the report, and the deployment is not marked failed on it alone.
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v1"}'
      And worker "worker-one" is overloaded while it converges
      When worker "worker-one" reconciles
      Then the reconcile outcome is "applied"
      And worker "worker-one" reported status "converged" for the current deployment

    Scenario: An already converged worker takes the fast no-op path within the drift interval
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v1"}'
      And worker "worker-one" has already reconciled at "2026-12-01T10:00:00.000Z"
      When worker "worker-one" reconciles at "2026-12-01T10:02:00.000Z"
      Then the reconcile outcome is "up-to-date"
      And no local commands ran during the reconcile

    Scenario: A dependency install that failed part way is repaired by the next pull
      The failed install leaves an empty dependency directory behind. A canary
      stuck on it would hold every other worker back.
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v1"}'
      And worker "worker-one" has already reconciled at "2026-12-01T10:00:00.000Z"
      And the manager published revision "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" with config '{"version":3,"mark":"v1"}'
      And a pull by worker "worker-one" at "2026-12-01T10:02:00.000Z" failed to install its dependencies
      When worker "worker-one" reconciles at "2026-12-01T10:04:00.000Z"
      Then worker "worker-one" reported status "converged" for the current deployment

    Scenario: After a converge that failed the next one applies the baseline in full
      A baseline is skipped for up to a day while nothing it depends on changed.
      What the converge failed on may be what that leaves broken.
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v1"}'
      And the baseline of worker "worker-one" was applied within the last day
      And worker "worker-one" cannot converge
      When worker "worker-one" reconciles
      Then the next converge of worker "worker-one" applies the baseline in full

    Scenario: After a converge that went well the baseline may be skipped
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v1"}'
      And the baseline of worker "worker-one" was applied within the last day
      When worker "worker-one" reconciles
      Then the next converge of worker "worker-one" may skip the baseline

    Scenario: A converge that stops before it reports has its tools and packages installed again, once
      A package that a power cut left empty stops the converge of every later
      revision, and bun links it from its cache without looking at it again.
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v1"}'
      And worker "worker-one" has already reconciled at "2026-12-01T10:00:00.000Z"
      And the manager published revision "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" with config '{"version":3,"mark":"v1"}'
      And the packages of worker "worker-one" are damaged
      And a pull by worker "worker-one" at "2026-12-01T10:02:00.000Z" ended without a report of its converge
      When worker "worker-one" reconciles at "2026-12-01T10:04:00.000Z"
      Then the toolchain was installed again
      And worker "worker-one" reported status "converged" for the current deployment

    Scenario: A converge that still stops with new tools does not have them installed at every try
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v1"}'
      And worker "worker-one" has already reconciled at "2026-12-01T10:00:00.000Z"
      And the manager published revision "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" with config '{"version":3,"mark":"v1"}'
      And worker "worker-one" cannot converge
      And worker "worker-one" failed to converge 2 times in a row, the last at "2026-12-01T10:04:00.000Z"
      When worker "worker-one" is forced to reconcile at "2026-12-01T10:08:00.000Z"
      Then the toolchain was not installed again

    Scenario: The drives hold a revision before it is the current one, and what it changed before it is the verified one
      A converge starts by making its revision the current one, which every later
      pull runs from. A power cut within a minute of that could leave empty files
      there, and an empty program succeeds and does nothing: the worker would
      never pull again.
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v1"}'
      And worker "worker-one" has already reconciled at "2026-12-01T10:00:00.000Z"
      And the manager published revision "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" with config '{"version":3,"mark":"v1"}'
      When worker "worker-one" reconciles at "2026-12-01T10:02:00.000Z"
      Then the drives of the system and the home were asked to hold everything while these were the revisions:
        | current                                  | verified                                 |
        | aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa | aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa |
        | bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb | aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa |

    Scenario: A periodic drift check runs once the drift interval elapses
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v1"}'
      And worker "worker-one" has already reconciled at "2026-12-01T10:00:00.000Z"
      When worker "worker-one" reconciles at "2026-12-01T11:05:00.000Z"
      Then the reconcile outcome is "applied"
      And worker "worker-one" reported status "converged" for the current deployment

    Scenario: A drift check keeps the time the revision first converged
      A soak period counts from the first healthy report of a revision, not
      from the latest check.
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v1"}'
      And worker "worker-one" has already reconciled at "2026-12-01T10:00:00.000Z"
      When worker "worker-one" reconciles at "2026-12-01T11:05:00.000Z"
      Then worker "worker-one" first converged this revision at "2026-12-01T10:00:00.000Z"

    Scenario: A config-only change reconciles immediately without re-downloading the bundle
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v1"}'
      And worker "worker-one" has already reconciled at "2026-12-01T10:00:00.000Z"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v2"}'
      When worker "worker-one" reconciles at "2026-12-01T10:02:00.000Z"
      Then the reconcile outcome is "applied"
      And the worker's installed configuration matches '{"version":3,"mark":"v2"}'
      And the revision bundle was not fetched from git again

    Scenario: A rollback publishes the earlier revision and the worker rolls back
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" with config '{"version":3,"mark":"v2"}'
      And worker "worker-one" has already reconciled at "2026-12-01T10:00:00.000Z"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v1"}'
      When worker "worker-one" reconciles at "2026-12-01T10:02:00.000Z"
      Then the reconcile outcome is "applied"
      And worker "worker-one" reported status "converged" for revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

    Scenario: A parked worker skips convergence and reports parked status
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with parked workers "worker-one"
      When worker "worker-one" reconciles
      Then the reconcile outcome is "parked"
      And worker "worker-one" reported status "parked" for the current deployment
      And no local commands ran during the reconcile

    Scenario: Non-canary workers defer until the canary converges
      Given a pull bucket and a worker "worker-two"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with canary "worker-one"
      When worker "worker-two" reconciles
      Then the reconcile outcome is "deferred-canary"
      And no local commands ran during the reconcile

    Scenario Outline: A worker that waits for the canary is <state> <hours> hours after its last look
      It waits as designed for as long as the canary does not converge, and its
      last verification grows old. Its timer stopping is still noticed.
      Given a pull bucket and a worker "worker-two"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v1"}'
      And worker "worker-two" has already reconciled at "2026-12-01T10:00:00Z"
      And the manager published revision "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" with canary "worker-one"
      And worker "worker-two" waited for the canary at "2026-12-01T14:00:00Z"
      And worker "worker-two" waited for the canary at "2026-12-01T14:58:00Z"
      And worker "worker-two" waited for the canary at "2026-12-01T15:00:00Z"
      When the timer has stopped and the overview for "worker-two" is inspected at "<time>"
      Then the pull overview counts are:
        | worker     | state   |
        | worker-two | <state> |
      And worker "worker-two" reported status "converged" for revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      And the report of worker "worker-two" was verified at "2026-12-01T10:00:00.000Z"

      Examples:
        | hours | time                 | state   |
        | 2     | 2026-12-01T17:00:00Z | pending |
        | 3     | 2026-12-01T18:00:00Z | stale   |

    Scenario Outline: Other workers defer when the canary verification is <reason>
      Given a pull bucket and a worker "worker-two"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with canary "worker-one"
      And worker "worker-one" reported "<status>" for the current deployment
      When worker "worker-two" reconciles at "<time>"
      Then the reconcile outcome is "deferred-canary"
      And no local commands ran during the reconcile

      Examples:
        | reason | status    | time                 |
        | parked | parked    | 2026-12-01T10:02:00Z |
        | stale  | converged | 2026-12-02T10:02:00Z |

    Scenario: A corrupted canary status defers other workers safely
      Given a pull bucket and a worker "worker-two"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with canary "worker-one"
      And the status object for "worker-one" cannot be read
      When worker "worker-two" reconciles at "2026-12-01T10:02:00Z"
      Then the reconcile outcome is "deferred-canary"
      And no local commands ran during the reconcile

    Scenario: A different worker's success stored under the canary's name cannot unlock rollout
      Given a pull bucket and a worker "worker-two"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with canary "worker-one"
      And worker "worker-three" reported "converged" for the current deployment
      And the report for "worker-three" was copied to the status of "worker-one"
      When worker "worker-two" reconciles at "2026-12-01T10:02:00Z"
      Then the reconcile outcome is "deferred-canary"
      And no local commands ran during the reconcile

    Scenario: A valid manifest for an older configuration of the same revision cannot replace the approved one
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"old"}'
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"new"}'
      And the previous manifest was copied over the current manifest
      When worker "worker-one" reconciles
      Then worker "worker-one" reported failure "PULL_MANIFEST_INVALID"
      And no local commands ran during the reconcile

    Scenario: A non-canary worker proceeds once the canary reports converged
      Given a pull bucket and a worker "worker-two"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with canary "worker-one"
      And worker "worker-one" reported "converged" for the current deployment
      When worker "worker-two" reconciles at "2026-12-01T10:02:00Z"
      Then the reconcile outcome is "applied"
      And worker "worker-two" reported status "converged" for the current deployment

    Scenario: A hand-edited worker configuration copy is refused without overwriting it
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v1"}'
      And worker "worker-one" has already reconciled at "2026-12-01T10:00:00.000Z"
      And someone edited the worker's installed configuration to '{"version":3,"mark":"hand-edit"}'
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v2"}'
      When worker "worker-one" reconciles at "2026-12-01T10:02:00.000Z"
      Then the reconcile outcome is "applied"
      And worker "worker-one" reported failure "FLEET_CONFIGURATION_COPY_CHANGED"
      And the worker's installed configuration matches '{"version":3,"mark":"hand-edit"}'

    Scenario: A corrupted bundle is rejected before git runs
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v1"}'
      And the revision bundle in the bucket is corrupted
      When worker "worker-one" reconciles
      Then the reconcile outcome is "applied"
      And worker "worker-one" reported failure "PULL_BUNDLE_DIGEST_MISMATCH"
      And no local commands ran during the reconcile

  Rule: A deployment that failed is tried again later and later
    A failure costs a whole convergence. Polled every two minutes, a worker
    that cannot converge would run nothing else, so it waits one poll after
    the first failure and twice as long after each one that follows, up to one
    drift check. That keeps its failed report fresh for whoever watches.

    Background:
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v1"}'
      And worker "worker-one" cannot converge

    Scenario: A failed deployment is left alone until its next attempt is due
      Given worker "worker-one" failed to converge 1 time in a row, the last at "2026-12-01T10:00:00.000Z"
      When worker "worker-one" reconciles at "2026-12-01T10:01:00.000Z"
      Then the reconcile outcome is "backing-off"
      And the next attempt is due at "2026-12-01T10:02:00.000Z"
      And no local commands ran during the reconcile

    Scenario Outline: After <failures> failures in a row the next attempt waits until <due>
      Given worker "worker-one" failed to converge <failures> times in a row, the last at "2026-12-01T10:00:00.000Z"
      When worker "worker-one" reconciles at "2026-12-01T10:00:30.000Z"
      Then the next attempt is due at "<due>"

      Examples:
        | failures | due                      |
        | 2        | 2026-12-01T10:04:00.000Z |
        | 3        | 2026-12-01T10:08:00.000Z |
        | 5        | 2026-12-01T10:32:00.000Z |
        | 6        | 2026-12-01T11:00:00.000Z |
        | 40       | 2026-12-01T11:00:00.000Z |

    Scenario: The attempt that is due runs and reports the failure again
      Given worker "worker-one" failed to converge 3 times in a row, the last at "2026-12-01T10:00:00.000Z"
      When worker "worker-one" reconciles at "2026-12-01T10:08:00.000Z"
      Then the reconcile outcome is "applied"
      And worker "worker-one" reported status "failed" for the current deployment

    Scenario: Another deployment is tried at once
      Given worker "worker-one" failed to converge 6 times in a row, the last at "2026-12-01T10:00:00.000Z"
      And the manager published revision "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" with config '{"version":3,"mark":"v1"}'
      And worker "worker-one" can converge again
      When worker "worker-one" reconciles at "2026-12-01T10:00:30.000Z"
      Then worker "worker-one" reported status "converged" for the current deployment

    Scenario: A forced pull does not wait
      Given worker "worker-one" failed to converge 6 times in a row, the last at "2026-12-01T10:00:00.000Z"
      And worker "worker-one" can converge again
      When worker "worker-one" is forced to reconcile at "2026-12-01T10:00:30.000Z"
      Then worker "worker-one" reported status "converged" for the current deployment

    Scenario: A failure dated after now does not hold the deployment back
      The clock was wrong when it failed and has been set back since.
      Given worker "worker-one" failed to converge 6 times in a row, the last at "2026-12-02T10:00:00.000Z"
      And worker "worker-one" can converge again
      When worker "worker-one" reconciles at "2026-12-01T10:00:00.000Z"
      Then worker "worker-one" reported status "converged" for the current deployment

    Scenario: A deployment that converged counts its failures from one again
      Given worker "worker-one" failed to converge 3 times in a row, the last at "2026-12-01T10:00:00.000Z"
      And worker "worker-one" can converge again
      And worker "worker-one" has already reconciled at "2026-12-01T10:08:00.000Z"
      And worker "worker-one" cannot converge
      And worker "worker-one" failed to converge 1 time in a row, the last at "2026-12-01T11:10:00.000Z"
      When worker "worker-one" reconciles at "2026-12-01T11:11:00.000Z"
      Then the next attempt is due at "2026-12-01T11:12:00.000Z"

  Rule: A pull that was interrupted leaves nothing behind

    Scenario: The next download removes a half-unpacked revision and its bundle
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v1"}'
      And a pull of revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" by worker "worker-one" lost power while it was unpacked
      When worker "worker-one" reconciles
      Then worker "worker-one" reported status "converged" for the current deployment
      And worker "worker-one" holds nothing of the interrupted pull

  Rule: Manager visibility and worker-scoped credentials

    Scenario: A fresh worker verification satisfies a waiting manager on the first read
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3}'
      And worker "worker-one" reconciles
      When the manager waits for worker "worker-one"
      Then the manager confirms the worker pulled the deployment
      And the manager read the worker status 1 time

    Scenario: A worker that pulls and authorises no SSH key gets the manager's all the same
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3}'
      And worker "worker-one" reported "converged" for the current deployment, with the warning "WORKER_LAN_KEY_MISSING: this worker authorises no key."
      When the manager waits for worker "worker-one"
      Then the manager confirms the worker pulled the deployment
      And the manager applied "ubuntu/manager-key.yml" to "worker-one"
      And the pull report says nothing of "WORKER_LAN_KEY_MISSING"

    Scenario: The anchor replaces the rollout while the manager polls the canary
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with canary "worker-one"
      And worker "worker-one" reconciles
      And the manager published revision "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" with canary "worker-one"
      And the anchor will publish revision "cccccccccccccccccccccccccccccccccccccccc" and the canary will pull it during the next verification poll
      When the manager waits for worker "worker-one"
      Then the manager stops verification with "WORKER_PULL_SUPERSEDED" and identifies both deployments
      And the current pointer names revision "cccccccccccccccccccccccccccccccccccccccc"
      And worker "worker-one" reported status "converged" for the current deployment

    Scenario: The anchor replaces the rollout before the manager would bootstrap an unreported worker
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with canary "worker-one"
      And the anchor will publish revision "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" during the enrollment lookup
      When the manager waits for worker "worker-one"
      Then the manager stops verification with "WORKER_PULL_SUPERSEDED" and identifies both deployments
      And the manager read the worker status 1 time
      And the current pointer names revision "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

    Scenario Outline: A successful pull still needs live monitoring on a scheduled run
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3}'
      And worker "worker-one" reconciles
      And the manager observes "beszel:freshness" as "<status>" on the hub
      When the manager checks worker "worker-one" without waiting
      Then the manager confirms the worker pulled the deployment
      And the pull report includes the current hub observation

      Examples:
        | status |
        | pass   |
        | fail   |

    Scenario: Watch overview summarizes converged, failed, parked and pending workers
      Given a pull bucket
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3,"mark":"v1"}'
      And worker "worker-one" reported "converged" for the current deployment
      And worker "worker-two" reported "failed" for the current deployment
      And worker "worker-three" reported "parked" for the current deployment
      When the fleet pull overview is inspected for "worker-one,worker-two,worker-three,worker-four"
      Then the pull overview counts are:
        | worker       | state     |
        | worker-one   | converged |
        | worker-two   | failed    |
        | worker-three | parked    |
        | worker-four  | pending   |

    Scenario: A stopped timer goes stale on the same deployment and a bucket read error is distinct
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3}'
      And worker "worker-one" has already reconciled at "2026-12-01T10:00:00Z"
      And the status object for "worker-two" cannot be read
      When the timer has stopped and the overview for "worker-one,worker-two,worker-three" is inspected at "2026-12-01T12:01:00Z"
      Then the pull overview counts are:
        | worker       | state      |
        | worker-one   | stale      |
        | worker-two   | unreadable |
        | worker-three | pending    |

    Scenario: A worker verification within minor clock skew stays fresh
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3}'
      And worker "worker-one" has already reconciled at "2026-12-01T10:00:10Z"
      When the timer has stopped and the overview for "worker-one" is inspected at "2026-12-01T10:00:00Z"
      Then the pull overview counts are:
        | worker     | state     |
        | worker-one | converged |

    Scenario: A worker verification dated in the future is stale
      Given a pull bucket and a worker "worker-one"
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3}'
      And worker "worker-one" has already reconciled at "2026-12-02T10:00:00Z"
      When the timer has stopped and the overview for "worker-one" is inspected at "2026-12-01T10:00:00Z"
      Then the pull overview counts are:
        | worker     | state |
        | worker-one | stale |

    Scenario: Worker bucket serialization prefers dedicated worker credentials over manager keys
      When a worker bucket is serialized with dedicated worker credentials
      Then the serialized worker bucket holds the dedicated worker credentials and not the manager credentials

  Rule: The manager can follow published releases on its schedule

    Scenario: A second release reaches an online worker and an offline worker catches up when it returns
      Given a pull bucket
      And the following schedule ticks with published version "1.0.0" at revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      And worker "worker-one" reconciles
      And worker "worker-two" reconciles
      And the following schedule ticks with published version "1.1.0" at revision "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      When worker "worker-one" reconciles
      Then the published deployment preserves busy T3 turns
      And worker "worker-one" reported status "converged" for revision "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      And worker "worker-two" reported status "converged" for revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      And worker "worker-two" reconciles
      And worker "worker-two" reported status "converged" for revision "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

    Scenario Outline: With <newest> converged, a tick that finds <published> published installs <installs> and converges with <converged>
      A release already here is not downloaded again. What GitHub calls the
      latest moves back when a release is deleted or an earlier one is
      finished late, and the fleet does not follow it there.
      Given a pull bucket
      And the following schedule ticks with published version "<newest>" at revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      When the following schedule ticks with published version "<published>" at revision "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      Then the tick installed <installs>
      And the tick converged with version "<converged>"

      Examples:
        | newest | published | installs        | converged |
        | 1.9.0  | 1.9.0     | nothing         | 1.9.0     |
        | 1.10.0 | 1.9.0     | nothing         | 1.10.0    |
        | 1.9.0  | 1.10.0    | version "1.10.0" | 1.10.0   |

    Scenario: The release the schedule was installed with is not downloaded, nor gone back from
      Given a pull bucket
      And the schedule was installed from release "1.5.0" at revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      When the following schedule ticks with published version "1.4.0" at revision "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      Then the tick installed nothing
      And the tick converged with version "1.5.0"

    Scenario: What a killed install left behind goes with the next one
      Given a pull bucket
      And an install of the following schedule was killed
      When the following schedule ticks with published version "1.1.0" at revision "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      Then nothing of the killed install is left

    Scenario: The installer always ends before the schedule stops waiting for it
      The installer downloads, verifies, unpacks and installs dependencies,
      and removes what it staged only when it ends by itself.
      Then the schedule waits for an install longer than 4 steps of 300 seconds

    Scenario: A failed install preserves the verified deployment for recovery
      Given a pull bucket
      And the following schedule ticks with published version "1.1.0" at revision "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      When the next release installation fails
      Then the schedule reports "SCHEDULE_RELEASE_INSTALL_FAILED"
      And the current pointer names revision "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

    Scenario: No-wait publication still reports an already known worker failure
      Given a pull bucket
      And the manager published revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with config '{"version":3}'
      And worker "worker-one" reported "failed" for the current deployment
      When the manager checks worker "worker-one" without waiting
      Then the no-wait pull check reports failure "BASELINE_FAILED"

  Rule: A bucket that does not answer ends the pull

    A request that hangs held the operation lock until the unit's limit of 65
    minutes ended it.

    Scenario Outline: To <request> fails once the deadline has passed
      Given a bucket that takes requests and never answers, with a deadline of 200 milliseconds
      When a worker asks it to <request>
      Then the request fails, saying "The bucket did not answer within 0.2 s"

      Examples:
        | request          |
        | read a document  |
        | read a bundle    |
        | write a document |
        | write a bundle   |
        | list objects     |

    Scenario: The pull agent exits although a request is still open
      Given a bucket that takes requests and never answers, with a deadline of 200 milliseconds
      When a process ends its pull the way the agent does, after a request to it failed
      Then the process is gone within 10 seconds
