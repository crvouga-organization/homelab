Feature: A placement can choose among pinned inference engines
  Background:
    Given the example fleet configuration
    And the fleet configuration sets "services.inference" to:
      """
      {
        "catalog": {
          "tiny": {
            "variants": {
              "onnx": [
                {
                  "name": "model.onnx",
                  "url": "https://huggingface.co/example/tiny/resolve/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/export/model.onnx",
                  "sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                  "bytes": 1048574
                },
                {
                  "name": "config.json",
                  "url": "https://huggingface.co/example/tiny/resolve/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/config.json",
                  "sha256": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
                  "bytes": 2
                }
              ],
              "mlx": [{
                "name": "weights.safetensors",
                "url": "https://huggingface.co/example/mlx/resolve/dddddddddddddddddddddddddddddddddddddddd/weights.safetensors",
                "sha256": "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
                "bytes": 1048576
              }]
            }
          }
        },
        "nodes": {
          "worker-one": {
            "backend": "cpu", "reserveMiB": 512, "budgetMiB": 4096, "cacheMiB": 1,
            "models": [{
              "model": "tiny", "device": "cpu", "slots": 1, "context": 4096,
              "threads": 4, "memoryMiB": 2048, "tools": false, "state": "serve", "idleSeconds": 120
            }]
          }
        }
      }
      """

  Scenario: Automatic selection only budgets eligible variants
    When the fleet configuration is judged by the schema and by the parser
    Then both accept it

  Scenario Outline: A vLLM placement sets compute precision independently of the weights and cache
    Given the fleet configuration sets "services.inference.catalog.tiny" to {"huggingface":{"repo":"example/tiny","revision":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","quantization":"NVFP4","weightsBytes":1024}}
    And the fleet configuration sets "services.inference.nodes.worker-one.backend" to "cuda"
    And the fleet configuration sets "services.inference.nodes.worker-one.models.0.device" to "CUDA0"
    And the fleet configuration sets "services.inference.nodes.worker-one.models.0.engine" to "vllm"
    And the fleet configuration sets "services.inference.nodes.worker-one.models.0.computeDtype" to "<precision>"
    And the fleet configuration sets "services.inference.nodes.worker-one.models.0.kvCacheDtype" to "nvfp4"
    When the fleet configuration is judged by the schema and by the parser
    Then both <verdict> it

    Examples:
      | precision | verdict |
      | float16   | accept  |
      | bfloat16  | accept  |
      | nvfp4     | refuse  |

  Scenario: Automatic selection cannot ignore a requested vLLM compute precision
    Given the fleet configuration sets "services.inference.nodes.worker-one.models.0.computeDtype" to "float16"
    When the fleet configuration is read
    Then it is refused with "DEFINITION_INVALID" at "$.services.inference"

  Scenario: The engine that is built on the worker runs a GGUF on its CPU
    Given the fleet configuration sets "services.inference.catalog.tiny" to {"url": "https://huggingface.co/example/tiny/resolve/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/tiny.gguf", "sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "bytes": 4096}
    And the fleet configuration sets "services.inference.nodes.worker-one.models.0.engine" to "ik_llama.cpp"
    When the fleet configuration is judged by the schema and by the parser
    Then both accept it

  Scenario: The engine that is built on the worker has no GPU backend
    Given the fleet configuration sets "services.inference.catalog.tiny" to {"url": "https://huggingface.co/example/tiny/resolve/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/tiny.gguf", "sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "bytes": 4096}
    And the fleet configuration sets "services.inference.nodes.worker-one.models.0.engine" to "ik_llama.cpp"
    And the fleet configuration sets "services.inference.nodes.worker-one.backend" to "vulkan"
    And the fleet configuration sets "services.inference.nodes.worker-one.models.0.device" to "Vulkan0"
    When the fleet configuration is read
    Then it is refused

  Scenario Outline: A native engine can run without a GGUF
    Given the fleet configuration sets "services.inference.nodes.worker-one.backend" to "<backend>"
    And the fleet configuration sets "services.inference.nodes.worker-one.models.0.device" to "<device>"
    And the fleet configuration sets "services.inference.nodes.worker-one.models.0.engine" to "<engine>"
    When the fleet configuration is judged by the schema and by the parser
    Then both accept it

    Examples:
      | backend | device | engine |
      | metal   | MTL0   | mlx    |
      | cpu     | cpu    | onnx   |
      | metal   | MTL0   | auto   |

  Scenario Outline: Only complete pins with flat data file names are accepted
    Given the fleet configuration sets "services.inference.<field>" to <value>
    When the fleet configuration is judged by the schema and by the parser
    Then both refuse it

    Examples:
      | field                             | value |
      | nodes.worker-one.backend          | "auto" |
      | nodes.worker-one.models.0.engine  | "other" |
      | catalog.tiny                      | {} |
      | catalog.tiny.bytes                | 123 |
      | catalog.tiny.variants             | {} |
      | catalog.tiny.variants.mlx         | [] |
      | catalog.tiny.variants.mlx.0.name  | "../weights.bin" |
      | catalog.tiny.variants.mlx.0.name  | "run.py" |
      | catalog.tiny.variants.mlx.0.bytes | 0 |
      | catalog.tiny.variants.mlx.0.url   | "https://huggingface.co/example/mlx/resolve/main/model.bin" |
      | catalog.tiny.variants.mlx.0.url   | "https://huggingface.co/example/mlx/resolve/dddddddddddddddddddddddddddddddddddddddd/run.py" |

  Scenario Outline: A variant must have distinct local files from one repository revision
    Given the fleet configuration sets "services.inference.catalog.tiny.variants.onnx.1.<field>" to "<value>"
    When the fleet configuration is read
    Then it is refused with "DEFINITION_INVALID" at "$.services.inference"

    Examples:
      | field | value |
      | name  | model.onnx |
      | name  | MODEL.onnx |
      | url   | https://huggingface.co/example/other/resolve/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/config.json |
      | url   | https://huggingface.co/example/tiny/resolve/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/config.json |

  Scenario Outline: A present model needs a compatible engine
    Given the fleet configuration sets "services.inference.nodes.worker-one.<field>" to <value>
    When the fleet configuration is read
    Then it is refused with "DEFINITION_INVALID" at "$.services.inference"

    Examples:
      | field           | value |
      | models.0.engine | "llama.cpp" |
      | models.0.engine | "mlx" |
      | models.0.slots  | 2 |
      | models.0.tools  | true |
      | backend         | "vulkan" |

  Scenario: Removing a placement does not need a compatible engine
    Given the fleet configuration sets "services.inference.nodes.worker-one.models.0.engine" to "mlx"
    And the fleet configuration sets "services.inference.nodes.worker-one.models.0.state" to "absent"
    When the fleet configuration is judged by the schema and by the parser
    Then both accept it

  Rule: A node budgets every eligible download once
    Background:
      Given the fleet configuration sets "services.inference.catalog.tiny.url" to "https://huggingface.co/example/tiny/resolve/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/tiny.gguf"
      And the fleet configuration sets "services.inference.catalog.tiny.sha256" to "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"
      And the fleet configuration sets "services.inference.catalog.tiny.bytes" to 1048576

    Scenario: Automatic selection reserves space for both eligible formats
      When the fleet configuration is read
      Then it is refused with "DEFINITION_INVALID" at "$.services.inference"

    Scenario Outline: An explicit engine only needs its own downloads
      Given the fleet configuration sets "services.inference.nodes.worker-one.models.0.engine" to "<engine>"
      When the fleet configuration is judged by the schema and by the parser
      Then both accept it

      Examples:
        | engine    |
        | onnx      |
        | llama.cpp |

    Scenario: Aliases share both the GGUF and the identical native bundle
      Given the fleet configuration sets "services.inference.nodes.worker-one.cacheMiB" to 2
      And the fleet configuration copies "services.inference.catalog.tiny" to "services.inference.catalog.second"
      And the fleet configuration copies "services.inference.nodes.worker-one.models.0" to "services.inference.nodes.worker-one.models.1"
      And the fleet configuration sets "services.inference.nodes.worker-one.models.1.model" to "second"
      When the fleet configuration is judged by the schema and by the parser
      Then both accept it
