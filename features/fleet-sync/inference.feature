Feature: The manager configures inference for active nodes
  Scenario: Parking a worker changes the inference policy while a receipt is fresh
    Given the manager has enrolled "worker-one" and "worker-two" from the example fleet, bound to the devices "old-one" and "old-two"
    And the fleet state records that revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" was applied
    And fleet.json declares inference:
      """
      {
        "catalog": {},
        "nodes": {
          "manager-mac": {"backend":"metal","reserveMiB":1024,"budgetMiB":8192,"models":[]},
          "worker-one": {"backend":"cpu","reserveMiB":512,"budgetMiB":4096,"models":[]},
          "worker-two": {"backend":"cuda","reserveMiB":512,"budgetMiB":4096,"models":[]}
        }
      }
      """
    And an applying sync converged the manager's policy
    And the operator has parked "worker-two"
    When an applying sync converges the manager's policy 2 hours later
    Then manager.yml was run, in this order:
      | check mode |
      | applied    |
      | check mode |
      | applied    |
    And manager.yml was given this inference policy using fleet SSH for each alias:
      """
      {
        "catalog": {},
        "nodes": {
          "manager-mac": {"backend":"metal","reserveMiB":1024,"budgetMiB":8192,"models":[],"ssh":null},
          "worker-one": {"backend":"cpu","reserveMiB":512,"budgetMiB":4096,"models":[],"ssh":"worker-one"}
        }
      }
      """

  Scenario: The manager applies a replica on the selected worker and device
    Given fleet.json declares inference:
      """
      {
        "catalog":{"tiny":{"huggingface":{"repo":"example/tiny","revision":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","quantization":"FP8","weightsBytes":1024}}},
        "nodes":{"worker-one":{"backend":"cuda","reserveMiB":512,"budgetMiB":2048,"models":[]}},
        "placements":[{"model":"tiny","backend":"cuda","engine":"vllm","computeDtype":"float16","replicas":1,"assigned":{"worker-one":"CUDA0"},
            "context":1024,"slots":1,"threads":2,"memoryMiB":1024,"tools":true,"idleSeconds":120}]
      }
      """
    When an applying sync converges the manager's policy
    Then manager.yml was given this inference policy using fleet SSH for each alias:
      """
      {
        "catalog":{"tiny":{"huggingface":{"repo":"example/tiny","revision":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","quantization":"FP8","weightsBytes":1024}}},
        "nodes":{"worker-one":{"backend":"cuda","reserveMiB":512,"budgetMiB":2048,"ssh":"worker-one",
          "models":[{"model":"tiny","device":"CUDA0","engine":"vllm","computeDtype":"float16","state":"serve",
            "context":1024,"slots":1,"threads":2,"memoryMiB":1024,"tools":true,"idleSeconds":120}]}}
      }
      """

  Scenario: Adding inference changes the manager's policy while a receipt is fresh
    Given an applying sync converged the manager's policy
    And fleet.json declares inference:
      """
      {"catalog":{},"nodes":{"worker-one":{"backend":"cpu","reserveMiB":0,"budgetMiB":2048,"models":[]}}}
      """
    When an applying sync converges the manager's policy 2 hours later
    Then manager.yml was run, in this order:
      | check mode |
      | applied    |
      | check mode |
      | applied    |

  Scenario: A change in the inference tasks invalidates the manager's receipt
    Given the inference playbook source reads "# first"
    And an applying sync converged the manager's policy
    And the inference playbook source reads "# second"
    When an applying sync converges the manager's policy 2 hours later
    Then manager.yml was run, in this order:
      | check mode |
      | applied    |
      | check mode |
      | applied    |

  Scenario: Missing provider keys cannot silently become newly generated credentials
    Given fleet.json declares inference:
      """
      {"credentials":"provider","catalog":{},"nodes":{}}
      """
    When an applying sync converges the manager's policy
    Then the inference policy is refused with "INFERENCE_CREDENTIALS_INVALID" before Ansible runs

  Scenario: An offline worker gets another installation attempt on the next scheduled sync
    Given fleet.json declares inference:
      """
      {"catalog":{},"nodes":{"worker-one":{"backend":"cpu","reserveMiB":0,"budgetMiB":2048,"models":[]}}}
      """
    And an applying sync converged the manager's policy
    And an offline worker missed the inference update
    When an applying sync converges the manager's policy 2 hours later
    Then manager.yml was run, in this order:
      | check mode |
      | applied    |
      | check mode |
      | applied    |

  Scenario: Publishing requires manager credentials before contacting the tunnel
    Given fleet.json declares inference:
      """
      {"catalog":{},"nodes":{},"cloudflare":{"hostname":"llm.example.org","originPort":1234,"tunnelId":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"}}
      """
    When an applying sync converges the manager's policy
    Then the inference policy is refused with "INFERENCE_CREDENTIALS_INVALID" before Ansible runs

  Scenario Outline: Origins on the workers, <gateway>, retire the manager's inference service
    Given fleet.json declares inference:
      """
      {"catalog":{},"nodes":{"worker-one":{"backend":"cpu","reserveMiB":0,"budgetMiB":2048,"models":[]}}}
      """
    And an applying sync converged the manager's policy
    And fleet.json declares inference:
      """
      {"gateway":"<gateway>","catalog":{},"nodes":{"worker-one":{"backend":"cpu","reserveMiB":0,"budgetMiB":2048,"models":[]}}}
      """
    When an applying sync converges the manager's policy 2 hours later
    Then manager.yml was run, in this order:
      | check mode |
      | applied    |
      | check mode |
      | applied    |
    And the manager was given no inference deployment

    Examples:
      | gateway           |
      | cloudflare-worker |
      | private           |

  Scenario Outline: A retired inference service leaves the manager nothing to do, <gateway>
    Given fleet.json declares inference:
      """
      {"gateway":"<gateway>","catalog":{},"nodes":{"worker-one":{"backend":"cpu","reserveMiB":0,"budgetMiB":2048,"models":[]}}}
      """
    And an applying sync converged the manager's policy
    When an applying sync converges the manager's policy 2 hours later
    Then manager.yml was run, in this order:
      | check mode |
      | applied    |

    Examples:
      | gateway           |
      | cloudflare-worker |
      | private           |

  Scenario Outline: The manager never has an origin of its own, <gateway>
    Given fleet.json declares inference:
      """
      {"gateway":"<gateway>","catalog":{},"nodes":{"manager-mac":{"backend":"metal","reserveMiB":0,"budgetMiB":2048,"models":[]}}}
      """
    When the fleet inference configuration is validated
    Then the inference configuration is refused with "origins on workers only"

    Examples:
      | gateway           |
      | cloudflare-worker |
      | private           |

  Scenario Outline: Edge routing uses rented capacity for overflow from healthy owned workers
    Given the Cloudflare gateway has these replicas:
      | worker     | model | health   | model health | rented | loaded | active   | slots | age   |
      | worker-one | small | <health> | <model>      | false  | false  | <active> | 1     | <age> |
      | worker-two | small | healthy  | healthy      | true   | true   | 0        | 1     | 0     |
    When the Cloudflare gateway receives a streaming chat request for "small"
    Then the Cloudflare response is 200 and reports worker "<worker>"
    And the gateway sent generation requests in this order to "<worker>"

    Examples:
      | health      | model      | active | age     | worker     |
      | healthy     | healthy    | 0      | 0       | worker-one |
      | healthy     | healthy    | 1      | 0       | worker-two |
      | healthy     | healthy    | 0      | 45      | worker-two |
      | missing     | healthy    | 0      | 0       | worker-two |
      | healthy     | missing    | 0      | 0       | worker-two |
      | healthy     | healthy    | 0      | missing | worker-two |
      | busy        | healthy    | 0      | 0       | worker-two |
      | degraded    | degraded   | 0      | 0       | worker-two |
      | draining    | healthy    | 0      | 0       | worker-two |
      | unavailable | healthy    | 0      | 0       | worker-two |
      | recovering  | healthy    | 0      | 0       | worker-two |
      | healthy     | recovering | 0      | 0       | worker-two |
      | healthy     | degraded   | 0      | 0       | worker-two |

  Scenario Outline: Edge routing compares hourly rates only within a currency
    Given the Cloudflare gateway has these replicas:
      | worker     | model | health  | rented | rate | currency   | loaded | active | slots |
      | worker-one | small | healthy | true   | 1.50 | USD        | true   | 0      | 1     |
      | worker-two | small | healthy | true   | 0.75 | <currency> | false  | 0      | 1     |
    When the Cloudflare gateway receives a streaming chat request for "small"
    Then the Cloudflare response is 200 and reports worker "<worker>"

    Examples:
      | currency | worker     |
      | USD      | worker-two |
      | EUR      | worker-one |

  Scenario: A targeted request waits for a draining worker without falling back to another worker
    Given the Cloudflare gateway has these replicas:
      | worker     | model | health   | loaded | active | slots |
      | worker-one | small | draining | true   | 0      | 1     |
      | worker-two | small | healthy  | true   | 0      | 1     |
    When the Cloudflare gateway receives a streaming chat request for "small" on "worker-one"
    Then the Cloudflare response is 503 and reports worker ""
    And the gateway sent generation requests in this order to ""

  Scenario: Edge discovery excludes a failed model even when the worker can serve other models
    Given the Cloudflare gateway has these replicas:
      | worker     | model | health   | model health | loaded | active | slots |
      | worker-one | small | healthy  | unavailable  | false  | 0      | 1     |
      | worker-one | large | healthy  | healthy      | true   | 0      | 1     |
      | worker-two | small | degraded | degraded     | true   | 0      | 1     |
    When the Cloudflare gateway receives a model discovery request
    Then the Cloudflare model "small" lists ready workers "worker-two"

  Scenario Outline: Edge routing prefers a warm worker and moves on when it cannot answer
    Given the Cloudflare gateway has these ready replicas:
      | worker     | model | loaded | active | slots |
      | worker-one | small | true   | 1      | 2     |
      | worker-two | small | false  | 0      | 2     |
    And "worker-one" responds to generation with <first-status> and admission "<admission>"
    When the Cloudflare gateway receives a streaming chat request for "small"
    Then the Cloudflare response is <status> and reports worker "<worker>"
    And the gateway sent generation requests in this order to "<attempts>"

    Examples: the worker answers, is full, or stops before its first word
      | first-status | admission | status | worker     | attempts              |
      | 200          |           | 200    | worker-one | worker-one            |
      | 503          | rejected  | 200    | worker-two | worker-one,worker-two |
      | 503          |           | 200    | worker-two | worker-one,worker-two |
      | 502          |           | 200    | worker-two | worker-one,worker-two |
      | 530          |           | 200    | worker-two | worker-one,worker-two |

    Examples: another worker would refuse it as well, or take as long
      | first-status | admission | status | worker | attempts   |
      | 400          |           | 400    |        | worker-one |
      | 413          |           | 413    |        | worker-one |
      | 504          |           | 502    |        | worker-one |
      | 524          |           | 502    |        | worker-one |

  Scenario: A connection that breaks before the answer moves the request to another worker
    Given the Cloudflare gateway has these ready replicas:
      | worker     | model | loaded | active | slots |
      | worker-one | small | true   | 0      | 1     |
      | worker-two | small | false  | 0      | 1     |
    And the connection to "worker-one" breaks during generation
    When the Cloudflare gateway receives a streaming chat request for "small"
    Then the Cloudflare response is 200 and reports worker "worker-two"
    And the gateway sent generation requests in this order to "worker-one,worker-two"
    And the gateway marked only the request to "worker-two" as the final attempt

  Scenario Outline: A request that fails on two workers is not tried on a third
    Given the Cloudflare gateway has these ready replicas:
      | worker       | model | loaded | active | slots |
      | worker-one   | small | true   | 0      | 4     |
      | worker-two   | small | true   | 1      | 4     |
      | worker-three | small | true   | 2      | 4     |
    And "worker-one" responds to generation with 503 and admission ""
    And "worker-two" responds to generation with 503 and admission "<admission>"
    When the Cloudflare gateway receives a streaming chat request for "small"
    Then the Cloudflare response is <status> and reports worker "<worker>"
    And the gateway sent generation requests in this order to "<attempts>"

    Examples: a worker that is full never began, so it does not count
      | admission | status | worker       | attempts                           |
      |           | 503    |              | worker-one,worker-two              |
      | rejected  | 200    | worker-three | worker-one,worker-two,worker-three |

  Scenario: A failure is reported when every other worker is full
    Given the Cloudflare gateway has these ready replicas:
      | worker     | model | loaded | active | slots |
      | worker-one | small | true   | 0      | 1     |
      | worker-two | small | false  | 0      | 1     |
    And "worker-one" responds to generation with 503 and admission ""
    And "worker-two" responds to generation with 503 and admission "rejected"
    When the Cloudflare gateway receives a streaming chat request for "small"
    Then the Cloudflare response is 503 and reports worker ""

  Scenario: A request that names a worker retries only there
    Given the Cloudflare gateway has these ready replicas:
      | worker     | model | loaded | active | slots |
      | worker-one | small | true   | 0      | 1     |
      | worker-two | small | true   | 0      | 1     |
    And "worker-one" responds to generation with 503 and admission ""
    When the Cloudflare gateway receives a streaming chat request for "small" on "worker-one"
    Then the Cloudflare response is 503 and reports worker ""
    And the gateway sent generation requests in this order to "worker-one,worker-one"

  Scenario Outline: A single worker can recover without losing the turn
    Given the Cloudflare gateway has these ready replicas:
      | worker     | model | loaded | active | slots |
      | worker-one | small | true   | 0      | 1     |
    And "worker-one" responds to generation with <status> and admission "<admission>"
    And the worker recovers after <waits> waits
    When the Cloudflare gateway receives a streaming chat request for "small"
    Then the Cloudflare response is 200 and reports worker "worker-one"
    And the gateway made <waits> backoff waits

    Examples:
      | status | admission | waits |
      | 503    |           | 1     |
      | 429    | rejected  | 4     |

  Scenario: A worker can return from a restart before generation begins
    Given the Cloudflare gateway has these ready replicas:
      | worker     | model | loaded | active | slots |
      | worker-one | small | true   | 0      | 1     |
    And readiness is unavailable for 5 checks
    When the Cloudflare gateway receives a streaming chat request for "small"
    Then the gateway released 5 unavailable readiness responses
    And the Cloudflare response is 200 and reports worker "worker-one"
    And the gateway sent generation requests in this order to "worker-one"

  Scenario: A stream can outlast the gateway's short retry window during a cold start
    Given the Cloudflare gateway has these replicas:
      | worker     | model | health   | loaded | active | slots | reclaim |
      | worker-one | small | busy     | false  | 1      | 4     | true    |
      | worker-two | small | draining | true   | 0      | 4     | false   |
    When the Cloudflare gateway receives a streaming chat request for "small"
    Then the Cloudflare response is 200 and reports worker "worker-one"
    And the gateway made 6 backoff waits
    And the gateway asked only "worker-one" to queue the stream
    And the gateway sent generation requests in this order to "worker-one"

  Scenario: A non-streaming request can retry when the only replica is busy
    Given the Cloudflare gateway has these replicas:
      | worker     | model | health | loaded | active | slots |
      | worker-one | small | busy   | false  | 1      | 4     |
    When the Cloudflare gateway receives a non-streaming chat request for "small"
    Then the Cloudflare response is 429 and reports worker ""
    And the gateway asks the client to retry after 5 seconds
    And the gateway sent generation requests in this order to ""

  Scenario: A prolonged outage gives the client a retry interval
    Given the Cloudflare gateway has these ready replicas:
      | worker     | model | loaded | active | slots |
      | worker-one | small | true   | 0      | 1     |
    And readiness is unavailable for 10 checks
    When the Cloudflare gateway receives a streaming chat request for "small"
    Then the Cloudflare response is 503 and reports worker ""
    And the gateway asks the client to retry after 5 seconds

  Scenario: A cancellation during backoff stops retries
    Given the Cloudflare gateway has these ready replicas:
      | worker     | model | loaded | active | slots |
      | worker-one | small | true   | 0      | 1     |
    And "worker-one" responds to generation with 503 and admission "rejected"
    And the client leaves during backoff
    When the Cloudflare gateway receives a streaming chat request for "small"
    Then the gateway sent generation requests in this order to "worker-one"

  Scenario: Nothing is generated again for a client that has left
    Given the Cloudflare gateway has these ready replicas:
      | worker     | model | loaded | active | slots |
      | worker-one | small | true   | 0      | 1     |
      | worker-two | small | false  | 0      | 1     |
    And the client leaves while "worker-one" generates
    When the Cloudflare gateway receives a streaming chat request for "small"
    Then the gateway sent generation requests in this order to "worker-one"

  Scenario: Edge model discovery shows each ready replica
    Given the Cloudflare gateway has these ready replicas:
      | worker     | model | loaded | active | slots |
      | worker-one | small | true   | 1      | 2     |
      | worker-two | small | false  | 0      | 2     |
    When the Cloudflare gateway receives a model discovery request
    Then the Cloudflare model "small" lists ready workers "worker-one,worker-two"

  Scenario Outline: Edge routing unloads idle models only when no replica has room
    Given the Cloudflare gateway has these ready replicas:
      | worker     | model | loaded | active   | slots | reclaim |
      | worker-one | small | false  | 0        | 2     | true    |
      | worker-two | small | true   | <active> | 2     | false   |
    When the Cloudflare gateway receives a streaming chat request for "small"
    Then the Cloudflare response is 200 and reports worker "<worker>"
    And the gateway let only "<reclaimed>" unload idle models

    Examples:
      | active | worker     | reclaimed  |
      | 1      | worker-two |            |
      | 2      | worker-one | worker-one |
