Feature: New T3 work can choose a worker with spare capacity
  Scenario: Two simultaneous starts can prefer different available environments
    When two clients request placement with worker samples aged 2 seconds
    Then their placement decisions are "prefer:worker-a,prefer:worker-b"

  Scenario: No start is placed from a stale sample
    When two clients request placement with worker samples aged 45 seconds
    Then their placement decisions are "queue,queue"

  Scenario Outline: The preferred worker's sample must still be fresh when placement is decided
    Given the example fleet configuration
    And the fleet configuration sets "manager.placement" to {"worker":"worker-one","architecture":"aarch64"}
    And the preferred worker answers at second 1000 and the alternative <delay> seconds later
    When placement for "all" sees the preferred worker report "epoch=975" and a healthy alternative
    Then their placement decisions are "<decision>"

    Examples:
      | delay | decision          |
      | 5     | prefer:worker-one |
      | 6     | prefer:worker-b   |

  Scenario Outline: Only compatible independent checks prefer the configured worker
    Given the example fleet configuration
    And the fleet configuration sets "manager.placement" to {"worker":"worker-one","architecture":"aarch64"}
    When placement for "<scope>" sees the preferred worker report "<sample>" and a healthy alternative
    Then their placement decisions are "<decision>"

    Examples:
      | scope      | sample                | decision          |
      | all        | platform=Linux/aarch64| prefer:worker-one |
      | all        | platform=Linux/x86_64 | prefer:worker-b   |
      | all        | platform=Darwin/arm64 | prefer:worker-b   |
      | all        | cooling=1             | prefer:worker-b   |
      | all        | jobslots=0            | prefer:worker-b   |
      | worker-one | jobslots=0            | queue             |
      | worker-one | cooling=1             | queue             |
      | worker-one | jobslots=1            | prefer:worker-one |
      | all        | temperature=74.9      | prefer:worker-one |
      | all        | temperature=75        | prefer:worker-b   |
      | all        | cpupressure=35        | prefer:worker-b   |
      | all        | iopressure=35         | prefer:worker-b   |
      | all        | availablemb=8191      | prefer:worker-b   |
      | all        | diskmb=20479          | prefer:worker-b   |
      | all        | epoch=955             | prefer:worker-b   |
      | all        | offline               | prefer:worker-b   |
      | worker-b   | platform=Linux/aarch64| prefer:worker-b   |
      | worker-one | offline               | queue             |
      | worker-one | platform=Linux/x86_64 | queue             |

  Scenario: The fleet can raise its available memory floor
    Given the example fleet configuration
    And the fleet configuration sets "manager.placement" to {"worker":"worker-one","architecture":"aarch64","memoryGiB":12}
    When placement for "worker-one" sees the preferred worker report "availablemb=11000" and a healthy alternative
    Then their placement decisions are "queue"

  Scenario Outline: A pinned worker without a placement preference still needs headroom
    Given the example fleet configuration
    When placement for "worker-one" sees the preferred worker report "<sample>" and a healthy alternative
    Then their placement decisions are "queue"

    Examples:
      | sample             |
      | temperature=75     |
      | memorypressure=20  |
      | iopressure=21      |
      | iopressure=unknown |
      | availablemb=8191   |
      | diskmb=20479       |
      | cpupressure=20     |
