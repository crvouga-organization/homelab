Feature: The schedule of a fleet with an anchor is the anchor's
  "converge --schedule" says whether new releases are followed. In a fleet
  with an anchor that is kept in the bucket, where the anchor reads it, and
  the manager keeps no job of its own.

  Background:
    Given the fleet names the anchor "worker-two"
    And the time is "2026-12-20T12:00:00Z"

  Rule: The command changes what the anchor is told

    Scenario Outline: The action "<action>" turns following releases <state>
      When the schedule action "<action>" is requested with authorization
      Then the command exits with 0
      And the anchor is told that following releases is <state>

      Examples:
        | action  | state |
        | follow  | on    |
        | resume  | on    |
        | pause   | off   |
        | disable | off   |

    Scenario: Nothing changes without authorization
      When the schedule action "follow" is requested without authorization
      Then the command exits with 1
      And the anchor is told nothing

    Scenario: A pinned schedule is refused, since workers keep to their deployment anyway
      When the schedule action "enable" is requested with authorization
      Then the command exits with 1
      And the anchor is told nothing

    Scenario: Turning it off also removes a job an earlier release left on the manager
      Given the manager still has a schedule that follows releases
      When the schedule action "disable" is requested with authorization
      Then the manager has no schedule

  Rule: A manager's schedule moves once the anchor is at work

    Scenario: The job stays while the anchor has not started
      Given the manager still has a schedule that follows releases
      When converge ends on the manager
      Then the manager still has its schedule
      And the anchor is told that following releases is on

    Scenario Outline: The job goes when the anchor watches the fleet
      Given the manager still has a schedule that <kind>
      And the anchor "worker-two" last watched the fleet at "2026-12-20T11:50:00Z"
      When converge ends on the manager
      Then the manager has no schedule
      And the anchor is told that following releases is <state>
      And the fleet state records the manager's schedule as off

      Examples:
        | kind              | state |
        | follows releases  | on    |
        | runs a pinned one | off   |

    Scenario Outline: An anchor that <case> has not taken over
      Given the manager still has a schedule that follows releases
      And the anchor "<node>" last watched the fleet at "<at>"
      When converge ends on the manager
      Then the manager still has its schedule

      Examples:
        | case                       | node       | at                   |
        | was another worker         | worker-one | 2026-12-20T11:50:00Z |
        | has been silent for a day  | worker-two | 2026-12-19T11:50:00Z |

  Rule: check says whether the anchor does its work

    Scenario Outline: <case>
      Given following releases is <state> since "2026-12-20T08:00:00Z"
      And the anchor "worker-two" last watched the fleet at "<watched>"
      And it last looked for a release at "<looked>", <outcome>
      When check looks at the anchor's jobs
      Then the check "anchor:watch" <watch>
      And the check "anchor:releases" <releases>

      Examples:
        | case                            | state | watched              | looked               | outcome                                           | watch  | releases |
        | Both jobs run                   | on    | 2026-12-20T11:50:00Z | 2026-12-20T11:40:00Z | published                                         | passes | passes   |
        | The anchor is off               | on    | 2026-12-20T09:00:00Z | 2026-12-20T09:00:00Z | published                                         | fails  | fails    |
        | A release could not be verified | on    | 2026-12-20T11:50:00Z | 2026-12-20T11:40:00Z | failed                                            | passes | warns    |
        | Releases have failed for hours  | on    | 2026-12-20T11:50:00Z | 2026-12-20T11:40:00Z | failed as every look since "2026-12-20T03:00:00Z" | passes | fails    |
        | Releases are not followed       | off   | 2026-12-20T11:50:00Z | 2026-12-20T08:00:00Z | published                                         | passes | skips    |

    Scenario: An anchor that watches and cannot notify anybody fails
      Given the anchor "worker-two" last watched the fleet at "2026-12-20T11:50:00Z"
      And its last watch failed "notify:webhook, watch:heartbeat"
      When check looks at the anchor's jobs
      Then the check "anchor:watch" fails
      And the check "anchor:watch" says "ANCHOR_WATCH_FAILING" and names "notify:webhook, watch:heartbeat"
