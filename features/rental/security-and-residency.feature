Feature: Least-privilege security and strict GPU residency for cloud GPU nodes
  Ephemeral cloud GPU nodes never receive shared fleet secrets, cannot become
  the fleet anchor or canary, include an expiration dead-man's-switch timer in
  their cloud-init seed, and enforce strict single-GPU residency for CUDA
  NVFP4 model placements.

  Scenario: Ephemeral GPU workers receive only their own token and inference origin secrets in Vault
    When the Vault policy is rendered for an ephemeral GPU worker "gpu-rtx5090-1" with inference origin enabled
    Then the Vault policy grants "fleet/workers/gpu-rtx5090-1"
    And the Vault policy grants "inference/origins/gpu-rtx5090-1"
    And the Vault policy grants "inference/tunnels/gpu-rtx5090-1"
    And the Vault policy does not grant "fleet/shared"

  Scenario Outline: A fleet configuration refuses to make an ephemeral GPU worker the <role>
    When a fleet configuration names an ephemeral GPU worker as "<role>"
    Then the configuration is rejected with "a non-ephemeral worker"

    Examples:
      | role   |
      | anchor |
      | canary |

  Scenario: Inference configuration accepts pinned Muse Glimmer 1.5 NVFP4 on a single CUDA GPU
    When a CUDA inference placement is parsed for Muse Glimmer 1.5 NVFP4 with engine "vllm", device "CUDA0" and memory 28000 MiB
    Then the inference configuration is accepted

  Scenario Outline: Inference configuration rejects <reason> for a CUDA NVFP4 placement
    When a CUDA inference placement is parsed for Muse Glimmer 1.5 NVFP4 with engine "vllm", device "<device>" and memory <memory> MiB
    Then the inference configuration fails with "<expected>"

    Examples:
      | reason                     | device | memory | expected             |
      | memory below model weights | CUDA0  | 8000   | strict GPU residency |
      | non-CUDA CPU device        | cpu    | 28000  | a CUDA device        |

  Scenario: Cloud-init seed for an ephemeral GPU worker embeds the expiration timer and pinned host key
    When a rental cloud-init seed is rendered for "gpu-rtx5090-1" expiring at "2026-12-27T00:00:00Z"
    Then the seed contains "homelab-rental-expiry.timer"
    And the seed contains "homelab-rental-expiry.service"
    And the seed contains "tailscale"
