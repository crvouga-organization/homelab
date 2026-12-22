@vault
Feature: Each worker's Vault token is its own
  The manager issues every worker a token under a policy of its own and keeps
  it in a document of its own. A worker's token reads the fleet's shared
  document and its own, never another worker's, and a retired worker's token
  stops working. This runs against a Vault development server, with the Vault
  mise.toml pins.

  Background:
    Given a Vault development server holding the fleet's shared document
    And the manager has issued "worker-one" and "worker-two" their tokens

  Scenario: One worker cannot read another worker's token
    When "worker-one" reads the token document of "worker-two" with its own token
    Then Vault refuses it
    And the development server has not stored a Vault login

  Scenario: A worker reads its own token document and the shared one
    When "worker-one" reads the token document of "worker-one" with its own token
    Then Vault answers it
    And "worker-one" can read the fleet's shared document

  Scenario: Only the anchor reads the secrets of the singleton services, and only while it is the anchor
    A policy takes effect on a token already issued, so naming another
    anchor moves the secrets without a new token on either worker.
    Given the anchor was "worker-one", which can read the tunnel's document
    When the fleet names the anchor "worker-two" and the manager grants its secrets
    Then "worker-two" can read the tunnel's document
    And "worker-one" cannot read the tunnel's document
    And "worker-one" can read the fleet's shared document

  Scenario: A policy homelab did not write is never replaced
    Given the policy of "worker-one" was replaced by hand
    When the fleet names the anchor "worker-one" and the manager grants its secrets
    Then granting fails with "ANCHOR_SECRETS_NOT_GRANTED"
    And the policy of "worker-one" is still the one written by hand

  Scenario: After its token is revoked, a retired worker's token no longer authenticates
    When the manager revokes the token of "worker-one"
    Then the earlier token of "worker-one" no longer authenticates
    And the token of "worker-two" still authenticates

  Scenario: A worker says which token it uses without giving it away
    A rename revokes the old token only once the worker answers with the
    accessor of the new one.
    When "worker-one" is asked which token it is logged in with
    Then it answers with the accessor in its own document

  Scenario: Revoking a token that is gone already is no failure
    An interrupted rename or retirement does it twice.
    Given the token of "worker-one" was revoked and its document is still there
    When the manager revokes the token of "worker-one"
    Then the earlier token of "worker-one" no longer authenticates

  Scenario: The fleet's GitHub token is stored beside the other shared secrets, in a session of its own
    Given Vault has the user "fleet-user", who may write the fleet mount
    When "fleet-user" stores the GitHub token "TOKEN_N_PRIVATE_0009" through Vault
    Then the token read back is "TOKEN_N_PRIVATE_0009"
    And "worker-one" can read the fleet's shared document
    And the session it was stored in no longer authenticates
    And the development server has not stored a Vault login

  Scenario: A GitHub token kept in a document of its own creates that document
    Given Vault has the user "fleet-user", who may write the fleet mount
    And the fleet keeps the GitHub token in the document "fleet/github"
    When "fleet-user" stores the GitHub token "TOKEN_N_PRIVATE_0009" through Vault
    Then the token read back is "TOKEN_N_PRIVATE_0009"
