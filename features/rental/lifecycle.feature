Feature: Cloud GPU rental lifecycle, approval gates and cost safety
  Provisioning, extending, reconciling and tearing down ephemeral cloud GPU
  nodes require explicit approval before billing, enforce hard budget and
  expiration caps, clean up orphans on failure and verify billing release
  through the provider API.

  Background:
    Given these live provider offers for "rtx-5090":
      | provider   | offerId      | region  | virtualization | hourlyRate | storageHourly | reliability | autoStop |
      | tensordock | td-us-1:5090 | US-East | vm             | 0.72       | 0.014         | 0.99        | false    |
      | runpod     | rp-5090@US   | US-East | container      | 1.39       | 0.014         | 0.995       | true     |

  Scenario: Previewing a rental prints cost estimates and approval hash without creating any billable instance
    When the operator previews renting "gpu-rtx5090-1" with GPU "rtx-5090", model "Muse-Glimmer-1.5-30B-NVFP4", 48 hours and budget 60
    Then the rental command succeeds
    And the create result is not applied
    And no provider instance was created
    And the approval hash is recorded

  Scenario: Provisioning above the maximum budget is refused before contacting the provider
    When the operator approves renting "gpu-rtx5090-1" on "tensordock" for 48 hours with budget 20
    Then the rental command fails with "exceeds --max-budget"
    And no provider instance was created

  Scenario: Approved provisioning creates the instance, writes a worker record and pins the host key
    When the operator approves renting "gpu-rtx5090-1" on "tensordock" for 48 hours with budget 60
    Then the rental command succeeds
    And the create result is applied
    And the provider "tensordock" has 1 active instance
    And the worker record file lists "gpu-rtx5090-1" with role "ephemeral-gpu" and only the "inference" workload
    And the host key for "gpu-rtx5090-1" is pinned

  Scenario: Repeating approved provisioning for an active rental is idempotent and creates no duplicate instance
    Given an active rental "gpu-rtx5090-1" on "tensordock" for 48 hours with budget 60
    When the operator approves renting "gpu-rtx5090-1" on "tensordock" for 48 hours with budget 60
    Then the rental command succeeds
    And the create result is idempotent
    And the provider "tensordock" has 1 active instance

  Scenario: A post-create failure immediately terminates the instance so no orphaned billable resource remains
    Given pinning a host key fails
    When the operator approves renting "gpu-orphan-1" on "tensordock" for 48 hours with budget 60
    Then the rental command fails with "simulated pin failure"
    And the provider "tensordock" has 0 active instances
    And release verification was called on "tensordock"

  Scenario: Extending an active RunPod rental within budget updates provider auto-termination
    Given an active rental "gpu-rp-1" on "runpod" for 24 hours with budget 60
    When the operator extends "gpu-rp-1" by 12 hours with apply
    Then the rental command succeeds
    And the extension updated provider auto-termination

  Scenario: Extending a rental beyond its maximum budget is refused
    Given an active rental "gpu-rp-1" on "runpod" for 24 hours with budget 60
    When the operator extends "gpu-rp-1" by 72 hours with apply
    Then the rental command fails with "exceeding budget"

  Scenario: Teardown preserves telemetry, destroys compute and storage, verifies billing release and removes the worker record
    Given an active rental "gpu-rtx5090-1" on "tensordock" for 48 hours with budget 60
    When the operator tears down "gpu-rtx5090-1" with apply
    Then the rental command succeeds
    And telemetry was preserved before teardown
    And the provider "tensordock" has 0 active instances
    And release verification succeeded for "gpu-rtx5090-1"
    And the worker record file does not list "gpu-rtx5090-1"
    And the host key for "gpu-rtx5090-1" is unpinned

  Scenario: Reconciling expired rentals automatically preserves telemetry and tears them down
    Given an active rental "gpu-exp-1" on "tensordock" for 2 hours with budget 60
    And time has advanced by 3 hours
    When the operator reconciles rentals with apply
    Then the rental command succeeds
    And reconcile terminated "gpu-exp-1" for reason "expired"
    And the provider "tensordock" has 0 active instances
