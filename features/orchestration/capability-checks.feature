Feature: A capability is checked only when it is required, and a check keeps nothing it saw
  A registration says which capabilities a computer requires. A capability
  that is not required is skipped without asking anything; one that is
  required is asked through its own CLI, and what that CLI printed never
  reaches a report.

  Scenario: A checkout that requires no capability contacts no service
    Given a checkout at commit "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    When the checkout is probed for no capability
    Then nothing but git was run
    And exactly these capabilities are skipped, and they are every capability there is:
      | github      |
      | vault       |
      | t3          |
      | vscode      |
      | toolchain   |
      | services    |
      | workstation |
      | worker      |

  Scenario Outline: A failed "<capability>" check exposes no credential, error or command output
    Given every command fails, printing "token=never-print-this" and the error output "password=never-print-this"
    When the capability "<capability>" is checked for the checkout "/repo"
    Then at least one check has failed
    And "never-print-this" appears nowhere in what is reported

    Examples:
      | capability |
      | github     |
      | vault      |
      | t3         |
      | vscode     |
      | toolchain  |

  Scenario Outline: VS Code is ready only when the Remote-SSH extension is among those installed: <case>
    A VS Code CLI that merely answers is not the extension.
    Given every command succeeds, printing "<extensions>"
    When the capability "vscode" is checked for the checkout "/repo"
    Then the first check has the status "<status>"

    Examples:
      | case                  | extensions                    | status |
      | the extension, listed | ms-vscode-remote.remote-ssh\n | pass   |
      | another extension     | unrelated.extension           | fail   |

  Scenario: A Vault that does not answer the node is not reported as a login that lapsed
    A login or a new token does not help when Vault itself is silent, so the
    check says which of the two it found. Vault's status needs no login.
    Given any "vault" command fails with the error output "dial tcp: connect: connection refused"
    When the capability "vault" is checked for the checkout "/repo"
    Then the first check is "auth:vault"
    And the first check has the status "fail"
    And the first check says "VAULT_UNREACHABLE"

  Scenario: A Vault that answers a node whose session does not is a login that lapsed
    Given any "vault" command fails with the error output "permission denied"
    But a command with the argument "status" succeeds, printing:
      """
      { "sealed": false }
      """
    When the capability "vault" is checked for the checkout "/repo"
    Then the first check is "auth:vault"
    And the first check has the status "fail"
    And the first check says "vault check failed (exit); no credential output retained."

  Scenario: T3 reports its settings, its local API, the relay and the untested end-to-end path separately
    Given a command with the argument "status" succeeds, printing:
      """
      { "connect": { "enabled": true, "revoked": false }, "token": "never-print-this" }
      """
    And a command with the argument "relay.t3.codes" succeeds, printing "401 0.142"
    And every other command succeeds, printing "[]"
    When the capability "t3" is checked for the checkout "/repo"
    Then the statuses of the checks are, in order:
      | pass |
      | pass |
      | pass |
      | skip |
    And the check "t3:relay" has the status "pass"
    And "never-print-this" appears nowhere in what is reported

  Scenario: A relay that answers slowly warns, never fails
    A slow relay is T3's upstream service, not this machine, so it must not
    block readiness or suggest restarting a worker.
    Given a command with the argument "status" succeeds, printing:
      """
      { "connect": { "enabled": true, "revoked": false } }
      """
    And a command with the argument "relay.t3.codes" succeeds, printing "401 8.457"
    And every other command succeeds, printing "[]"
    When the capability "t3" is checked for the checkout "/repo"
    Then the check "t3:relay" has the status "warn"
    And a check says "T3_RELAY_DEGRADED: the T3 relay answered in 8457 ms, slower than a healthy relay."
    And the check "t3:api" has the status "pass"

  Scenario: A relay that answers with a server error warns, never fails
    Given a command with the argument "status" succeeds, printing:
      """
      { "connect": { "enabled": true, "revoked": false } }
      """
    And a command with the argument "relay.t3.codes" succeeds, printing "504 10.44"
    And every other command succeeds, printing "[]"
    When the capability "t3" is checked for the checkout "/repo"
    Then the check "t3:relay" has the status "warn"
    And a check says "T3_RELAY_DEGRADED: the T3 relay answered 504."
    And the check "t3:api" has the status "pass"

  Scenario: A relay that does not answer warns, never fails
    Given a command with the argument "status" succeeds, printing:
      """
      { "connect": { "enabled": true, "revoked": false } }
      """
    And any "curl" command fails with the error output "connect: connection refused"
    And every other command succeeds, printing "[]"
    When the capability "t3" is checked for the checkout "/repo"
    Then the check "t3:relay" has the status "warn"
    And a check says "T3_RELAY_UNREACHABLE: the T3 relay did not answer this machine."
    And "connection refused" appears nowhere in what is reported

  Scenario: A T3 connection that was revoked fails the settings check
    Given every command succeeds, printing '{"connect":{"enabled":true,"revoked":true}}'
    When the capability "t3" is checked for the checkout "/repo"
    Then the first check has the status "fail"

  Scenario Outline: A private worker needs no additional tunnel, but its settings must be readable and unrevoked
    Given a command with the argument "status" succeeds, printing:
      """
      {"connect":<settings>,"token":"never-print-this"}
      """
    And a command with the argument "relay.t3.codes" succeeds, printing "401 0.142"
    And every other command succeeds, printing "[]"
    When T3 is checked on worker "worker-one"
    Then the checks are:
      | id          | status   |
      | t3:settings | <status> |
      | t3:api      | pass     |
      | t3:relay    | pass     |
    And "never-print-this" appears nowhere in what is reported
    And no command with the argument "up" was run
    And 4 commands were run

    Examples:
      | settings                           | status |
      | {"enabled":false,"revoked":false}  | pass   |
      | {"enabled":false,"revoked":true}   | fail   |
      | {"enabled":false}                  | fail   |
      | {"revoked":false}                  | fail   |
      | null                               | fail   |

  Scenario: A disabled tunnel needs attention on a worker that declares a Connect route
    Given worker "worker-one" requires the Connect origin "https://connect.example.com"
    And every command succeeds, printing '{"connect":{"enabled":false,"revoked":false}}'
    When T3 is checked on worker "worker-one"
    Then the check "t3:settings" has the status "fail"
    And the settings remedy mentions "t3ConnectOrigin"
    And no command with the argument "up" was run

  Scenario: A private worker reports revocation without suggesting a new tunnel
    Given every command succeeds, printing '{"connect":{"enabled":true,"revoked":true}}'
    When T3 is checked on worker "worker-one"
    Then the check "t3:settings" has the status "fail"
    And the settings remedy mentions "private link"
    And "--connect" appears nowhere in what is reported

  Scenario: With no t3 launcher on PATH, the pinned native CLI is used
    The SSH session may lack the user launcher on PATH.
    Given the shell finds the t3 executable only at "/home/dev/.local/share/personal/tools/t3-0.1.8-linux-arm64/t3"
    And a command with the argument "status" succeeds, printing:
      """
      { "connect": { "enabled": true, "revoked": false } }
      """
    And every other command succeeds, printing "[]"
    When the capability "t3" is checked for the checkout "/repo"
    Then besides the shell, these executables were run, in order:
      | /home/dev/.local/share/personal/tools/t3-0.1.8-linux-arm64/t3 |
      | /home/dev/.local/share/personal/tools/t3-0.1.8-linux-arm64/t3 |
      | curl |
    And no check has failed
