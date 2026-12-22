Feature: A rename that is declared is carried out before anything else
  A project's fleet.json says which id a worker had before. While the fleet
  still knows the worker by that id, a converge would enroll the new id as a
  second worker. It stops first and names the command that renames it.

  Background:
    Given converge runs on a manager with no worker enrolled
    And "~/fleet.json" on the manager declares that "worker-two" of the example fleet was renamed "worker-new"
    And the process runs with the fleet.json "~/fleet.json"

  Scenario Outline: A converge that <verb> stops while the fleet has the worker under its old id
    Given the roster "state:roster" of the manager was written as:
      """
      {"version":1,"nodes":[{"id":"worker-two","ssh":"worker-two","workspace":"/home/dev"}]}
      """
    When converge <verb> revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    Then the command exits 1
    And the report contains "FLEET_RENAME_PENDING"
    And the report tells the operator "homelab rename --from worker-two --to worker-new --apply --yes"
    And the manager has no enrollment

    Examples:
      | verb     |
      | runs for |
      | previews |

  Scenario: It goes on once the worker is renamed
    Given the roster "state:roster" of the manager was written as:
      """
      {"version":1,"nodes":[{"id":"worker-new","ssh":"worker-two","workspace":"/home/dev"}]}
      """
    When converge runs for revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    Then the report does not contain "FLEET_RENAME_PENDING"
