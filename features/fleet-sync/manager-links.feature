Feature: The manager checks every worker against the same T3 and Tailscale inventories
  Scenario: A failed endpoint and a missing link each affect only their own worker
    Given the tailnet shows these computers:
      | id            | name        | dns                             | os    | address    | online | this computer |
      | id-manager    | manager-mac | manager-mac-1.tail0a1b2c.ts.net | macOS | 100.64.0.2 | yes    | yes           |
      | id-worker-one | worker-one  | worker-one.tail0a1b2c.ts.net    | linux | 100.64.0.1 | yes    | no            |
      | id-worker-two | worker-two  | worker-two.tail0a1b2c.ts.net    | linux | 100.64.0.3 | yes    | no            |
    And the roster enrolls:
      | id         | ssh        | tailscaleId   | t3EnvironmentId |
      | worker-one | worker-one | id-worker-one | environment-a   |
      | worker-two | worker-two | id-worker-two | environment-b   |
    And health reports, without any check yet, for:
      | worker-one |
      | worker-two |
    And the manager lists these T3 links:
      """
      [{"environmentId":"environment-a","status":"reachable","expiresAt":"2099-01-01T00:00:00Z","credential":"private detail"}]
      """
    When the manager checks the links with these endpoint responses:
      | https://worker-one.tail0a1b2c.ts.net | 503 |
      | https://worker-two.tail0a1b2c.ts.net | 200 |
    Then the manager ran "tailscale status --json" 1 time
    And the manager ran "t3 environment list --json" 1 time
    And the manager checked 2 endpoints at once
    And the health report of "worker-one" has exactly these checks:
      | check               | status |
      | t3:manager-endpoint | fail   |
      | t3:paired-access    | pass   |
    And the health report of "worker-two" has exactly these checks:
      | check               | status |
      | t3:manager-endpoint | pass   |
      | t3:manager-origin   | pass   |
      | t3:paired-access    | fail   |
    And the health reports do not mention "private detail"
