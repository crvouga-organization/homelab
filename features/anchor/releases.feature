Feature: The anchor brings each new release to the fleet
  Workers keep to the deployment the bucket names by themselves. Somebody has
  to publish the next one, and the manager is a laptop: it sleeps. The anchor
  does it, from its pull agent, with the configuration the fleet already runs.

  Background:
    Given the fleet names the anchor "worker-two"
    And the manager published the commit "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    And the anchor is told to follow releases

  Rule: A new release is published once it is proven

    Background:
      Given the newest release is "1.4.0", built from the commit "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

    Scenario: The release becomes the fleet's deployment, and the canary takes it first
      When the pull agent of "worker-two" wakes at "2026-12-20T12:00:00Z"
      Then the fleet's deployment is the commit "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      And it carries the configuration the manager published
      And its canary is "worker-one"
      And it does not restart a worker's running agent turns
      And the anchor recorded the release "1.4.0" as "published"

    Scenario: Only the anchor publishes
      When the pull agent of "worker-one" wakes at "2026-12-20T12:00:00Z"
      Then the fleet's deployment is the commit "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      And GitHub was not asked

    Scenario: A parked worker is never the canary
      Given the manager published the commit "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" with "worker-one" parked
      When the pull agent of "worker-two" wakes at "2026-12-20T12:00:00Z"
      Then its canary is "worker-two"
      And "worker-one" is still parked in it

    Scenario Outline: A canary that <case> is passed over for a worker that reports
      A canary that is switched off would hold every other worker back for
      good: nobody else takes the release before it has.
      Given "worker-one" reported the deployment converged at "<canary>"
      And "worker-two" reported the deployment converged at "2026-12-20T11:55:00Z"
      When the pull agent of "worker-two" wakes at "2026-12-20T12:00:00Z"
      Then its canary is "<chosen>"

      Examples:
        | case                         | canary               | chosen     |
        | reported five minutes ago    | 2026-12-20T11:55:00Z | worker-one |
        | has been silent for two days | 2026-12-18T11:55:00Z | worker-two |

    Scenario Outline: A canary that <case> <goes>
      What broke on one machine says nothing about a release, and the next
      release would fail there as well: somebody has to mend that machine, and
      the others are not to wait for it. A release that is itself at fault
      must still stop at one machine.
      Given "worker-one" <first>
      And "worker-two" <second>
      When the pull agent of "worker-two" wakes at "2026-12-20T12:00:00Z"
      Then its canary is "<chosen>"

      Examples:
        | case                                       | goes           | first                                                                 | second                                                            | chosen     |
        | failed what it had run well before         | is passed over | failed the deployment it had converged on, at "2026-12-20T11:55:00Z"   | reported the deployment converged at "2026-12-20T11:55:00Z"         | worker-two |
        | failed what another worker runs well       | is passed over | failed the deployment, new to it, at "2026-12-20T11:55:00Z"            | reported the deployment converged at "2026-12-20T11:55:00Z"         | worker-two |
        | is silent while the other fails by itself  | is passed over | reported the deployment converged at "2026-12-18T11:55:00Z"             | failed the deployment it had converged on, at "2026-12-20T11:55:00Z" | worker-two |
        | fails by itself like every other worker    | goes first     | failed the deployment it had converged on, at "2026-12-20T11:55:00Z"   | failed the deployment it had converged on, at "2026-12-20T11:55:00Z" | worker-one |
        | failed what no worker is known to run      | goes first     | failed the deployment, new to it, at "2026-12-20T11:55:00Z"            | waits for it on an earlier deployment since "2026-12-20T02:00:00Z"  | worker-one |

    Scenario: A canary that broke by itself is passed over for a worker that has long waited for it
      A worker verifies nothing while it waits, so its last verification grows
      old. It still says that it waits.
      Given "worker-one" failed the deployment it had converged on, at "2026-12-20T11:55:00Z"
      And "worker-two" waits for it on an earlier deployment since "2026-12-20T02:00:00Z"
      When the pull agent of "worker-two" wakes at "2026-12-20T12:00:00Z"
      Then its canary is "worker-two"

    Scenario: A canary that never reported is passed over too
      Given "worker-two" reported the deployment converged at "2026-12-20T11:55:00Z"
      When the pull agent of "worker-two" wakes at "2026-12-20T12:00:00Z"
      Then its canary is "worker-two"

    Scenario Outline: A release that <fault> changes nothing, and is tried again
      Given the release <fault> with "<code>"
      When the pull agent of "worker-two" wakes at "2026-12-20T12:00:00Z"
      Then the fleet's deployment is the commit "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      And the anchor recorded the failure "<code>"

      Examples:
        | fault                  | code                       |
        | does not verify        | RELEASE_ATTESTATION_FAILED |
        | cannot be bundled      | FLEET_REVISION_UNMERGED    |

    Scenario: GitHub is asked once per interval, not every time the agent wakes
      Given the pull agent of "worker-two" woke at "2026-12-20T12:00:00Z"
      When the pull agent of "worker-two" wakes at "2026-12-20T12:02:00Z"
      Then GitHub was asked 1 time

    Scenario: A release the anchor has verified is not downloaded again
      Given the pull agent of "worker-two" woke at "2026-12-20T12:00:00Z"
      When the pull agent of "worker-two" wakes at "2026-12-20T12:31:00Z"
      Then GitHub was asked 2 times
      And the release was verified 1 time
      And the anchor recorded the release "1.4.0" as "current"

    Scenario: A deployment the manager publishes meanwhile is not overwritten
      Given the manager publishes the commit "cccccccccccccccccccccccccccccccccccccccc" while the release is bundled
      When the pull agent of "worker-two" wakes at "2026-12-20T12:00:00Z"
      Then the fleet's deployment is the commit "cccccccccccccccccccccccccccccccccccccccc"
      And the anchor recorded the failure "ANCHOR_DEPLOYMENT_CHANGED"

    Scenario: Turned off, it asks nobody
      Given the anchor is told not to follow releases
      When the pull agent of "worker-two" wakes at "2026-12-20T12:00:00Z"
      Then the fleet's deployment is the commit "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      And GitHub was not asked

  Rule: A revision a person chose stands until the next release

    Background:
      Given the newest release is "1.4.0", built from the commit "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      And the pull agent of "worker-two" woke at "2026-12-20T12:00:00Z"
      And the manager rolled the fleet back to the commit "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

    Scenario: A rollback is not undone by the release it left
      When the pull agent of "worker-two" wakes at "2026-12-20T13:00:00Z"
      Then the fleet's deployment is the commit "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      And the anchor recorded the release "1.4.0" as "held"

    Scenario: The next release ends it
      Given the newest release is "1.4.1", built from the commit "cccccccccccccccccccccccccccccccccccccccc"
      When the pull agent of "worker-two" wakes at "2026-12-20T13:00:00Z"
      Then the fleet's deployment is the commit "cccccccccccccccccccccccccccccccccccccccc"

  Rule: The fleet never follows GitHub back to an earlier release
    What GitHub calls the newest release moves back when a release is
    deleted, or when the run of an earlier one is finished after a later one.
    Only a person takes the fleet back, with a rollback.

    Background:
      Given the newest release is "1.10.0", built from the commit "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      And the pull agent of "worker-two" woke at "2026-12-20T12:00:00Z"

    Scenario Outline: The newest release moving from 1.10.0 to <version> <effect>
      Given the newest release is "<version>", built from the commit "cccccccccccccccccccccccccccccccccccccccc"
      When the pull agent of "worker-two" wakes at "2026-12-20T13:00:00Z"
      Then the fleet's deployment is the commit "<commit>"
      And the anchor recorded the release "<recorded>" as "<outcome>"
      And the release was verified <verified> times

      Examples:
        | version | effect                | commit                                   | recorded | outcome   | verified |
        | 1.9.0   | changes nothing       | bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb | 1.10.0   | current   | 1        |
        | 0.99.99 | changes nothing       | bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb | 1.10.0   | current   | 1        |
        | 1.10.1  | is published          | cccccccccccccccccccccccccccccccccccccccc | 1.10.1   | published | 2        |
        | 2.0.0   | is published          | cccccccccccccccccccccccccccccccccccccccc | 2.0.0    | published | 2        |

    Scenario: An earlier release does not end a rollback either
      Given the manager rolled the fleet back to the commit "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      And the newest release is "1.9.0", built from the commit "cccccccccccccccccccccccccccccccccccccccc"
      When the pull agent of "worker-two" wakes at "2026-12-20T13:00:00Z"
      Then the fleet's deployment is the commit "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      And the anchor recorded the release "1.10.0" as "held"

  Rule: A manager that slept through a release never takes the fleet back

    Scenario Outline: The published commit <relation> the one installed on the manager
      Given the source repository's history says the published commit <relation> "dddddddddddddddddddddddddddddddddddddddd"
      When converge on the manager starts from the commit "dddddddddddddddddddddddddddddddddddddddd"
      Then it goes to <result>

      Examples:
        | relation         | result                                         |
        | comes after      | "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"     |
        | does not contain | its own commit                                 |

  Rule: A run that was killed leaves no bundle behind for good

    Scenario Outline: A bundle written <age> minutes ago <fate> when the next one is made
      A bundle takes a few megabytes and is removed by the run that wrote it,
      unless that run is killed. Writing one takes two minutes at most.
      Given the anchor still has the file "transfer-aaaaaaaa-0000.bundle" from <age> minutes ago
      When the anchor bundles the commit "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      Then the anchor <state> the file "transfer-aaaaaaaa-0000.bundle"

      Examples:
        | age | fate     | state         |
        | 61  | is swept | no longer has |
        | 1   | stays    | still has     |
