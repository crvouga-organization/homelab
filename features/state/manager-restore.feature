Feature: A replacement manager is checked, then restored from the bucket
  `recover --dry-run` verifies every prerequisite of a manager restore
  on a clean machine and lists what would be restored, changing nothing.
  docs/manager-recovery.md is the runbook. Manager "a" is the old manager;
  manager "b" is a clean Mac that has only the documented inputs: the
  project's fleet.json, the bucket and its credentials, its local host name,
  Git, Tailscale and Docker.

  Background:
    Given managers "a" and "b" replicate to one bucket
    And manager "a" changed the configuration to "from a"
    And "~/project/fleet.json" on manager "b" holds the example fleet with the bucket:
      """
      { "directory": "$BUCKET" }
      """
    And commands on manager "b" are passed:
      | HOMELAB_CONFIG | ~/project/fleet.json |
    And manager "b" is a clean Mac named "manager-mac" with Git, Tailscale and Docker
    And bucket downloads are counted from now on

  Scenario: The dry run passes on a clean Mac with only the documented inputs
    When the operator runs "recover --dry-run" on manager "b"
    Then the command exits 0
    And the report lists exactly these checks:
      | restore:configuration    | pass |
      | restore:bucket           | pass |
      | restore:state            | pass |
      | restore:host-name        | pass |
      | restore:git              | pass |
      | restore:tailscale        | pass |
      | restore:container-engine | pass |
    And the report contains "Sign in to each provider in T3 Code"
    And the fleet state of manager "b" holds no configuration

  Scenario: A machine with another local host name fails the dry run with the command that names it
    Given manager "b" is a clean Mac named "some-laptop" with Git, Tailscale and Docker
    When the operator runs "recover --dry-run" on manager "b"
    Then the command exits 1
    And the report includes these checks:
      | restore:host-name | fail |
    And the report contains "scutil --set LocalHostName manager-mac"

  Scenario: A bucket that holds no fleet state fails the dry run
    Given the bucket was emptied
    When the operator runs "recover --dry-run" on manager "b"
    Then the report includes these checks:
      | restore:state | fail |

  Scenario: The restore takes the fleet state from the bucket
    When the operator runs "recover" on manager "b"
    Then the command exits 0
    And the manager requested 1 bucket download
    And the report includes these checks:
      | restore:applied | pass |
    And the fleet state of manager "b" holds the configuration "from a"

  Scenario: A replacement with mise installs the pinned Litestream on first use
    Given the pinned Litestream is not installed where manager "b" runs
    When the operator runs "recover" on manager "b"
    Then the command exits 0
    And "mise install --locked litestream" was run
    And the manager requested 1 bucket download
    And the fleet state of manager "b" holds the configuration "from a"

  Scenario: A preview explains how to get the missing Litestream
    Given the pinned Litestream is not installed where manager "b" runs
    When the operator runs "recover --dry-run" on manager "b"
    Then the command exits 1
    And the report contains "With mise available, recover installs it on first use"
    And the fleet state of manager "b" holds no configuration

  Scenario: The wrong machine never installs the fleet state
    Given manager "b" is a clean Mac named "some-laptop" with Git, Tailscale and Docker
    When the operator runs "recover" on manager "b"
    Then the command exits 1
    And the fleet state of manager "b" holds no configuration
    And the output does not contain "Restored the fleet state"

  Scenario: Recovery preserves changes waiting for the bucket
    Given manager "b" refreshed its copy
    And the bucket stopped answering
    And manager "b" changed the configuration to "waiting"
    And the bucket answered again
    When the operator runs "recover" on manager "b"
    Then the command exits 1
    And the report contains "local-ahead"
    And the fleet state of manager "b" holds the configuration "waiting"
    And manager "b" has changes waiting for the bucket
