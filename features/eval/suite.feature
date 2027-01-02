Feature: Unified local LLM inference evaluation runs performance, sweeps and replays safely
  One command measures throughput, latency, prefix-cache reuse, context by
  concurrency sweeps, and real-workload replays against any local
  OpenAI-compatible endpoint, writing a single schema-versioned bundle.

  Rule: Performance mode measures throughput, TTFT, ITL and prefix-cache reuse

    Scenario: Cold and warm passes measure throughput, latency and prefix-cache speedup
      Given a local inference endpoint serving "model-alpha"
      And the endpoint answers cold prompts in 800 ms TTFT and warm cached prompts in 200 ms TTFT
      When the operator runs "homelab eval --endpoint http://127.0.0.1:8000/v1 --model model-alpha --suite perf --concurrency 2 --prompt-tokens 1024 --warm-delta-tokens 256 --output-tokens 64 --engine vllm --quantization NVFP4 --kv fp8 --speculative dflash:15 --batch-config slots=4"
      Then the eval exits with 0
      And the saved bundle is schema version 1
      And the bundle metadata records:
        | model.name           | model-alpha |
        | model.quantization   | NVFP4       |
        | model.kvCacheDtype   | fp8         |
        | model.speculative    | dflash:15   |
        | software.engine.kind | vllm        |
        | config.batchConfig   | slots=4     |
      And the bundle reports prefix speedup 4 and positive prefix cache hit rate
      And the bundle has 4 recorded requests and an assumptions export

    Scenario: A single served model is discovered automatically from /models
      Given a local inference endpoint serving "auto-model"
      When the operator runs "homelab eval --endpoint http://127.0.0.1:8000/v1 --suite perf --prompt-tokens 512 --output-tokens 32"
      Then the eval exits with 0
      And the bundle metadata records:
        | model.name | auto-model |

  Rule: Context by concurrency sweeps and real-workload replays run inside the same bundle format

    Scenario: A sweep measures a custom context by concurrency grid
      Given a local inference endpoint serving "model-sweep"
      When the operator runs "homelab eval --endpoint http://127.0.0.1:8000/v1 --model model-sweep --suite sweep --contexts 4096,8192 --concurrency 2 --context 8192 --engine llama.cpp --quantization Q4_K_M --kv q8_0"
      Then the eval exits with 0
      And the bundle sweep ran 4 cells
      And the bundle has 4 workload-compatible benchmark entries

    Scenario: A real-workload replay executes an exported benchmark profile
      Given a local inference endpoint serving "model-replay"
      And an exported workload benchmark profile "replay-profile.json"
      When the operator runs "homelab eval --endpoint http://127.0.0.1:8000/v1 --model model-replay --suite replay --profile DIR/replay-profile.json --concurrency 4 --rate 600 --engine sglang"
      Then the eval exits with 0
      And the bundle replay sent 2 requests with 0 failed

  Rule: Local and private endpoints are safe by default and credentials stay out of bundles

    Scenario Outline: External or malformed endpoints are refused without sending traffic
      Given a local inference endpoint serving "model-safe"
      When the operator runs "homelab eval --endpoint <endpoint> --model model-safe --suite perf"
      Then the eval exits with 1
      And the eval prints "<code>"
      And the endpoint received 0 chat requests

      Examples:
        | endpoint                      | code                   |
        | https://api.example.com/v1    | EVAL_ENDPOINT_EXTERNAL |
        | http://8.8.8.8/v1             | EVAL_ENDPOINT_EXTERNAL |
        | http://user:pass@127.0.0.1/v1 | EVAL_ENDPOINT_INVALID  |
        | ftp://127.0.0.1/v1            | EVAL_ENDPOINT_INVALID  |

    Scenario: An API key from --key-file authenticates requests and never appears in saved files
      Given a local inference endpoint serving "model-auth"
      And a key file "secret.key" containing "super-secret-eval-token-98765"
      When the operator runs "homelab eval --endpoint http://127.0.0.1:8000/v1 --model model-auth --suite perf --key-file DIR/secret.key --prompt-tokens 256 --output-tokens 16"
      Then the eval exits with 0
      And every endpoint request carried the bearer token "super-secret-eval-token-98765"
      And no file in the saved bundle contains "super-secret-eval-token-98765"

    Scenario: An unreadable --key-file fails cleanly before sending requests
      Given a local inference endpoint serving "model-auth"
      When the operator runs "homelab eval --endpoint http://127.0.0.1:8000/v1 --model model-auth --suite perf --key-file DIR/missing.key"
      Then the eval exits with 1
      And the eval prints "EVAL_KEY_FILE_UNREADABLE"
      And the endpoint received 0 chat requests

  Rule: Multi-engine detection and strict single-GPU residency are enforced

    Scenario Outline: Engine residency probe identifies <kind> cleanly
      Given the host "local" reports engine process "<cmdline>"
      When the operator runs "homelab eval --endpoint http://127.0.0.1:8000/v1 --model model-eng --suite perf --host local --prompt-tokens 256 --output-tokens 16"
      Then the eval exits with 0
      And the bundle metadata records:
        | software.engine.kind           | <kind>   |
        | software.engine.residencyRules | verified |

      Examples:
        | cmdline                                                        | kind      |
        | llama-server -m /home/developer/m.gguf -ngl all -sm none --cache-ram 0 | llama.cpp |
        | python3 -m mlx_lm.server --model mlx-community/model-4bit      | mlx       |
        | onnx-genai --model /home/developer/model.onnx                  | onnx      |

    Scenario: Strict residency refuses an engine that offloads or splits across GPUs
      Given the host "local" reports engine process "vllm serve model-x --tensor-parallel-size 2 --cpu-offload-gb 8"
      When the operator runs "homelab eval --endpoint http://127.0.0.1:8000/v1 --model model-x --suite perf --host local --strict-residency"
      Then the eval exits with 1
      And the eval prints "EVAL_ENGINE_BREAKS_RULES"
      And the eval prints "the model is split across GPUs"
      And the endpoint received 0 chat requests
