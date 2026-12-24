Feature: Cloud GPU provider HTTP adapters
  Each provider adapter translates homelab's uniform rental interface to the
  provider's REST API, filters out preemptible or unverified listings, sets
  provider-side termination where supported, and verifies release on teardown.

  Scenario: RunPod adapter creates a Secure Cloud pod with stopAt, extends it via PATCH and verifies release on DELETE
    When the RunPod adapter creates, extends and terminates an RTX 5090 pod expiring at "2026-12-26T12:00:00.000Z"
    Then the RunPod adapter sent "stopAt" on create and extend
    And the RunPod adapter verified the pod and volumes were released

  Scenario: Vast.ai adapter filters out interruptible bid offers and destroys instances via DELETE rather than stop
    When the Vast.ai adapter searches mixed on-demand and bid RTX 5090 offers and tears down a rented contract
    Then the Vast.ai adapter returned only 1 dedicated non-preemptible offer
    And the Vast.ai adapter called DELETE on the contract and verified release

  Scenario: TensorDock adapter searches KVM Ubuntu VM offers, passes cloud_init and verifies release on DELETE
    When the TensorDock adapter searches RTX 5090 locations, provisions a KVM VM and tears it down
    Then the TensorDock adapter returned 1 KVM VM offer
    And the TensorDock adapter sent "cloud_init" on create and verified release
