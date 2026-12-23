Feature: Capacity follows from the measured demand and stated assumptions
  A model runs on one GPU with its weights and all of its KV cache in that
  GPU's memory. Nothing is offloaded or split; more demand means more
  independent replicas. What was not measured is an assumption the reader can
  see and replace.

  Rule: One GPU holds the weights and the whole cache, or it does not fit

    Background:
      Given these assumptions:
        """
        {
          "kvBytesPerValue": 2, "overheadGiB": 2,
          "hardware": [
            {"name": "Large", "memoryGiB": 32, "usableShare": 1, "watts": 100, "priceUsd": null},
            {"name": "Small", "memoryGiB": 24, "usableShare": 1, "watts": 100, "priceUsd": null},
            {"name": "Tiny", "memoryGiB": 16, "usableShare": 1, "watts": 100, "priceUsd": null}
          ],
          "models": [
            {"name": "Full", "attention": [{"layers": 10, "window": null}], "kvHeads": 4, "headDim": 128, "maxContext": 262144,
             "variants": [{"precision": "8-bit", "weightsBytes": 21474836480, "basis": "published"}]},
            {"name": "Sliding", "attention": [{"layers": 5, "window": null}, {"layers": 5, "window": 1024}], "kvHeads": 4, "headDim": 128, "maxContext": 262144,
             "variants": [{"precision": "8-bit", "weightsBytes": 21474836480, "basis": "published"}]}
          ]
        }
        """

    Scenario: The cache takes what the weights leave
      # 2 x 4 heads x 128 x 2 bytes x 10 layers: 20,480 bytes for each token.
      Then one GPU holds:
        | hardware | model   | cache (GiB) | longest context |
        | Large    | Full    | 10          | 262144          |
        | Small    | Full    | 2           | 104857          |
        | Small    | Sliding | 2           | 208691          |
        | Tiny     | Full    | -6          | 0               |

    Scenario: Demand becomes replicas, and grows in proportion
      # Three requests of 200,000 tokens at once, 25% headroom: 750,000 tokens
      # against the 524,288 one large card holds.
      Given these request facts:
        | session | start | end   | context | output |
        | a       | 10:00 | 11:00 | 200000  | 0      |
        | b       | 10:00 | 11:00 | 200000  | 0      |
        | c       | 10:00 | 11:00 | 200000  | 0      |
      When the last "24h" are reported
      Then the table "capacity_memory" has:
        | Hardware | Model | Fits | Longest context | Requests that fit it | Requests at once | Replicas 1×, requests in flight | Replicas 2×, requests in flight | Replicas 10×, requests in flight |
        | Large    | Full  | yes  | 262144          | 1                    | 2                | 2                               | 3                               | 15                               |
        | Small    | Full  | yes  | 104857          | 0                    | 1                | 4                               | 8                               | 38                               |
        | Tiny     | Full  | no   | -               | -                    | -                | -                               | -                               | -                                |

    Scenario: Without a benchmark no throughput is claimed
      Given these request facts:
        | session | start | end   | context | output |
        | a       | 10:00 | 11:00 | 1000    | 10     |
      When the last "24h" are reported
      Then the table "capacity_throughput" is empty
      And the report says "Nothing here is guessed from a data sheet."

  Rule: A measured benchmark can be imported

    Scenario: Replicas follow from its speed
      Given these assumptions:
        """
        {
          "headroom": 0,
          "benchmarks": [{"hardware": "A card", "model": "Full", "precision": "8-bit", "concurrency": 4,
                          "outputTokensPerSecond": 50, "promptTokensPerSecond": 1000, "source": "measured"}]
        }
        """
      And these request facts:
        | session | start    | end      | uncached | output | context |
        | a       | 10:00:00 | 10:01:00 | 6000     | 6000   | 6000    |
      When the last "24h" are reported
      Then the table "capacity_throughput" has:
        | Hardware | Replicas 1× | Replicas 2× | Replicas 10× |
        | A card   | 2           | 4           | 20           |

  Rule: Queueing is the recorded arrivals against fixed slots

    Scenario: Three requests at once with a target of no wait
      Given these assumptions:
        """
        {"waitTargetSeconds": 0, "waitQuantile": 1, "growth": [1]}
        """
      And these request facts:
        | session | start    | end      |
        | a       | 10:00:00 | 10:00:10 |
        | b       | 10:00:00 | 10:00:10 |
        | c       | 10:00:05 | 10:00:15 |
      When the last "24h" are reported
      Then the table "queue_slots" has:
        | Growth | Requests | Slots for 100% to wait at most 0 s |
        | 1      | 3        | 3                                  |
      And the table "queue_waits" has:
        | Slots | Share that waits | Median wait (s) | Max wait (s) |
        | 1     | 0.6667           | 10              | 15           |
        | 2     | 0.3333           | 0               | 5            |
        | 4     | 0                | 0               | 0            |

    Scenario: For any arrivals
      Then for 200 made-up queues no request waits while a slot is free, and one slot fewer misses the target

  Rule: Assumptions are stated, checked and never invented

    Scenario: No price and no speed comes with homelab
      Then no price is assumed for any hardware

    Scenario: A file adds to the known hardware, or completes it
      Given an assumptions file with:
        """
        {"hardware": [{"name": "RTX 5090", "priceUsd": 2500}, {"name": "Other", "memoryGiB": 48, "usableShare": 0.9, "watts": 300, "priceUsd": 4000}]}
        """
      When the assumptions are read
      Then the hardware "RTX 5090" costs 2500 and has 31.8 GiB
      And the hardware "Other" costs 4000 and has 48.0 GiB

    Scenario Outline: An assumptions file with <problem> is refused
      Given an assumptions file with:
        """
        <text>
        """
      When the assumptions are read
      Then they are refused with "<code>"

      Examples:
        | problem          | text                       | code                           |
        | broken JSON      | {"headroom":               | WORKLOAD_ASSUMPTIONS_UNREADABLE |
        | an unknown field | {"headrom": 0.2}           | WORKLOAD_ASSUMPTIONS_INVALID   |
        | a bad value      | {"headroom": -1}           | WORKLOAD_ASSUMPTIONS_INVALID   |
