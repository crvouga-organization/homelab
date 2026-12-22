Feature: The bucket keeps the deployments the fleet may still need
  Every deployment adds a manifest and, for a new revision, a bundle of a few
  megabytes to the bucket. Once a new one is published the older ones go: what
  stays is the deployment the pointer names, the one it named before, and the
  latest of each of the last five revisions.

  A revision is written here as one hexadecimal digit: "a" is the
  commit "aaaa…".

  Background:
    Given a pull bucket

  Scenario: Older releases go when a new one is published
    Given these deployments were published, one after the other:
      | revision | config | days ago |
      | a        | one    | 9        |
      | b        | one    | 8        |
      | c        | one    | 7        |
      | d        | one    | 6        |
      | e        | one    | 5        |
      | f        | one    | 4        |
    When the revision "9" is published with the config "one"
    Then the bucket holds the bundles of the revisions "9, c, d, e, f"
    And the bucket holds 5 deployment manifests
    And the pointer names a deployment of "9" that is whole

  Scenario: A changed configuration does not push out the revision before it
    A rollback goes to the last revision, however often the configuration
    changed since.
    Given these deployments were published, one after the other:
      | revision | config | days ago |
      | a        | one    | 9        |
      | b        | one    | 8        |
      | b        | two    | 7        |
      | b        | three  | 6        |
      | b        | four   | 5        |
      | b        | five   | 4        |
      | b        | six    | 3        |
    When the revision "b" is published with the config "seven"
    Then the bucket holds the bundles of the revisions "a, b"
    And the bucket holds a deployment of "a"
    And the bucket holds a deployment of "b" with the config "six"
    And the bucket holds 3 deployment manifests

  Scenario: The deployment the pointer named before stays, however old it is
    Given these deployments were published, one after the other:
      | revision | config | days ago |
      | b        | one    | 8        |
      | c        | one    | 7        |
      | d        | one    | 6        |
      | e        | one    | 5        |
      | f        | one    | 4        |
      | a        | one    | 30       |
    When the revision "9" is published with the config "one"
    Then the bucket holds the bundles of the revisions "9, a, d, e, f"

  Scenario: What was uploaded within the last day stays
    Given these deployments were published, one after the other:
      | revision | config | days ago |
      | a        | one    | 0.5      |
      | b        | one    | 0.5      |
      | c        | one    | 0.4      |
      | d        | one    | 0.3      |
      | e        | one    | 0.2      |
      | f        | one    | 0.1      |
    When the revision "9" is published with the config "one"
    Then the bucket holds the bundles of the revisions "9, a, b, c, d, e, f"

  Scenario: A bundle another publisher has only just uploaded is not taken for a leftover
    The manager and the anchor both publish. A bundle is there before the
    manifest that names it.
    Given a bundle of the revision "d" that no manifest names, uploaded 0.01 days ago
    And a bundle of the revision "e" that no manifest names, uploaded 3 days ago
    When the revision "a" is published with the config "one"
    Then the bucket holds the bundles of the revisions "a, d"

  Scenario: A bundle left from long ago is uploaded again when its revision is published
    It is then too young for another publisher to remove.
    Given a bundle of the revision "a" that no manifest names, uploaded 3 days ago
    When the revision "a" is published with the config "one"
    Then the bundle of the revision "a" was uploaded within the last day

  Scenario: Nothing is removed when somebody else published meanwhile
    Given these deployments were published, one after the other:
      | revision | config | days ago |
      | a        | one    | 9        |
      | b        | one    | 8        |
      | c        | one    | 7        |
      | d        | one    | 6        |
      | e        | one    | 5        |
    And the pointer goes back to the deployment of "a" while the bucket is listed
    When the revision "f" is published with the config "one"
    Then the bucket holds the bundles of the revisions "a, b, c, d, e, f"

  Scenario: A bucket that refuses to list its objects still takes the deployment
    Given the bucket refuses to list its objects
    When the revision "a" is published with the config "one"
    Then the pointer names a deployment of "a" that is whole
    And converge warns with "DEPLOYMENT_PRUNE_FAILED"

  Scenario: An S3 bucket is pruned however many pages its listing has
    Given the bucket is on an S3 service that lists 2 objects at a time
    And these deployments were published, one after the other:
      | revision | config | days ago |
      | a        | one    | 9        |
      | b        | one    | 8        |
      | c        | one    | 7        |
      | d        | one    | 6        |
      | e        | one    | 5        |
      | f        | one    | 4        |
    When the revision "9" is published with the config "one"
    Then the bucket holds the bundles of the revisions "9, c, d, e, f"
    And the bucket holds 5 deployment manifests
