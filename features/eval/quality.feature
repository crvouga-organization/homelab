Feature: Built-in deterministic quality micro-evals test tool-calling, coding and reasoning
  Speed alone cannot choose a model or quantization. Quality mode scores
  tool-calling accuracy, coding correctness and reasoning with Wilson 95%
  confidence intervals, and keeps private PR tasks strictly local.

  Rule: Built-in micro-evals score tool-calling, coding and reasoning deterministically

    Scenario: A capable model passes all built-in tool-calling, coding and reasoning cases
      Given a local inference endpoint serving "model-smart" that answers quality cases accurately
      When the operator runs "homelab eval --endpoint http://127.0.0.1:8000/v1 --model model-smart --suite quality"
      Then the eval exits with 0
      And the bundle quality reports 9 of 9 passed with pass rate 1
      And the bundle quality category rates are:
        | tool-calling | 1 |
        | coding       | 1 |
        | reasoning    | 1 |

    Scenario: A weaker model that emits wrong tool calls and bad JSON is scored accurately
      Given a local inference endpoint serving "model-weak" that fails tool-calling and reasoning cases
      When the operator runs "homelab eval --endpoint http://127.0.0.1:8000/v1 --model model-weak --suite quality"
      Then the eval exits with 0
      And the bundle quality category rates are:
        | tool-calling | 0 |
        | coding       | 1 |
        | reasoning    | 0 |
      And the bundle quality reports a 95% Wilson interval strictly between 0 and 1

    Scenario: Quality categories can be filtered to a subset
      Given a local inference endpoint serving "model-smart" that answers quality cases accurately
      When the operator runs "homelab eval --endpoint http://127.0.0.1:8000/v1 --model model-smart --suite quality --quality-categories tool-calling"
      Then the eval exits with 0
      And the bundle quality reports 3 of 3 passed with pass rate 1

  Rule: Private repository tasks never leave the local network

    Scenario: Passing --tasks against an external endpoint is refused even with --allow-external
      Given a local inference endpoint serving "model-smart" that answers quality cases accurately
      When the operator runs "homelab eval --endpoint https://api.example.com/v1 --model model-smart --suite quality --tasks DIR/tasks.json --allow-external"
      Then the eval exits with 1
      And the eval prints "WORKLOAD_EVALUATION_EXTERNAL"
