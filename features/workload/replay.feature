Feature: The recorded work is replayed against replicas nobody has bought yet
  How many GPUs the work needs depends on when requests came, which prefixes
  they share and what a cache can hold. The replay takes speeds somebody
  measured; it never makes one up.

  Rule: Time and cache follow from the speeds

    Background:
      # Reads 100 tokens a second, writes 10 for all replies together.
      Given replicas that:
        | hold tokens | 2000   |
        | read        | 1: 100 |
        | write       | 1: 10  |

    Scenario: One request is read, then written
      Given this work:
        | session | at | prompt | output | recorded |
        | 1       | 0  | 100    | 10     | 1        |
      When 1 replica with "cache-aware" routing carries it
      Then the replay says:
        | requests       | 1    |
        | queue.max      | 0    |
        | firstToken.max | 1    |
        | interToken.max | 0.1  |
        | slowdown       | 2    |
        | outputPerSecond | 5   |

    Scenario: An agent asks again after its answer and its tools, and its prefix is cached
      Given this work:
        | session | at | delay | prompt | output |
        | 1       | 0  | -     | 100    | 10     |
        | 1       | 1  | 1     | 200    | 10     |
      When 1 replica with "cache-aware" routing carries it
      Then the replay says:
        | hitRate         | 0.33333 |
        | recomputedShare | 0       |
        | firstToken.max  | 1       |

    Scenario Outline: With "<routing>" routing <share> of the prompts is computed again
      Given this work:
        | session | at | delay | prompt | output |
        | 1       | 0  | -     | 100    | 10     |
        | 1       | 1  | 1     | 200    | 10     |
      When 2 replicas with "<routing>" routing carry it
      Then the replay says:
        | recomputedShare | <share> |

      Examples:
        | routing     | share   |
        | cache-aware | 0       |
        | session     | 0       |
        | round-robin | 0.33333 |

    Scenario: Sessions share the instructions they begin with
      Given this work:
        | session | at | prompt | output | base    |
        | 1       | 0  | 100    | 10     | f0 + 80 |
        | 2       | 10 | 100    | 10     | f0 + 80 |
      When 1 replica with "cache-aware" routing carries it
      Then the replay says:
        | hitRate | 0.4 |

    Scenario: The least recently used prefix is cut from its end
      # Session 2 needs 210 of 250 tokens, so 40 of session 1 stay.
      Given replicas that:
        | hold tokens | 250 |
      And this work:
        | session | at | delay | prompt | output |
        | 1       | 0  | -     | 100    | 10     |
        | 2       | 5  | -     | 200    | 10     |
        | 1       | 10 | 0     | 110    | 10     |
      When 1 replica with "cache-aware" routing carries it
      Then the replay says:
        | hitRate         | 0.097561 |
        | recomputedShare | 0.14634  |
        | peakCache       | 1        |

    Scenario: A request starts only when its prompt and reply fit
      Given replicas that:
        | hold tokens | 250 |
      And this work:
        | session | at | prompt | output |
        | 1       | 0  | 200    | 10     |
        | 2       | 0  | 200    | 10     |
      When 1 replica with "cache-aware" routing carries it
      Then the replay says:
        | queue.max   | 3 |
        | memoryWaits | 1 |

    Scenario: No more run at once than the engine takes
      Given replicas that:
        | run at once | 1 |
      And this work:
        | session | at | prompt | output |
        | 1       | 0  | 200    | 10     |
        | 2       | 0  | 200    | 10     |
      When 1 replica with "cache-aware" routing carries it
      Then the replay says:
        | queue.max   | 3 |
        | memoryWaits | 0 |

    Scenario Outline: The longest cached prefix can go first, and waits are shorter
      Given replicas that:
        | run at once | 1 |
      And this work:
        | session | at | delay | prompt | output |
        | 1       | 0  | -     | 100    | 10     |
        | 2       | 3  | -     | 900    | 10     |
        | 3       | 4  | -     | 100    | 10     |
        | 1       | 5  | 0     | 100    | 10     |
      When 1 replica <plan>
      Then the replay says:
        | queue.mean | <wait> |

      Examples:
        | plan                                             | wait   |
        | with "cache-aware" routing carries it            | 4.75   |
        | carries it, the longest cached prefix first      | 4.5025 |

    Scenario: A prompt longer than the model takes is cut, as its agent would compact
      Given replicas that:
        | take at most | 50 |
      And this work:
        | session | at | prompt | output |
        | 1       | 0  | 100    | 10     |
      When 1 replica with "cache-aware" routing carries it
      Then the replay says:
        | cut            | 1   |
        | firstToken.max | 0.4 |

    Scenario: For any work
      Then for 100 made-up workloads every request is served once and no cache is overfull

  Rule: Between measured points a speed is interpolated, beyond them it is not improved

    Scenario Outline: One of <streams> streams
      Then a speed that writes "1: 10, 4: 20" gives one of <streams> streams <speed> tokens a second

      Examples:
        | streams | speed    |
        | 1       | 10.0     |
        | 2       | 7.071068 |
        | 4       | 5.0      |
        | 8       | 2.5      |

    Scenario: The end of a long prompt costs more than its beginning
      Then a speed that reads "100: 100, 200: 50" takes 1.0 s for 100 tokens of which 0 are cached
      And a speed that reads "100: 100, 200: 50" takes 3.0 s for 200 tokens of which 100 are cached

  Rule: A speed is taken from measurements, or there is none

    Scenario: The points nearest to the usual prompt count, the slowest of equals
      When speeds for prompts of about 100000 tokens come from:
        | at once | prompt | decode | prefill |
        | 1       | 32768  | 300    | 9000    |
        | 1       | 131072 | 200    | 7000    |
        | 8       | 131072 | 900    | 100     |
        | 8       | 131072 | 800    | 100     |
      Then it writes "1: 200, 8: 800" and reads "32768: 9000, 131072: 7000"

    Scenario: One stream alone says nothing about several
      When speeds for prompts of about 100000 tokens come from:
        | at once | prompt | decode | prefill |
        | 1       | 131072 | 200    | 7000    |
      Then there is no speed

    Scenario: Without the speed of a cold prompt there is none
      When speeds for prompts of about 100000 tokens come from:
        | at once | prompt | decode | prefill |
        | 1       | 131072 | 200    | -       |
        | 8       | 131072 | 900    | -       |
      Then there is no speed

  Rule: The report says how many replicas the work needs and whose speeds that rests on

    Background:
      Given these request facts:
        | session | start    | end      | uncached | context | output |
        | a       | 10:00:00 | 10:00:10 | 1000     | 1000    | 100    |
        | b       | 10:00:00 | 10:00:10 | 1000     | 1000    | 100    |

    Scenario: Published speeds are named as such, and a model without any stays unavailable
      When the last "24h" are reported
      Then the table "capacity_replay" has:
        | Hardware                           | Model                | Speeds            | Replicas |
        | RTX 5090                           | Muse-Glimmer-1.5-30B | published         | 1        |
        | RTX PRO 6000 Blackwell Workstation | Muse-Glimmer-1.5-30B | published         | 1        |
        | RTX PRO 6000 Blackwell Max-Q       | Muse-Glimmer-1.5-30B | none: unavailable | -        |
        | RTX 5090                           | Qwen4-35B-A3B        | none: unavailable | -        |
        | RTX 5090                           | Muse-Glimmer-1.5-30B-Abliterated | none: unavailable | -        |
      And the report says "A simulation, not a measurement."
      And the report says "**RTX 5090, Muse-Glimmer-1.5-30B NVFP4** (estimated: simulated from published speeds): 1 independent replica carries the busiest day"
      And the report says "No usable speed is known for Muse-Glimmer-1.5-30B-Abliterated on RTX 5090; Qwen4-35B-A3B on RTX 5090"
      And the report says "No speed was measured here."
      And the report says "No model was evaluated on the recorded tasks"

    Scenario: Speeds of a model split over GPUs or offloaded are listed and not used
      When the last "24h" are reported
      Then the table "capacity_published" has:
        | Hardware  | Model         | Workload             | Used            |
        | RTX 5090  | Qwen4-35B-A3B | 8,192 in, 1,024 out  | no: host memory |
        | RTX 5090  | Qwen4-35B-A3B | short prompts        | no: 2 GPUs      |

    Scenario: A speed measured here comes before a published one
      Given these assumptions:
        """
        {"benchmarks": [
          {"hardware": "RTX 5090", "model": "Muse-Glimmer-1.5-30B", "precision": "NVFP4", "concurrency": 1, "promptTokens": 32768,
           "outputTokensPerSecond": 50, "decodeTokensPerSecond": 60, "promptTokensPerSecond": 5000, "source": "a sweep"},
          {"hardware": "RTX 5090", "model": "Muse-Glimmer-1.5-30B", "precision": "NVFP4", "concurrency": 8, "promptTokens": 32768,
           "outputTokensPerSecond": 200, "decodeTokensPerSecond": 240, "promptTokensPerSecond": 5000, "source": "a sweep"}
        ]}
        """
      When the last "24h" are reported
      Then the table "capacity_replay" has:
        | Hardware | Model                | Speeds        | Replicas |
        | RTX 5090 | Muse-Glimmer-1.5-30B | measured here | 1        |

    Scenario: What was paid decides whether a purchase pays
      # 200 + 2 x 100 a month; a card at 575 W, half the time, 0.1 a kWh: 20.98.
      Given these assumptions:
        """
        {"subscriptions": [{"name": "One", "monthlyUsd": 200, "count": 1}, {"name": "Two", "monthlyUsd": 100, "count": 2}],
         "electricityUsdPerKwh": 0.1, "servedShares": [1],
         "hardware": [{"name": "RTX 5090", "memoryGiB": 31.8, "usableShare": 0.94, "watts": 575, "priceUsd": 3790.24}]}
        """
      When the last "24h" are reported
      Then the table "capacity_return" has:
        | Hardware | Replicas | Hardware (USD) | Subscriptions paid (USD/month) | Months to equal the price, with 100% of subscriptions ended | Unit price that takes 24 months, 100% (USD) |
        | RTX 5090 | 1        | 3790.24        | 400                            | 10                                    | 9096.576                                       |
