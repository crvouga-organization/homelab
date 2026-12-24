Feature: Cloud GPU provider comparison and hardware fit
  An operator compares dedicated, non-preemptible offers across cloud GPU
  providers before incurring any rental charges, for both RTX 5090 32 GB
  and RTX PRO 6000 Blackwell Workstation 96 GB hardware.

  Scenario: Comparing dedicated RTX 5090 offers ranks full Ubuntu VMs ahead of containers and calculates 48h and 72h costs
    Given these live provider offers for "rtx-5090":
      | provider   | offerId       | region  | virtualization | hourlyRate | storageHourly | reliability | autoStop |
      | vast       | vast-101      | US-East | container      | 0.55       | 0.02          | 0.99        | false    |
      | tensordock | td-us-1:5090  | US-East | vm             | 0.72       | 0.014         | 0.99        | false    |
      | runpod     | rp-5090@US    | US-East | container      | 1.39       | 0.014         | 0.995       | true     |
    When the operator compares offers for "rtx-5090" over 48 hours
    Then the recommended offer is "td-us-1:5090" on "tensordock"
    And the recommended 48-hour estimate is 35.23 USD
    And the recommended 72-hour estimate is 52.85 USD
    And 3 offers are listed

  Scenario: RTX PRO 6000 Blackwell Workstation offers work through the same comparison interface
    Given these live provider offers for "rtx-pro-6000-workstation":
      | provider   | offerId         | region  | virtualization | hourlyRate | storageHourly | reliability | autoStop |
      | runpod     | rp-6000@US      | US-West | container      | 2.69       | 0.014         | 0.995       | true     |
      | tensordock | td-us-2:pro6000 | US-West | vm             | 1.95       | 0.014         | 0.99        | false    |
    When the operator compares offers for "rtx-pro-6000-workstation" over 48 hours
    Then the recommended offer is "td-us-2:pro6000" on "tensordock"
    And the recommended 48-hour estimate is 94.27 USD

  Scenario: A model that cannot stay strictly GPU-resident on an RTX 5090 is refused before provisioning
    Given these live provider offers for "rtx-5090":
      | provider   | offerId      | region  | virtualization | hourlyRate | storageHourly | reliability | autoStop |
      | tensordock | td-us-1:5090 | US-East | vm             | 0.72       | 0.014         | 0.99        | false    |
    When the operator previews renting "gpu-bad-fit" with GPU "rtx-5090", model "Qwen4-35B-A3B-FP8", 48 hours and budget 100
    Then the rental command fails with "strictly GPU-resident"
    And no provider instance was created
