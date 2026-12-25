Feature: How a fleet signs in to GitHub is declared in its fleet configuration
  The optional "github" block of fleet.json says who the manager signs in as,
  whether nodes share a token, what the token must be able to do and which
  repository may be used to verify it. Anything else in it is refused.

  Scenario: Without a block, the manager uses the fleet login and every node shares one token
    When the github block is absent
    Then the manager signs in as "fleet"
    And the credential is "shared"

  Scenario Outline: A block that <case> is refused
    When the github block <block> is read
    Then the configuration is refused, saying "Invalid github block"

    Examples:
      | case                              | block                                          |
      | names an unknown field            | { "token": "x" }                               |
      | names a manager login that is not one | { "manager": { "login": "not a login" } } |
      | names an unknown credential       | { "credential": "app" }                        |
      | names a sandbox that is no repository | { "sandbox": "sandbox" }                   |
      | lists a scope twice               | { "scopes": ["repo", "repo"] }                 |

  Scenario: A Vault fleet that names no location for the GitHub token keeps it in the shared document
    Then a Vault fleet reads "github-token" from "fleet/prd" field "GITHUB_TOKEN"

  Scenario: A runners block names a fixed count and the App that registers them
    When the github block {"runners":{"organization":"example-org","globalNamespace":"example","name":"homelab","workflows":["example-org/homelab/.github/workflows/runners.yml@refs/heads/main"],"app":{"clientId":"Iv1.example","installationId":1}}} is read
    Then the runners are "homelab" in "example-org" under "example", 1 each, with the labels "homelab"

  Scenario: A runners block that names an unknown field is refused
    When the github block {"runners":{"organization":"example-org","globalNamespace":"example","name":"homelab","idle":1,"workflows":["example-org/homelab/.github/workflows/runners.yml@refs/heads/main"],"app":{"clientId":"Iv1.example","installationId":1}}} is read
    Then the configuration is refused, saying "Invalid github block"

  Scenario: A runners block that still names a minimum is refused
    When the github block {"runners":{"organization":"example-org","globalNamespace":"example","name":"homelab","min":0,"workflows":["example-org/homelab/.github/workflows/runners.yml@refs/heads/main"],"app":{"clientId":"Iv1.example","installationId":1}}} is read
    Then the configuration is refused, saying "Invalid github block"

  Scenario: A runners block whose name part contains the separator is refused
    When the github block {"runners":{"organization":"example-org","globalNamespace":"ex--ample","name":"homelab","workflows":["example-org/homelab/.github/workflows/runners.yml@refs/heads/main"],"app":{"clientId":"Iv1.example","installationId":1}}} is read
    Then the configuration is refused, saying "Invalid github block"

  Scenario Outline: Only dedicated groups and exact workflow refs in this organisation are accepted
    When the github block {"runners":{"organization":"example-org","globalNamespace":"example","name":"<name>",<access>,"app":{"clientId":"Iv1.example","installationId":1}}} is read
    Then the configuration is refused, saying "Invalid github block"

    Examples:
      | name    | access                                                                                               |
      | Default | "workflows":["example-org/homelab/.github/workflows/runners.yml@refs/heads/main"]                      |
      | pool    | "group":"dEfAuLt","workflows":["example-org/homelab/.github/workflows/runners.yml@refs/heads/main"]    |
      | pool    | "repositories":["example-org/homelab"]                                                                |
      | pool    | "workflows":[]                                                                                       |
      | pool    | "workflows":["outside-org/homelab/.github/workflows/runners.yml@refs/heads/main"]                      |
      | pool    | "workflows":["example-org/homelab/.github/workflows/runners.yml@main"]                                 |
      | pool    | "workflows":["example-org/homelab/.github/workflows/runners.yml@refs/heads/*"]                         |
      | pool    | "workflows":["example-org/homelab/.github/workflows/../runners.yml@refs/heads/main"]                   |
      | pool    | "workflows":["example-org/homelab/.github/workflows/runners.yml@refs/heads/release/../main"]           |
