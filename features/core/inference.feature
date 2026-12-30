Feature: A fleet can declare immutable models and where to run them
  Background:
    Given the example fleet configuration
    And the fleet configuration sets "services.inference" to:
      """
      {
        "catalog": {
          "tiny": {
            "url": "https://huggingface.co/example/tiny/resolve/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/quant/tiny.gguf",
            "sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            "bytes": 4096
          }
        },
        "nodes": {
          "worker-one": {
            "backend": "vulkan", "reserveMiB": 512, "budgetMiB": 4096,
            "models": [{
              "model": "tiny", "device": "Vulkan0", "slots": 1, "context": 4096,
              "threads": 4, "memoryMiB": 2048, "tools": true, "state": "serve", "idleSeconds": 120
            }]
          }
        }
      }
      """

  Scenario: Existing inference settings keep their original shape
    When the fleet configuration is read
    Then the inference settings are preserved as written

  Scenario: A worker can serve a catalog model on an accelerator
    When the fleet configuration is judged by the schema and by the parser
    Then both accept it

  Scenario: The manager can source its credentials from the fleet provider
    Given the fleet configuration sets "services.inference.credentials" to "provider"
    When the fleet configuration is judged by the schema and by the parser
    Then both accept it

  Scenario: A model can explicitly use the CPU on an accelerated worker
    Given the fleet configuration sets "services.inference.nodes.worker-one.models.0.device" to "cpu"
    When the fleet configuration is judged by the schema and by the parser
    Then both accept it

  Scenario: A dedicated inference worker can build a declared CPU engine without a development profile
    Given the fleet configuration sets the "workloads" of the worker "worker-one" to ["inference"]
    And the fleet configuration sets "services.inference.nodes.worker-one.models.0.device" to "cpu"
    And the fleet configuration sets "services.inference.nodes.worker-one.models.0.engine" to "ik_llama.cpp"
    And the doctor of the checkout reports ok, with these checks:
      | id  | status | detail |
      | bun | pass   | 1.4.4  |
    When the toolchain of the worker "worker-one" in the checkout at "/repo" is checked
    Then the doctor was run with "--json --worker --tools cmake --no-containers"

  Scenario: A placement may say how much of a prompt is read at once
    Given the fleet configuration sets "services.inference.nodes.worker-one.models.0.batch" to 2048
    When the fleet configuration is judged by the schema and by the parser
    Then both accept it

  Scenario: A placement may draft with the layers its model brings
    Given the fleet configuration sets "services.inference.nodes.worker-one.models.0.draft" to "mtp"
    When the fleet configuration is judged by the schema and by the parser
    Then both accept it

  Scenario: A model published in several files names each of them
    Given the fleet configuration sets "services.inference.catalog.tiny.shards" to [{"url": "https://huggingface.co/example/tiny/resolve/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/quant/tiny-2.gguf", "sha256": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", "bytes": 4096}]
    When the fleet configuration is judged by the schema and by the parser
    Then both accept it

  Scenario Outline: The files of one model are distinct and of one revision
    Given the fleet configuration sets "services.inference.catalog.tiny.shards" to [{"url": "https://huggingface.co/example/tiny/resolve/<revision>/quant/tiny-2.gguf", "sha256": "<digest>", "bytes": 4096}]
    When the fleet configuration is read
    Then it is refused

    Examples:
      | revision | digest |
      | dddddddddddddddddddddddddddddddddddddddd | cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc |
      | aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa | bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb |

  Scenario Outline: Only pinned downloads and bounded, literal settings are accepted
    Given the fleet configuration sets "services.inference.<field>" to <value>
    When the fleet configuration is judged by the schema and by the parser
    Then both refuse it

    Examples:
      | field                                 | value                                                                                                    |
      | catalog.tiny.url                      | "https://huggingface.co/example/tiny/resolve/main/tiny.gguf"                                             |
      | catalog.tiny.url                      | "https://huggingface.co/example/tiny/resolve/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/../tiny.gguf"      |
      | catalog.tiny.url                      | "https://huggingface.co/example/tiny/resolve/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/{{ lookup }}.gguf" |
      | catalog.tiny.shards                   | []        |
      | catalog.tiny.sha256                   | "bad"                                                                                                    |
      | catalog.tiny.bytes                    | 137438953473                                                                                             |
      | catalog                               | {"__proto__":{}}                                                                                         |
      | catalog.{{ lookup }}                  | {}                                                                                                       |
      | nodes.worker-one.ssh                  | "override"                                                                                               |
      | nodes.worker-one.backend              | "other"                                                                                                  |
      | nodes.worker-one.reserveMiB           | -1                                                                                                       |
      | nodes.worker-one.budgetMiB            | 0                                                                                                        |
      | nodes.worker-one.models.0.device      | "{{ lookup }}"                                                                                           |
      | nodes.worker-one.models.0.slots       | 0                                                                                                        |
      | nodes.worker-one.models.0.context     | 1048577                                                                                                  |
      | nodes.worker-one.models.0.threads     | 1.5                                                                                                      |
      | nodes.worker-one.models.0.memoryMiB   | -1                                                                                                       |
      | nodes.worker-one.models.0.tools       | "true"                                                                                                   |
      | nodes.worker-one.models.0.state       | "run"                                                                                                    |
      | nodes.worker-one.models.0.idleSeconds | -1                                                                                                       |
      | nodes.worker-one.models.0.batch       | 16                                                                                                       |
      | token                                 | "forbidden"                                                                                              |

  Scenario Outline: The fleet must know the node, catalog model and backend device
    Given the fleet configuration sets "services.inference.nodes.<field>" to <value>
    When the fleet configuration is read
    Then it is refused with "DEFINITION_INVALID" at "$.services.inference"

    Examples:
      | field                      | value                                                           |
      | unknown                    | {"backend":"cpu","reserveMiB":0,"budgetMiB":1024,"models":[]} |
      | worker-one.models.0.model  | "unknown"                                                       |
      | worker-one.budgetMiB       | 1024                                                         |
      | worker-one.models.0.device | "CUDA0"                                                         |

  Scenario: The manager rejects a catalog download over the node's budget
    Given the fleet configuration sets "services.inference.nodes.worker-one.cacheMiB" to 32
    And the fleet configuration sets "services.inference.catalog.tiny.bytes" to 33554433
    When the fleet configuration is read
    Then it is refused with "DEFINITION_INVALID" at "$.services.inference"

  Scenario: The Cloudflare Worker gateway can name its public hostname
    Given the fleet configuration sets "services.inference" to:
      """
      {
        "gateway": "cloudflare-worker",
        "hostname": "llm.example.org",
        "catalog": {},
        "nodes": {}
      }
      """
    When the fleet configuration is judged by the schema and by the parser
    Then both accept it

  Scenario: The origins can stay private
    Given the fleet configuration sets "services.inference.gateway" to "private"
    When the fleet configuration is judged by the schema and by the parser
    Then both accept it

  Scenario: A private origin has no public hostname
    Given the fleet configuration sets "services.inference.gateway" to "private"
    And the fleet configuration sets "services.inference.hostname" to "llm.example.org"
    When the fleet configuration is read
    Then it is refused with "DEFINITION_INVALID" at "$.services.inference"

  Scenario: A gateway nobody knows is refused
    Given the fleet configuration sets "services.inference.gateway" to "public"
    When the fleet configuration is judged by the schema and by the parser
    Then both refuse it

  Scenario: An existing tunnel can publish inference
    Given the fleet configuration sets "services.inference.cloudflare" to:
      """
      {"hostname":"llm.example.org","originPort":1234,"tunnelId":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"}
      """
    When the fleet configuration is judged by the schema and by the parser
    Then both accept it

  Scenario: A fleet can explicitly allow keyless public inference
    Given the fleet configuration sets "services.inference.cloudflare" to:
      """
      {"hostname":"llm.example.org","originPort":1234,"tunnelId":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","allowAnonymous":true}
      """
    When the fleet configuration is judged by the schema and by the parser
    Then both accept it

  Scenario Outline: Tunnel settings cannot include credentials or reuse the private gateway
    Given the fleet configuration sets "services.inference.cloudflare" to:
      """
      {"hostname":"llm.example.org","originPort":1234,"tunnelId":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"}
      """
    And the fleet configuration sets "services.inference.cloudflare.<field>" to <value>
    When the fleet configuration is judged by the schema and by the parser
    Then both refuse it

    Examples:
      | field      | value                     |
      | hostname   | "https://llm.example.org" |
      | originPort | 11435                     |
      | tunnelId   | "invalid"                 |
      | token      | "secret"                  |

  Scenario Outline: Engine-specific llama.cpp options are refused on incompatible placements
    Given the fleet configuration sets "services.inference.nodes.worker-one.models.0.<field>" to <value>
    When the fleet configuration is read
    Then it is refused

    Examples:
      | field                | value           |
      | kvCacheDtype         | "q8_0"          |
      | slotPromptSimilarity | 0.35            |
      | speculativeSampling  | "probabilistic" |

  Scenario: An ik_llama.cpp CPU placement can use q8_0 KV cache and slot prompt similarity
    Given the fleet configuration sets "services.inference.nodes.worker-one.backend" to "cpu"
    And the fleet configuration sets "services.inference.nodes.worker-one.models.0.device" to "cpu"
    And the fleet configuration sets "services.inference.nodes.worker-one.models.0.engine" to "ik_llama.cpp"
    And the fleet configuration sets "services.inference.nodes.worker-one.models.0.kvCacheDtype" to "q8_0"
    And the fleet configuration sets "services.inference.nodes.worker-one.models.0.slotPromptSimilarity" to 0.35
    When the fleet configuration is judged by the schema and by the parser
    Then both accept it

  Scenario: An ik_llama.cpp CPU placement refuses f8_e4m3 KV cache
    Given the fleet configuration sets "services.inference.nodes.worker-one.backend" to "cpu"
    And the fleet configuration sets "services.inference.nodes.worker-one.models.0.device" to "cpu"
    And the fleet configuration sets "services.inference.nodes.worker-one.models.0.engine" to "ik_llama.cpp"
    And the fleet configuration sets "services.inference.nodes.worker-one.models.0.kvCacheDtype" to "f8_e4m3"
    When the fleet configuration is read
    Then it is refused

  Scenario: A model with a vision projector cannot select ik_llama.cpp
    Given the fleet configuration sets "services.inference.catalog.tiny.mmproj" to {"url":"https://huggingface.co/example/tiny/resolve/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/mmproj.gguf","sha256":"dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd","bytes":4096}
    And the fleet configuration sets "services.inference.nodes.worker-one.backend" to "cpu"
    And the fleet configuration sets "services.inference.nodes.worker-one.models.0.device" to "cpu"
    And the fleet configuration sets "services.inference.nodes.worker-one.models.0.engine" to "ik_llama.cpp"
    When the fleet configuration is read
    Then it is refused

  Rule: A CUDA worker can draft with a second pinned GGUF
    Background:
      Given the fleet configuration sets "services.inference.gateway" to "cloudflare-worker"
      And the fleet configuration sets "services.inference.nodes.worker-one.backend" to "cuda"
      And the fleet configuration sets "services.inference.nodes.worker-one.preload" to "tiny"
      And the fleet configuration sets "services.inference.nodes.worker-one.managedNvidiaDriver" to true
      And the fleet configuration sets "services.inference.nodes.worker-one.models.0.device" to "CUDA0"
      And the fleet configuration sets "services.inference.nodes.worker-one.models.0.engine" to "llama.cpp"
      And the fleet configuration sets "services.inference.nodes.worker-one.models.0.speculativeTokens" to 7
      And the fleet configuration sets "services.inference.catalog.tiny.dflash2" to {"url":"https://huggingface.co/example/tiny/resolve/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/draft.gguf","sha256":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc","bytes":1048576}

    Scenario: The origin provisions the driver and both downloads
      When the fleet configuration is judged by the schema and by the parser
      Then both accept it

    Scenario: A multi-slot CUDA llama.cpp placement can combine DFlash-2, vision, KV quantization and prompt caching
      Given the fleet configuration sets "services.inference.catalog.tiny.mmproj" to {"url":"https://huggingface.co/example/tiny/resolve/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/mmproj.gguf","sha256":"dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd","bytes":1048576}
      And the fleet configuration sets "services.inference.nodes.worker-one.keepOneLoaded" to true
      And the fleet configuration sets "services.inference.nodes.worker-one.models.0.slots" to 16
      And the fleet configuration sets "services.inference.nodes.worker-one.models.0.kvCacheDtype" to "f8_e4m3"
      And the fleet configuration sets "services.inference.nodes.worker-one.models.0.prefixCaching" to true
      And the fleet configuration sets "services.inference.nodes.worker-one.models.0.slotPromptSimilarity" to 0.35
      And the fleet configuration sets "services.inference.nodes.worker-one.models.0.speculativeSampling" to "probabilistic"
      When the fleet configuration is judged by the schema and by the parser
      Then both accept it

    Scenario Outline: The placement must fit all pinned weights and match CUDA llama.cpp constraints
      Given the fleet configuration sets "services.inference.nodes.worker-one.<field>" to <value>
      When the fleet configuration is read
      Then it is refused

      Examples:
        | field                        | value   |
        | cacheMiB                     | 1       |
        | preload                      | "absent" |
        | models.0.device              | "cpu"   |
        | models.0.draft               | "mtp"   |
        | models.0.kvCacheDtype        | "nvfp4" |
        | models.0.slotPromptSimilarity | 1.5    |

    Scenario: Disabling prompt caching refuses a slot prompt similarity threshold
      Given the fleet configuration sets "services.inference.nodes.worker-one.models.0.prefixCaching" to false
      And the fleet configuration sets "services.inference.nodes.worker-one.models.0.slotPromptSimilarity" to 0.35
      When the fleet configuration is read
      Then it is refused

    Scenario: A vision projector shares the target's revision and counts toward the download budget
      Given the fleet configuration sets "services.inference.catalog.tiny.mmproj" to {"url":"https://huggingface.co/example/tiny/resolve/eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee/mmproj.gguf","sha256":"dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd","bytes":1048576}
      When the fleet configuration is read
      Then it is refused
