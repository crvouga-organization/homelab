Feature: Workers share signed Turborepo outputs only on request
  Scenario: Preview needs no cache credentials and opens no listener
    Given a project with no roster
    When the operator runs "homelab cache --project demo --port 9200 --json"
    Then it exits with 0
    And in the answer, "serving" is false
    And in the answer, "port" is 9200

  Scenario: Identical remote-only builds skip all task work in a fresh checkout
    When these Turbo builds run in separate checkouts of "demo":
      | access    | input   |
      | disabled  | first   |
      | writer    | first   |
      | reader    | first   |
      | reader    | changed |
      | wrong-key | first   |
      | offline   | first   |
    Then the build budgets and restored outputs are:
      | tasks | uploads | downloads | output  |
      | 1     | 0       | 0         | first   |
      | 1     | 1       | 0         | first   |
      | 0     | 0       | 1         | first   |
      | 1     | 0       | 0         | changed |
      | 1     | 0       | 1         | first   |
      | 1     | 0       | 0         | first   |

  Scenario: Only the project's writer can publish and an accepted hash is immutable
    When the "demo" cache with 6 bytes of storage receives:
      | role     | project | method | hash | body    |
      | unknown  | demo    | GET    | a    |         |
      | writer   | other   | PUT    | a    | leak    |
      | reader   | demo    | PUT    | a    | poison  |
      | unsigned | demo    | PUT    | a    | poison  |
      | writer   | demo    | PUT    | a    | one     |
      | writer   | demo    | PUT    | a    | two     |
      | reader   | other   | GET    | a    |         |
      | reader   | demo    | GET    | a    |         |
      | writer   | demo    | PUT    | b    | two     |
      | reader   | demo    | HEAD   | a    |         |
      | writer   | demo    | PUT    | c    | bigfile |
      | writer   | demo    | PUT    | c    | new     |
      | reader   | demo    | GET    | b    |         |
      | reader   | demo    | GET    | a    |         |
    Then the artifact responses in order are:
      | status | body |
      | 401    |      |
      | 403    |      |
      | 403    |      |
      | 400    |      |
      | 200    |      |
      | 200    |      |
      | 403    |      |
      | 200    | one  |
      | 200    |      |
      | 200    |      |
      | 413    |      |
      | 200    |      |
      | 404    |      |
      | 200    | one  |
