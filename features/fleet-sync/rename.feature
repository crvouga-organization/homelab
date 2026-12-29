Feature: A machine gets another id without being enrolled again
  A worker's id is in the configuration, the roster, the enrollment, its
  pinned host key, its Vault token, its monitoring system and its own pull
  unit. `homelab rename` moves all of them in an order in which the worker
  can always be reached, always pull and always read its secrets, and in which
  every step can be the last one: the command is run again to go on.

  Background:
    Given a fleet of "worker-one" and "worker-two" that pull their deployments

  Rule: Nothing is changed before --apply --yes, or when something is missing

    Scenario: A preview only says what would change
      Given the project's fleet.json declares that "worker-new" was "worker-one"
      When the operator renames "worker-one" to "worker-new" without --apply --yes
      Then the rename only plans
      And nothing of the fleet was changed

    Scenario: A project's own fleet.json declares the rename first
      It belongs to the project, so the command says what to write there.
      When the operator renames "worker-one" to "worker-new"
      Then the command exits with 1
      And the rename reports:
        | rename:preflight | fail | RENAME_NOT_DECLARED |
      And nothing of the fleet was changed

    Scenario Outline: A rename that would leave the worker without something is refused with <code>
      Given the project's fleet.json declares that "worker-new" was "worker-one"
      And this stands in the way: <obstacle>
      When the operator renames "worker-one" to "worker-new"
      Then the command exits with 1
      And the rename reports:
        | rename:preflight | fail | <code> |
      And nothing of the fleet was changed

      Examples:
        | code                        | obstacle                                                     |
        | RENAME_WORKER_PARKED        | the worker is parked                                         |
        | RENAME_ID_IN_USE            | Vault holds a token of another worker-new                    |
        | RENAME_SECRET_MISSING       | each worker has its own GitHub token and worker-new has none |
        | RENAME_SECRET_MISSING       | worker-one serves models through a tunnel whose token worker-new lacks |
        | SECRET_READ_BLOCKED         | each worker has its own GitHub token and the provider does not answer |
        | RENAME_RELEASE_NOT_DEPLOYED | the workers are deployed another release                     |
        | RENAME_NOT_ENROLLED         | the roster has neither id                                    |

  Rule: The worker keeps what it uses until it has the new one

    Background:
      Given the project's fleet.json declares that "worker-new" was "worker-one"

    Scenario: The fleet knows the worker by its new id, and the worker is told through its pull
      When the operator renames "worker-one" to "worker-new"
      Then the command exits with 0
      And the fleet state knows "worker-new" in every record and "worker-one" in none
      And all of it was one change of the fleet state
      And the worker is trusted by the same host key as "worker-new", and not as "worker-one"
      And the deployment names the canary "worker-one" and has "worker-new" in its configuration
      And the hub still has one system for it, named "worker-new"
      And the rename reports:
        | worker:renamed | warn | RENAME_PENDING |

    Scenario: A private origin needs no token of a tunnel under the new id
      Given the models of "worker-one" stay private, and only a tunnel's token is missing for "worker-new"
      When the operator renames "worker-one" to "worker-new"
      Then the command exits with 0

    Scenario: The old token is revoked once the worker uses the new one
      When the operator renames "worker-one" to "worker-new"
      Then the worker uses the token of "worker-new" and only the old one is revoked
      And no command line and no report contains a token

    Scenario: A worker that is off keeps its token
      Given the worker does not answer
      When the operator renames "worker-one" to "worker-new"
      Then the command exits with 1
      And the rename reports:
        | auth:worker-token | fail | RENAME_TOKEN_NOT_DELIVERED |
      And the old token is not revoked

    Scenario: The command is run again once the worker is back
      Given the worker does not answer
      And the operator has renamed "worker-one" to "worker-new"
      And the worker answers again
      When the operator renames "worker-one" to "worker-new"
      Then the command exits with 0
      And the worker uses the token of "worker-new" and only the old one is revoked

    Scenario Outline: A command killed at "<step>" revoked nothing the worker uses
      Given the command is killed at "<step>"
      When the operator renames "worker-one" to "worker-new"
      Then the process was killed
      And the token the worker uses is not revoked
      And the worker is trusted by the same host key as "worker-new", and not as "worker-one"

      Examples:
        | step               |
        | policy write       |
        | token create       |
        | kv put             |
        | 'login'            |
        | lookup-self        |
        | token revoke       |
        | kv metadata delete |
        | policy delete      |

    Scenario Outline: A command killed at "<step>" is finished by the next one
      Given the command is killed at "<step>"
      And the operator has renamed "worker-one" to "worker-new"
      When the operator renames "worker-one" to "worker-new"
      Then the command exits with 0
      And the fleet state knows "worker-new" in every record and "worker-one" in none
      And the worker uses the token of "worker-new" and only the old one is revoked

      Examples:
        | step               |
        | policy write       |
        | token create       |
        | kv put             |
        | 'login'            |
        | lookup-self        |
        | token revoke       |
        | kv metadata delete |
        | policy delete      |

    Scenario: The rename is complete when the worker reports under its new id
      Given the operator has renamed "worker-one" to "worker-new"
      And the worker has reported as "worker-new"
      When the operator renames "worker-one" to "worker-new"
      Then the command exits with 0
      And the rename reports:
        | worker:renamed | pass |
      And the deployment names the canary "worker-new" and has "worker-new" in its configuration
      And the bucket holds a report of "worker-new" and none of "worker-one"
      And running it again changes nothing

    Scenario: A tailnet name that changed with the id is taken over
      Given the project's fleet.json also gives it the tailnet name "worker-new.tail0a1b2c.ts.net"
      When the operator renames "worker-one" to "worker-new"
      Then the roster reaches "worker-new" at "worker-new.tail0a1b2c.ts.net"

  Rule: A configuration kept in the fleet state is changed by the command itself

    Scenario: The worker is renamed wherever the configuration names it
      Given both workers run on a UPS plugged into "worker-one"
      And the configuration is kept in the fleet state, with "worker-one" as the anchor
      When the operator renames "worker-one" to "worker-new"
      Then the command exits with 0
      And the fleet state knows "worker-new" in every record and "worker-one" in none
      And the anchor in the fleet state is "worker-new"
      And both workers in the fleet state run on a UPS plugged into "worker-new"

  Rule: The manager is known by the name the machine gives itself

    Scenario: The host name comes first
      Given the manager calls itself "manager-mac", and fleet.json has it as "manager-new"
      When the operator renames "manager-mac" to "manager-new"
      Then the command exits with 1
      And the rename reports:
        | rename:preflight | fail | RENAME_MANAGER_HOST_NAME |
      And nothing of the fleet was changed

    Scenario: The configuration and the monitoring system follow
      Given the manager calls itself "manager-new", and fleet.json has it as "manager-new"
      When the operator renames "manager-mac" to "manager-new"
      Then the command exits with 0
      And the fleet state names the manager "manager-new"
