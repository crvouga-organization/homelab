Feature: Durable sanitized data bundles and multi-run A/B comparison with confounder checks
  Every experiment writes a self-contained, schema-versioned bundle. With
  --save-data, durable raw data and full hardware/software/model provenance
  are written into data/<experiment>/<run-id>/ with strict identity
  sanitization so they can be committed safely to Git and compared later.

  Rule: --save-data writes durable, identity-sanitized raw data and full provenance under data/

    Scenario: Saving durable data captures full provenance and strips identities and secrets
      Given a local inference endpoint serving "model-prov"
      And the host "local" reports rich provenance with sensitive paths and secrets
      When the operator runs "homelab eval --endpoint http://gpu.example.ts.net:8000/v1 --model model-prov --suite perf --host local --save-data cooling-ab --name baseline-a --label variant=a --label fan=stock --quantization NVFP4 --kv fp8 --draft-model draft-1b --vision-adapter mmproj-f16.gguf --cooling stock-blower --artifact weights:model-prov.gguf:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef:18000000000 --prompt-tokens 512 --output-tokens 32"
      Then the eval exits with 0
      And the durable bundle exists at "data/cooling-ab/baseline-a" with files:
        | bundle.json      |
        | requests.jsonl   |
        | telemetry.jsonl  |
        | summary.md       |
        | assumptions.json |
      And the bundle provenance records:
        | hardware.name                | NVIDIA GeForce RTX 5090 |
        | hardware.gpus.0.pcieLink     | PCIe Gen5 x16           |
        | hardware.gpus.0.powerLimitWatts | 450                  |
        | hardware.cooling             | stock-blower            |
        | software.os                  | Ubuntu 26.04 LTS        |
        | software.driverVersion       | 575.51.03               |
        | software.cudaVersion         | 12.9                    |
        | model.draftModel             | draft-1b                |
        | model.visionAdapter          | mmproj-f16.gguf         |
        | model.artifacts.0.sizeBytes  | 18000000000             |
      And the saved durable bundle is strictly free of identity leaks and secrets
      And the bundle metadata records:
        | endpoint             | http://local-host:8000/v1 |
        | software.engine.host | local                     |
        | sanitized            | true                      |

  Rule: Built-in comparison compares two or more runs across performance, quality, thermals and confounders

    Scenario: Comparing two A/B runs computes deltas and detects ambient and power-cap confounders
      Given saved eval bundle "run-a" with:
        | model                 | model-q8         |
        | engine                | vllm             |
        | hardware              | RTX 5090         |
        | quantization          | FP8              |
        | kv                    | fp8              |
        | concurrency           | 4                |
        | outputTokensPerSecond | 100              |
        | ttftMedianSeconds     | 0.8              |
        | qualityPassRate       | 0.7778           |
        | peakGpuTempC          | 82               |
        | meanPowerWatts        | 440              |
        | powerCapWatts         | 450              |
        | baselineAmbientC      | 21.0             |
        | thermalThrottleSec    | 4                |
      And saved eval bundle "run-b" with:
        | model                 | model-q8         |
        | engine                | vllm             |
        | hardware              | RTX 5090         |
        | quantization          | FP8              |
        | kv                    | fp8              |
        | concurrency           | 4                |
        | outputTokensPerSecond | 125              |
        | ttftMedianSeconds     | 0.6              |
        | qualityPassRate       | 0.8889           |
        | peakGpuTempC          | 71               |
        | meanPowerWatts        | 445              |
        | powerCapWatts         | 575              |
        | baselineAmbientC      | 24.5             |
        | thermalThrottleSec    | 0                |
      When the operator runs "homelab eval --compare DIR/runs/run-a DIR/runs/run-b --out DIR/compare.md"
      Then the eval exits with 0
      And the comparison baseline is "run-a"
      And the comparison delta for "run-b" metric "outputTokensPerSecond" is +25 (+25%)
      And the comparison delta for "run-b" metric "peakGpuTempC" is -11
      And the comparison reports these confounder IDs:
        | ambient_temperature_mismatch |
        | power_cap_mismatch           |
        | thermal_throttling_occurred  |
      And the comparison Markdown file "compare.md" contains "Metrics & Deltas vs Baseline"
      And the comparison Markdown file "compare.md" contains "ambient_temperature_mismatch"

    Scenario: Comparing fewer than two runs is refused
      When the operator runs "homelab eval --compare DIR/runs/only-one"
      Then the eval exits with 1
      And the eval prints "EVAL_COMPARE_NEEDS_TWO"

  Rule: Saved runs can be listed, inspected and validated against the published schema

    Scenario: Listing, showing and printing the schema all work without contacting an endpoint
      Given saved eval bundle "run-list-1" with:
        | model                 | model-x |
        | engine                | mlx     |
        | outputTokensPerSecond | 85      |
      When the operator runs "homelab eval --list --out DIR/runs"
      Then the eval exits with 0
      And the eval prints "run-list-1"
      And the eval prints "model-x"

    Scenario: Showing a saved bundle renders its Markdown report
      Given saved eval bundle "run-show-1" with:
        | model                 | model-y |
        | engine                | onnx    |
        | outputTokensPerSecond | 42      |
      When the operator runs "homelab eval --show DIR/runs/run-show-1"
      Then the eval exits with 0
      And the eval prints "# Evaluation Run: `run-show-1`"
      And the eval prints "42 tok/s"

    Scenario: Printing the schema returns the versioned JSON schema
      When the operator runs "homelab eval --schema"
      Then the eval exits with 0
      And the eval prints "eval-bundle.schema.json"
