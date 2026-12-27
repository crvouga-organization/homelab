Feature: Compare the canary's release with the pull agent without applying it
  Background:
    Given the source repository is "example-org/homelab"
    And the time is "2026-12-20T12:00:00Z"
    And "worker-b" is a worker
    And the newest release is "1.4.0", built from the commit "cccccccccccccccccccccccccccccccccccccccc"

  Scenario: The canary agrees with the verified pull without replacing the checkout
    Given the deployment at "cccccccccccccccccccccccccccccccccccccccc" names "worker-b" as canary
    And the canary verified this deployment at "2026-12-20T11:59:00Z"
    When homelabd runs in report-only mode
    Then the release matches the deployment
    And the report confirms the pull agent verified the deployment
    And the worker checkout and the bucket are unchanged
    And the temporary release is gone

  Scenario: An older published revision and an old receipt stay visible as differences
    Given the deployment at "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" names "worker-b" as canary
    And the canary verified this deployment at "2026-12-19T11:59:00Z"
    When homelabd runs in report-only mode
    Then the release differs from the deployment
    And the report leaves the deployment unverified
    And the worker checkout and the bucket are unchanged

  Scenario: A pull completed during the release lookup counts in the comparison
    Given the deployment at "cccccccccccccccccccccccccccccccccccccccc" names "worker-b" as canary
    And the canary will verify this deployment during release lookup
    When homelabd runs in report-only mode
    Then the release matches the deployment
    And the report confirms the pull agent verified the deployment
    And the temporary release is gone

  Scenario Outline: A named canary outside the rollout never checks for releases
    Given the deployment has a <scope> canary
    And the deployment at "cccccccccccccccccccccccccccccccccccccccc" names "worker-b" as canary
    When homelabd runs in report-only mode
    Then the trial is skipped without a release lookup
    And the worker checkout and the bucket are unchanged

    Examples:
      | scope      |
      | parked     |
      | non-target |

  Scenario: The trial skips another worker without contacting GitHub
    Given the deployment at "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" names "worker-a" as canary
    When homelabd runs in report-only mode
    Then the trial is skipped without a release lookup
    And the worker checkout and the bucket are unchanged

  Scenario: An invalid attestation never becomes a comparison
    Given the deployment at "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" names "worker-b" as canary
    And the release's attestation does not verify
    When homelabd runs in report-only mode
    Then the trial fails with "RELEASE_ATTESTATION_FAILED"
    And the worker checkout and the bucket are unchanged
    And the temporary release is gone

  Scenario: Publication during release verification invalidates the comparison
    Given the deployment at "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" names "worker-b" as canary
    And the anchor will publish revision "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" during release lookup
    When homelabd runs in report-only mode
    Then the comparison is discarded as superseded
    And the temporary release is gone
