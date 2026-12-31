Feature: The anchor starts catch-up when main has moved past the newest release
  A merge made with a workflow's own token starts no CI on main, and the
  half-hour schedule may be hours late. When the anchor follows releases
  and holds a token that may dispatch workflows, its release look starts
  catch-up.yml itself: catch-up decides whether CI or the release is
  missing. Without the token the anchor dispatches nothing.

  Background:
    Given the fleet names the anchor "worker-two"
    And the manager published the commit "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    And the anchor is told to follow releases
    And the newest release is "1.4.0", built from the commit "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

  Scenario: Main past the newest release starts catch-up
    Given the anchor holds a token that may dispatch workflows
    And the newest commit on main is "cccccccccccccccccccccccccccccccccccccccc"
    When the pull agent of "worker-two" wakes at "2026-12-20T12:00:00Z"
    Then the anchor started catch-up for "main"
    And the anchor recorded catch-up for the commit "cccccccccccccccccccccccccccccccccccccccc"
    And the journal of the anchor is empty

  Scenario: Main at the newest release starts nothing
    Given the anchor holds a token that may dispatch workflows
    And the newest commit on main is "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    When the pull agent of "worker-two" wakes at "2026-12-20T12:00:00Z"
    Then the anchor started no catch-up

  Scenario: No token, no dispatch
    And the newest commit on main is "cccccccccccccccccccccccccccccccccccccccc"
    When the pull agent of "worker-two" wakes at "2026-12-20T12:00:00Z"
    Then the anchor started no catch-up

  Scenario: The same commit starts catch-up again at the next look
    Given the anchor holds a token that may dispatch workflows
    And the newest commit on main is "cccccccccccccccccccccccccccccccccccccccc"
    And the pull agent of "worker-two" woke at "2026-12-20T12:00:00Z"
    When the pull agent of "worker-two" wakes at "2026-12-20T12:31:00Z"
    Then the anchor started catch-up twice for "main"
