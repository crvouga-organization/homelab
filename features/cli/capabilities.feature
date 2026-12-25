Feature: The manager assigns models using capability, permission and availability

  Background:
    Given a fleet requesting 1 NVFP4 replica with a 28000 MiB memory budget on each worker

  Scenario Outline: Converge selects a verified device, preferring owned capacity
    Given these worker observations:
      | worker     | ownership | device  | memory | evidence   |
      | worker-one | rented    | CUDA0   | 32000  | ready      |
      | worker-two | owned     | <card>  | <size> | <evidence> |
    When the manager chooses model replicas
    Then the approved replica is on "<worker>" device "<device>"
    And the installed definition preserves the approved model and its device

    Examples:
      | card   | size  | evidence   | worker     | device |
      | CUDA1  | 32000 | ready      | worker-two | CUDA1  |
      | PCI    | 32000 | ready      | worker-one | CUDA0  |
      | CUDA0  | 16000 | ready      | worker-one | CUDA0  |
      | CUDA0  | 32000 | no NVFP4   | worker-one | CUDA0  |
      | CUDA0  | 32000 | no runtime | worker-one | CUDA0  |
      | CUDA0  | 32000 | hot        | worker-one | CUDA0  |
      | CUDA0  | 32000 | draining   | worker-one | CUDA0  |
      | CUDA0  | 32000 | stale      | worker-one | CUDA0  |
      | CUDA0  | 32000 | failed     | worker-one | CUDA0  |

  Scenario: The manager reports a dock and withholds unverified GPU capacity
    Given these worker observations:
      | worker     | ownership | device | memory | evidence |
      | worker-one | owned     | PCI    | 2048   | ready    |
      | worker-two | rented    | CUDA0  | 32000  | parked   |
    When the operator inspects the workload inventory
    Then the inventory includes "detected, no verified backend" and excludes "private output"
    And the inventory never contacts "worker-two"

  Scenario: An incomplete plan cannot be approved
    Given these worker observations:
      | worker     | ownership | device | memory | evidence |
      | worker-one | owned     | PCI    | 2048   | ready    |
      | worker-two | rented    | CUDA0  | 32000  | parked   |
    When the manager chooses model replicas
    Then no partial set of replicas can be approved

  Scenario: Inference cannot silently override a worker's permissions
    Given worker "worker-one" permits only "development" in the placement fleet
    When the manager checks the placement fleet
    Then the placement fleet is refused at "$.workers[0].workloads"

  Scenario: An anchor must be permitted to run infrastructure
    Given worker "worker-one" permits only "inference" in the placement fleet
    And worker "worker-one" is the anchor in the placement fleet
    When the manager checks the placement fleet
    Then the placement fleet is refused at "$.anchor"

  Scenario: One model has one placement authority
    Given the automatic model is also pinned on "worker-one"
    When the manager checks the placement fleet
    Then the placement fleet is refused at "$.services.inference"

  Scenario: Draining leaves the running replica in place to finish work
    Given the manager approved "CUDA1" on "worker-two"
    And worker "worker-two" starts draining
    When the manager checks whether to preserve placements for a full converge
    Then the approved replica is on "worker-two" device "CUDA1"

  Scenario: A scoped repair reuses the approved assignments
    Given the manager approved "CUDA0" on "worker-one"
    When the manager checks whether to preserve placements for a scoped converge
    Then the approved replica is on "worker-one" device "CUDA0"

  Scenario: A first placement cannot be decided by a scoped worker repair
    When the manager checks whether to preserve placements for a scoped converge
    Then a new fleet placement is required

  Scenario Outline: The manager compares rental prices in a common currency
    Given these worker observations:
      | worker     | ownership | device | memory | evidence |
      | worker-one | rented    | CUDA0  | 32000  | ready    |
      | worker-two | rented    | CUDA0  | 32000  | ready    |
    And worker "worker-one" costs 4 USD per hour
    And worker "worker-two" costs 2 <currency> per hour
    When the manager chooses model replicas
    Then the approved replica is on "<worker>" device "CUDA0"

    Examples:
      | currency | worker     |
      | USD      | worker-two |
      | EUR      | worker-one |

  Scenario: An unenrolled worker can inspect its hardware offline
    Given an unenrolled worker with 16 CPUs and 32000 MiB of RAM
    When the operator inspects only local hardware
    Then the inventory includes "16 CPUs" and excludes "private output"
    And the local probe claims no fleet permissions and makes no SSH calls
