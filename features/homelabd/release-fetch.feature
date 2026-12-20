Feature: The newest release is put on disk as a revision
  homelabd asks GitHub for the newest release of the source repository,
  verifies and unpacks it into revisions/<commit>, and says whether the
  canaries have cleared it for this worker. It applies nothing itself.

  Background:
    Given the source repository is "example-org/homelab"
    And the soak period is 30 minutes
    And the time is "2026-12-20T12:00:00Z"
    And "worker-b" is a worker

  Scenario: A repository with no release leaves the worker as it is
    Given the repository has no release
    When homelabd runs one pass
    Then it finds no release

  Scenario: A new release is downloaded into the revision of its commit
    Given the newest release is "1.4.0", built from the commit "cccccccccccccccccccccccccccccccccccccccc"
    When homelabd runs one pass
    Then the release is ready as the revision "cccccccccccccccccccccccccccccccccccccccc"
    And the release was downloaded
    And the revision "cccccccccccccccccccccccccccccccccccccccc" is on disk

  Scenario: A release already on disk is not downloaded again
    Given the newest release is "1.4.0", built from the commit "cccccccccccccccccccccccccccccccccccccccc"
    And the release "1.4.0" is already on disk as the revision "cccccccccccccccccccccccccccccccccccccccc"
    When homelabd runs one pass
    Then the release is ready as the revision "cccccccccccccccccccccccccccccccccccccccc"
    And the release was not downloaded

  Scenario: A release that fails verification is never unpacked
    Given the newest release is "1.4.0", built from the commit "cccccccccccccccccccccccccccccccccccccccc"
    And the release's attestation does not verify
    When homelabd runs one pass
    Then the pass fails with "RELEASE_ATTESTATION_FAILED"
    And no revision is on disk

  Scenario: A worker waits for its canary before applying
    Given the newest release is "1.4.0", built from the commit "cccccccccccccccccccccccccccccccccccccccc"
    And "worker-a" is a canary
    When homelabd runs one pass
    Then the pass waits for the canary "worker-a"
    But the revision "cccccccccccccccccccccccccccccccccccccccc" is on disk
