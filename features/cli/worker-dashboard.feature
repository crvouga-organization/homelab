Feature: A private worker monitoring snapshot on the manager

  Background:
    Given a workspace with its dependency files and no roster
    And these workers are registered:
      | id         | ssh        | workspace           |
      | worker-one | worker-one | /home/dev/workspace |
      | worker-two | worker-two | /home/dev/workspace |

  Scenario: The dashboard displays the numeric restart count alongside current measurements
    Given the monitoring probe of "worker-one" reports:
      """
      load=1.25
      memfree=60
      cpupressure=0.5
      """
    And the watchdog of "worker-one" reports these decisions:
      | seconds ago | event     | cause        |
      | 600         | restarted | unresponsive |
      | 540         | restarted | unresponsive |
      | 480         | restarted | unresponsive |
      | 420         | restarted | unresponsive |
      | 86401       | restarted | unresponsive |
      | 60          | restarted | release      |
      | 50          | probe     |              |
    When the operator runs "homelab check --dashboard"
    Then it exits with 0
    And the HTML dashboard shows:
      | worker     | workloads                                  | status      | CPU load    | memory      | PSI         | restarts    |
      | worker-one | development, ci, inference, infrastructure | Degraded    | 1.25        | 60%         | 0.5%        | 4           |
      | worker-two | development, ci, inference, infrastructure | Unavailable | Unavailable | Unavailable | Unavailable | Unavailable |
    And the dashboard did not read gateway metrics
    And nothing it answers contains "<h2>Inference</h2>"
    And only these programs were run:
      | ssh |

  Scenario: A measured zero differs from a missing metric, and parked workers are left alone
    Given the fleet state records "worker-two" as parked at "2026-01-01T00:00:00Z"
    And the monitoring probe of "worker-one" reports:
      """
      load=0
      memfree=80
      """
    And the watchdog of "worker-one" reports these decisions:
      | seconds ago | event | cause |
      | 20          | probe |       |
    When the operator runs "homelab check --dashboard"
    Then the HTML dashboard shows:
      | worker     | workloads                                  | status  | CPU load    | memory      | PSI         | restarts    |
      | worker-one | development, ci, inference, infrastructure | Reached | 0           | 80%         | Unavailable | 0           |
      | worker-two | development, ci, inference, infrastructure | Parked  | Unavailable | Unavailable | Unavailable | Unavailable |
    And in the answer, the worker "worker-two" has:
      | t3Probes24h | null |
      | findings    | []   |
    And the dashboard did not contact "worker-two"

  Scenario: A missing watchdog log leaves the resource measurements visible
    Given the monitoring probe of "worker-one" reports:
      """
      load=0.5
      memfree=80
      cpupressure=0
      memorypressure=20
      """
    When the operator runs "homelab check --dashboard --node worker-one"
    Then the HTML dashboard shows:
      | worker     | workloads                                  | status  | CPU load | memory | PSI | restarts    |
      | worker-one | development, ci, inference, infrastructure | Reached | 0.5      | 80%    | 0%  | Unavailable |
    And in the answer, the worker "worker-one" has:
      | t3Probes24h | null                       |
      | findings    | [{"id":"memory-pressure"}] |

  Scenario: Repeated failed probes form one episode until an answer confirms recovery
    Given the monitoring probe of "worker-one" reports:
      """
      cpupressure=95
      memorypressure=0
      iopressure=34
      iofull=12
      """
    And the watchdog of "worker-one" reports these decisions:
      | seconds ago | event     | ok    | cause        | snapshot |
      | 86401       | probe     | false |              |          |
      | 600         | probe     | false |              |          |
      | 540         | probe     | false |              |          |
      | 480         | probe     | false |              |          |
      | 478         | restarted |       | unresponsive | private  |
      | 420         | probe     | false |              |          |
      | 419         | backoff   |       |              |          |
      | 360         | probe     | true  |              |          |
      | 350         | restarted |       | planned      |          |
      | 60          | probe     | false |              |          |
      | -600        | probe     | true  |              |          |
    When the operator runs "homelab check --dashboard --node worker-one"
    Then in the answer, the worker "worker-one" has:
      | t3Restarts24h     | 1                                                                                                                         |
      | t3Probes24h       | {"failed":5,"answered":1,"repeatFailures":3,"episodes":2,"recoveries":1,"lastOk":false,"lastRecoveryIntervalSeconds":240} |
      | memoryPsiAvg10Pct | 0                                                                                                                         |
      | ioPsiAvg10Pct     | 34                                                                                                                        |
      | ioFullPsiAvg10Pct | 12                                                                                                                        |
      | findings          | [{"id":"cpu-pressure"},{"id":"io-pressure"},{"id":"t3-probe-failed"}]                                                     |
      | blockedWorkMs     | null                                                                                                                      |
    And the HTML dashboard includes:
      | 5 failed probes in 2 episodes    |
      | 1 confirmed recovery             |
      | 240 s                            |
      | 34%                              |
      | Stagger new builds and installs. |
    And nothing it answers contains "private"

  Scenario: A recovered probe and missing or invalid measurements do not trigger action
    Given the monitoring probe of "worker-one" reports:
      """
      iopressure=101
      memorypressure=-1
      """
    And the watchdog of "worker-one" reports these decisions:
      | seconds ago | event | ok    |
      | 120         | probe | false |
      | 60          | probe | true  |
    When the operator runs "homelab check --dashboard --node worker-one --json"
    Then in the answer, the worker "worker-one" has:
      | t3Probes24h       | {"failed":1,"repeatFailures":0,"episodes":1,"recoveries":1,"lastOk":true} |
      | memoryPsiAvg10Pct | null                                                                      |
      | ioPsiAvg10Pct     | null                                                                      |
      | ioFullPsiAvg10Pct | null                                                                      |
      | findings          | []                                                                        |

  Scenario: A restart without a later answer leaves recovery time unknown
    Given the watchdog of "worker-one" reports these decisions:
      | seconds ago | event     | ok    | cause        |
      | 120         | probe     | false |              |
      | 60          | restarted |       | unresponsive |
    When the operator runs "homelab check --dashboard --node worker-one --json"
    Then in the answer, the worker "worker-one" has:
      | t3Probes24h   | {"recoveries":0,"lastRecoveryIntervalSeconds":null,"lastOk":false} |
      | blockedWorkMs | null                                                               |

  Scenario: Development placement skips a dedicated origin and a draining worker
    Given one worker permits only inference and the other is draining
    When the operator runs "homelab check --placement --json"
    Then the dashboard did not contact "worker-one"
    And the dashboard did not contact "worker-two"
    And in the answer, "decision" is "queue"

  Scenario Outline: A selected origin, <gateway>, reports an automatic replica before the project knows its assignment
    Given a pool of "<gateway>" origins requesting one automatic replica of "tiny" at 9 USD per hour
    And the origin on "worker-one" reports these measurements:
      """
      {"sampledAt":$TIME,"health":"healthy",
       "hardware":{"ramMiB":8192,"availableMiB":4096,"gpuUtilization":80,"gpuTemperatureC":72,"vramMiB":4096,"vramFreeMiB":512},
       "models":{"undeclared":{}, "tiny":{"engine":"vllm","loaded":true,"cached":true,"failed":false,"active":1,"slots":2,"requests":10,"errors":0,"latencyMs":100,"tokensPerSecond":0,
         "stats":{"vllm":{"sampledAt":$TIME,"windowSeconds":10,"promptTokens":800,"generatedTokens":200,"generatedTokensPerSecond":20}}}}}
      """
    When the operator runs "homelab check --dashboard --node worker-one"
    Then the HTML dashboard includes:
      | Health: healthy                     |
      | GPU temperature: 72°C               |
      | <td>20</td><td>vllm</td>            |
      | 125 USD (generated only)            |
    And the dashboard did not read gateway metrics
    And the dashboard did not contact "worker-two"
    And nothing it answers contains "undeclared"

    Examples:
      | gateway           |
      | cloudflare-worker |
      | private           |

  Rule: Native vLLM measurements describe one worker and one running model

    Background:
      Given inference is configured on these machines:
        | id         | model | backend | hourlyRate | currency | note    |
        | worker-one | tiny  | cuda    | 3.6        | EUR      | private |
        | worker-two | tiny  | cuda    | 1.5        |          |         |

    Scenario: Cost compares a full worker hour with the throughput measured during the same interval
      Given the gateway snapshot from 4 seconds ago reads:
        """
        {"sampledAt":$TIME,"queue":0,"rejected":0,"nodes":{
          "worker-one":{"health":"degraded","hourlyRate":99,"currency":"private",
            "hardware":{"ramMiB":8192,"availableMiB":4096,"gpuUtilization":90,"gpuPowerWatts":100,"gpuTemperatureC":71,"vramMiB":4096,"vramFreeMiB":512},
            "models":{"tiny":{"engine":"vllm","health":"busy","effectiveSlots":1,"recoveries":2,"candidates":["vllm","sglang","tensorrt-llm"],"benchmark":{"vllm":20,"sglang":15,"tensorrt-llm":10},
              "loaded":true,"cached":true,"failed":false,"active":1,"slots":2,"requests":10,"errors":1,"latencyMs":100,"tokensPerSecond":0,
              "stats":{"memoryMiB":1024,"vllm":{"sampledAt":$TIME,"windowSeconds":10,"promptTokens":800,"generatedTokens":200,"promptTokensPerSecond":80,"generatedTokensPerSecond":20,
                "ttftMeanMs":125,"prefixCacheHitRate":0.8,"dflashAcceptanceRate":0.6,"requestsFailedTotal":0,"requestsAbortedTotal":1,"label":"private"}}}}
          }
        }}
        """
      When the operator runs "homelab check --dashboard --node worker-one"
      Then the HTML dashboard includes:
        | Health: degraded                                                        |
        | busy, 2 recoveries</td><td>1 / 1                                        |
        | <td>20</td><td>vllm</td>                                               |
        | Prompt: 80 tokens/s                                                     |
        | Mean time to first token: 125 ms                                        |
        | Prefix cache hits: 80%                                                  |
        | DFlash acceptance: 60%                                                  |
        | Failures: 0 · Aborts: 1                                                 |
        | 10 EUR (prompt + generated) · 50 EUR (generated only)                   |
      And it answers with at least:
        """
        {"inference":{"nodes":{"worker-one":{"health":"degraded","hardware":{"gpuTemperatureC":71,"gpuPowerWatts":100},"models":{"tiny":{
          "health":"busy","effectiveSlots":1,"recoveries":2,"tokensPerSecond":20,"benchmark":{"sglang":15,"tensorrt-llm":10},
          "stats":{"vllm":{"windowSeconds":10,"generatedTokensPerSecond":20,"requestsFailedTotal":0}},
          "cost":{"currency":"EUR","hourlyRate":3.6,"windowSeconds":10,"promptTokens":800,"generatedTokens":200,"perMillionTokens":10,"perMillionGeneratedTokens":50}
        }}}}}}
        """
      And nothing it answers contains "private"

    Scenario Outline: Missing or unsafe measurements leave the engine and gateway counters visible without a price
      Given the gateway snapshot from 1 seconds ago reads:
        """
        {"sampledAt":$TIME,"queue":0,"rejected":0,"nodes":{
          "<worker>":{"hardware":{"ramMiB":8192,"availableMiB":4096,"gpuUtilization":0,"vramMiB":4096,"vramFreeMiB":512},
            "models":{"tiny":{"engine":"<engine>","loaded":true,"cached":true,"failed":false,"active":0,"slots":2,"requests":10,"errors":2,"latencyMs":100,"tokensPerSecond":0,
              "stats":{"vllm":<sample>}}}}
        }}
        """
      When the operator runs "homelab check --dashboard --node <worker>"
      Then in the answer, "inference.nodes.<worker>.models.tiny.engine" is "<engine>"
      And in the answer, "inference.nodes.<worker>.models.tiny.errors" is 2
      And nothing it answers contains "perMillion"
      And nothing it answers contains "private"

      Examples:
        | worker     | engine       | sample                                                                                        |
        | worker-one | vllm         | {"sampledAt":$TIME,"windowSeconds":10,"promptTokens":0,"generatedTokens":0}                     |
        | worker-one | vllm         | {"sampledAt":1,"windowSeconds":10,"promptTokens":200,"generatedTokens":150}                    |
        | worker-one | vllm         | {"sampledAt":$TIME,"windowSeconds":10,"generatedTokens":150,"prefixCacheHitRate":"private"}    |
        | worker-one | sglang       | {"sampledAt":$TIME,"windowSeconds":10,"generatedTokens":150}                                  |
        | worker-one | tensorrt-llm | null                                                                                          |
        | worker-two | vllm         | {"sampledAt":$TIME,"windowSeconds":10,"promptTokens":500,"generatedTokens":150}                 |

  Rule: The dashboard shows only current measurements for configured inference machines

    Background:
      Given inference is configured on these machines:
        | id          | model |
        | manager-mac | tiny  |
        | worker-one  | tiny  |
        | worker-two  | tiny  |

    Scenario: The manager serves a model while one worker is offline and another has a broken measurement
      Given the gateway snapshot from 10 seconds ago reads:
        """
        {"sampledAt":$TIME,"queue":2,"rejected":3,"nodes":{
          "manager-mac":{
            "hardware":{"ramMiB":8192,"availableMiB":4096,"gpuUtilization":null,"vramMiB":0,"vramFreeMiB":0,"devices":["private"]},
            "models":{"tiny":{"engine":"llama.cpp","benchmark":{"llama.cpp":8.5},"loaded":true,"cached":true,"failed":false,"active":1,"slots":2,"requests":10,"errors":1,"latencyMs":12.5,"tokensPerSecond":8,"stats":{"memoryMiB":730,"peakMiB":800,"raw":"private"},"prompt":"private"},"private":{}}
          },
          "worker-one":{},
          "worker-two":{
            "hardware":{"ramMiB":16384,"availableMiB":2048,"gpuUtilization":50,"vramMiB":4096,"vramFreeMiB":1024},
            "models":{"tiny":{"loaded":"<private>"}}
          },
          "private":{}
        }}
        """
      When the operator runs "homelab check --dashboard"
      Then the HTML dashboard includes:
        | Gateway queue: 2 · Rejected: 3                                                              |
        | <h3>manager-mac</h3>                                                                        |
        | Available RAM: 4096 / 8192 MiB · GPU utilization: Unavailable                                |
        | tiny</th><td>Loaded, Cached</td><td>1 / 2</td><td>730</td><td>10</td><td>1</td><td>12.5</td><td>8</td><td>llama.cpp</td> |
        | <h3>worker-one</h3><p>Unavailable</p>                                                       |
        | GPU utilization: 50% · Free VRAM: 1024 / 4096 MiB                                           |
      And it answers with at least:
        """
        {"inference":{"status":"Available","queue":2,"rejected":3,"nodes":{
          "manager-mac":{"hardware":{"gpuUtilization":null},"models":{"tiny":{"engine":"llama.cpp","benchmark":{"llama.cpp":8.5},"active":1,"errors":1,"tokensPerSecond":8,"stats":{"memoryMiB":730,"peakMiB":800}}}},
          "worker-one":{"status":"Unavailable"},
          "worker-two":{"hardware":{"gpuUtilization":50},"models":{"tiny":null}}
        }}}
        """
      And nothing it answers contains "private"

    Scenario Outline: Unusable gateway samples leave worker monitoring intact
      Given the gateway snapshot from <age> seconds ago reads:
        """
        <snapshot>
        """
      When the operator runs "homelab check --dashboard --json"
      Then it exits with 0
      And in the answer, "inference.status" is "<status>"
      And in the answer, "workers.0.id" is "worker-one"
      And nothing it answers contains "private"
      And nothing it answers contains "rejected"

      Examples:
        | age | snapshot                                                       | status      |
        | 46  | {"sampledAt":$TIME,"queue":1,"rejected":0,"nodes":{}}          | Stale       |
        | 0   | {"sampledAt":$TIME,"queue":"private","rejected":0,"nodes":{}}  | Unavailable |
        | 0   | {private                                                       | Unavailable |

    Scenario: The gateway has not written a snapshot yet
      Given the monitoring probe of "worker-one" reports:
        """
        load=0.5
        """
      When the operator runs "homelab check --dashboard"
      Then the HTML dashboard includes:
        | Gateway metrics: Unavailable |
      And in the answer, "workers.0.cpuLoad" is 0.5

    Scenario: Worker selection also scopes inference measurements
      Given the gateway snapshot from 2 seconds ago reads:
        """
        {"sampledAt":$TIME,"queue":0,"rejected":0,"nodes":{}}
        """
      When the operator runs "homelab check --dashboard --node worker-two --json"
      Then in the answer, "inference.nodes" is {"worker-two":{"status":"Unavailable"}}
