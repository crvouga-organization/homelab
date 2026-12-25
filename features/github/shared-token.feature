Feature: One command stores the fleet's shared GitHub token
  A rebuilt worker signs in to GitHub only from the stored token, so a fleet
  without one fails github:sync at every rebuild. state --github-token takes
  the token from a person at the manager's terminal, holds it to what the
  fleet declares, stores it through the secrets provider and signs every
  worker in with it. The token is typed with hidden input and never appears
  in a command line, the report or a message.

  Background:
    Given the fleet login is "example-user"
    And the fleet's github block is:
      """
      { "scopes": ["repo", "workflow"] }
      """
    And the fleet keeps its secrets with the "vault" provider
    And GitHub knows the token "TOKEN_N_PRIVATE_0009" as "example-user"
    And GitHub answers with the header "X-Oauth-Scopes" set to "read:org, repo, workflow"
    And the operator logs in to Vault with the session "SESSION_PRIVATE_0001"
    And the enrolled workers are "worker-one" and "worker-two"
    And it is "2026-12-01T10:00:00Z"

  Rule: The token is verified, stored, read back, and used by development workers

    Scenario: Rotation leaves workers without development permission alone
      Given the only workload of "worker-one" is "inference"
      And the only workload of "worker-two" is "ci"
      When the operator stores the token "TOKEN_N_PRIVATE_0009" at the terminal
      Then the check "github:token-store" passes
      And no worker was contacted

    Scenario: A good token is stored and every worker signs in with it
      When the operator stores the token "TOKEN_N_PRIVATE_0009" at the terminal
      Then the check "github:token-store" passes
      And the store then holds "TOKEN_N_PRIVATE_0009" as "github-token"
      And "worker-one" and "worker-two" each report "worker:github-sync" as "pass"

    Scenario: The token is asked for with hidden input, after a link that creates it
      gh refuses a token without repo and read:org, so the link asks for
      them beside what the fleet declares.
      When the operator stores the token "TOKEN_N_PRIVATE_0009" at the terminal
      Then the operator was asked once for hidden input
      And before that the operator was shown "https://github.com/settings/tokens/new?description=homelab-fleet-2026-12-01&scopes=repo,workflow,read:org"

    Scenario: A fleet that declares no scopes is offered the usual ones
      Given the fleet's github block is:
        """
        {}
        """
      When the operator stores the token "TOKEN_N_PRIVATE_0009" at the terminal
      Then before that the operator was shown "&scopes=repo,read:org,workflow,gist"

    Scenario: Neither the token nor the Vault session is in a command line, the report or a message
      When the operator stores the token "TOKEN_N_PRIVATE_0009" at the terminal
      Then no command line contains "PRIVATE"
      And nothing reported contains "PRIVATE"
      And nothing shown to the operator contains "PRIVATE"

    Scenario: The manager's own Vault login is left alone
      The write uses a session of its own that is never saved, and is revoked.
      When the operator stores the token "TOKEN_N_PRIVATE_0009" at the terminal
      Then the Vault login was given "-no-store" and "-token-only"
      And every Vault command ran in the session "SESSION_PRIVATE_0001"
      And the last Vault command was "vault token revoke -address=https://vault.example.com -self"

    Scenario: The other secrets of the shared document are kept
      When the operator stores the token "TOKEN_N_PRIVATE_0009" at the terminal
      Then this command ran: "vault kv patch -address=https://vault.example.com -mount=secret fleet/prd GITHUB_TOKEN=-"
      And no command line contains "kv put"

    Scenario: A document that does not exist yet is created, never replaced
      Given the Vault document of the token does not exist yet
      When the operator stores the token "TOKEN_N_PRIVATE_0009" at the terminal
      Then the check "github:token-store" passes
      And this command ran: "vault kv put -cas=0 -address=https://vault.example.com -mount=secret fleet/prd GITHUB_TOKEN=-"

    Scenario: A fleet that keeps its secrets in files gets a private file
      Given the fleet keeps its secrets with the "file" provider
      When the operator stores the token "TOKEN_N_PRIVATE_0009" at the terminal
      Then the check "github:token-store" passes
      And the secret file "github-token" holds "TOKEN_N_PRIVATE_0009" and is readable by its owner only

  Rule: A token the fleet cannot use is not stored

    Scenario Outline: <case> is refused as "<code>"
      Given GitHub knows the token "TOKEN_O_PRIVATE_0008" as "someone-else"
      And GitHub answers with the header "X-Oauth-Scopes" set to "<scopes>"
      And <network>
      When the operator stores the token "<token>" at the terminal
      Then the check "github:token-store" fails
      And the check "github:token-store" says "<code>"
      And the remedy of the check "github:token-store" mentions "Nothing was stored"
      And no command line contains "vault"
      And no worker was contacted
      And nothing reported contains "PRIVATE"

      Examples:
        | case                         | token                | scopes                   | network                  | code                                |
        | A token of another login     | TOKEN_O_PRIVATE_0008 | repo, read:org, workflow | GitHub can be reached    | GITHUB_LOGIN_MISMATCH               |
        | A token without a scope      | TOKEN_N_PRIVATE_0009 | repo, read:org           | GitHub can be reached    | GITHUB_PERMISSION_MISSING: workflow |
        | A token gh would not accept  | TOKEN_N_PRIVATE_0009 | repo, workflow           | GitHub can be reached    | GITHUB_PERMISSION_MISSING: read:org |
        | A token GitHub does not know | TOKEN_X_PRIVATE_0007 | repo, read:org, workflow | GitHub can be reached    | GITHUB_TOKEN_REJECTED               |
        | A token nobody could verify  | TOKEN_N_PRIVATE_0009 | repo, read:org, workflow | GitHub cannot be reached | GITHUB_UNREACHABLE                  |

    Scenario: A token that reports no scopes is refused
      Given GitHub names no scopes in its answers
      When the operator stores the token "TOKEN_N_PRIVATE_0009" at the terminal
      Then the check "github:token-store" says "GITHUB_SCOPES_NOT_OBSERVABLE"
      And no command line contains "vault"

    Scenario: What is not a token never leaves the command
      When the operator stores the token "two words PRIVATE" at the terminal
      Then the check "github:token-store" says "GITHUB_TOKEN_MALFORMED"
      And nothing reported contains "PRIVATE"
      And 0 command lines ran on any machine

  Rule: A store that does not hold the token afterwards is a failure

    Scenario: A token read back differently is not handed to the workers
      Given Vault returns "TOKEN_Z_PRIVATE_0006" whatever was written
      When the operator stores the token "TOKEN_N_PRIVATE_0009" at the terminal
      Then the check "github:token-store" fails
      And the check "github:token-store" says "GITHUB_TOKEN_READ_BACK_MISMATCH"
      And no worker was contacted
      And nothing reported contains "PRIVATE"
      And the last Vault command was "vault token revoke -address=https://vault.example.com -self"

    Scenario: A write Vault refuses is reported, and the session still revoked
      Given Vault refuses every write
      When the operator stores the token "TOKEN_N_PRIVATE_0009" at the terminal
      Then the check "github:token-store" says "GITHUB_TOKEN_NOT_STORED"
      And no worker was contacted
      And the last Vault command was "vault token revoke -address=https://vault.example.com -self"

    Scenario: A Vault login that is refused stores nothing
      Given the operator's Vault login is refused
      When the operator stores the token "TOKEN_N_PRIVATE_0009" at the terminal
      Then the check "github:token-store" says "VAULT_LOGIN_REQUIRED"
      And no command line contains "vault kv"

  Rule: A worker that cannot sign in now does not undo the rest

    Scenario: An unreachable worker is named, and the others sign in
      Given "worker-one" cannot be reached over SSH
      When the operator stores the token "TOKEN_N_PRIVATE_0009" at the terminal
      Then the check "github:token-store" passes
      And "worker-one" reports "worker:github-sync" as "GITHUB_SIGN_IN_UNCONFIRMED"
      And its remedy mentions "signs in by itself within ten minutes of being back"
      And "worker-two" reports "worker:github-sync" as "pass"
      And nothing reported contains "PRIVATE"

    Scenario: A worker that cannot read the stored token is not told to store one
      Given the sign-in job of "worker-one" ends with "GITHUB_TOKEN_MISSING"
      When the operator stores the token "TOKEN_N_PRIVATE_0009" at the terminal
      Then "worker-one" reports "worker:github-sync" as "GITHUB_TOKEN_MISSING"
      And its remedy mentions "worker:vault-renewal"

  Rule: What cannot be stored is refused before the token is asked for

    Scenario Outline: The "<provider>" provider is not written to
      Given the fleet keeps its secrets with the "<provider>" provider
      When the operator stores the token "TOKEN_N_PRIVATE_0009" at the terminal
      Then it is refused, saying 'cannot write to the "<provider>" secrets provider'
      And the operator was asked for nothing

      Examples:
        | provider |
        | env      |
        | sops     |

    Scenario: A fleet with a token per node has no shared one to store
      Given the fleet's github block is:
        """
        { "credential": "per-node" }
        """
      When the operator stores the token "TOKEN_N_PRIVATE_0009" at the terminal
      Then it is refused, saying "per-node"
      And the operator was asked for nothing

    Scenario: Without a terminal the token is not taken another way
      When the operator stores a token without a terminal
      Then it is refused, saying "never takes it from an argument"
