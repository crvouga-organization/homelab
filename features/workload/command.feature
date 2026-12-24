Feature: homelab workload runs the profiler
  One command takes in what is new, reports on it and says what is wrong.

  Background:
    Given the file ".claude/projects/p/one.jsonl" on "worker-one":
      """
      {"type":"user","timestamp":"2026-01-10T10:00:00Z","message":{"content":"hello"}}
      {"type":"assistant","timestamp":"2026-01-10T10:00:04Z","message":{"id":"m1","model":"a-model","usage":{"input_tokens":1000,"output_tokens":5},"content":[]}}
      """
    And the file ".codex/sessions/empty.jsonl" on "worker-two":
      """
      {}
      """

  Rule: Reports are files of this user

    Scenario: One run ingests every machine and writes everything
      When the operator runs "homelab workload --ingest --window 24h"
      Then it exits with 0
      And it prints "worker-one: "
      And it prints "beszel       unavailable: BESZEL_ACCOUNT_REQUIRED"
      And it wrote, for this user alone:
        | data/workload.db                     |
        | data/reports/24h/report.md           |
        | data/reports/24h/report.json         |
        | data/reports/24h/coverage.md         |
        | data/reports/24h/csv/metrics.csv     |
        | data/reports/24h/csv/series_hour.csv |
        | data/reports/24h/benchmark/burst.json |
        | data/reports/24h/benchmark/busiest-day.json |
        | data/reports/24h/benchmark/window.json |
      And "data/reports/24h/report.json" is a report of schema version 2

    Scenario Outline: "--export <format>" writes only that
      Given "worker-one" was ingested
      When the operator runs "homelab workload --export <format> --out DIR/out"
      Then it exits with 0
      And it wrote, for this user alone:
        | <file> |

      Examples:
        | format    | file                      |
        | json      | out/report.json           |
        | csv       | out/csv/metrics.csv       |
        | benchmark | out/benchmark/normal.json |

    Scenario: Capacity alone is printed
      Given "worker-one" was ingested
      When the operator runs "homelab workload --capacity --window 24h"
      Then it exits with 0
      And it prints "### What one GPU holds, by memory alone"

  Rule: Discovery reads no history

    Scenario: Sources are listed and nothing is stored
      When the operator runs "homelab workload --discover --node worker-one"
      Then it exits with 0
      And it prints "claude       1 files or records"
      And the store holds 0 requests

  Rule: What went wrong comes with what to do

    Scenario: Nothing was ingested yet
      When the operator runs "homelab workload"
      Then it exits with 1
      And it prints "Run homelab workload --ingest first."

    Scenario: A store of a later version is left alone
      Given a store written by a later version
      When the operator runs "homelab workload"
      Then it exits with 1
      And it prints "WORKLOAD_STORE_NEWER"

    Scenario Outline: "<flags>" is refused
      When the operator runs "homelab workload <flags>"
      Then it is refused, saying "<reason>"

      Examples:
        | flags                                  | reason                                  |
        | --ingest --discover                    | Choose one of                           |
        | --ingest --node elsewhere              | --node must name a machine of the fleet |
        | --export pdf                           | --export takes json, csv, benchmark     |
        | --until yesterday                      | --until takes an instant                |
        | --ingest --retain-days 0               | --retain-days takes a whole number      |
        | --benchmark http://127.0.0.1/v1        | --benchmark needs --model               |
        | --benchmark http://127.0.0.1/v1 --model m --sweep --concurrency 4 | --context takes a whole number |
        | --evaluate                             | --evaluate takes gold, or the base URL  |
        | --evaluate http://127.0.0.1/v1         | --evaluate needs --model                |
        | --schedule hourly                      | --schedule takes enable, disable        |
        | --schedule enable                      | Schedule changes require --apply --yes  |

    Scenario: A load is only sent with both limits stated
      Given "worker-one" was ingested
      And the operator runs "homelab workload --export benchmark"
      When the operator runs "homelab workload --benchmark http://127.0.0.1/v1 --model m --rate 10"
      Then it is refused, saying "--concurrency takes a whole number"

    Scenario: An engine that breaks the rules gets no load
      Given the machine of the engine prints:
        """
        #gpus
        #memory
        #engines
        vllm
        serve
        --tensor-parallel-size
        2
        #swapped 0
        """
      When the operator runs "homelab workload --benchmark http://127.0.0.1/v1 --model m --sweep --concurrency 4 --context 32768 --engine rented-box"
      Then it exits with 1
      And it prints "WORKLOAD_ENGINE_BREAKS_RULES"
      And it prints "the model is split across GPUs"

    Scenario: An engine whose machine does not answer is not vouched for
      When the operator runs "homelab workload --benchmark http://127.0.0.1/v1 --model m --sweep --concurrency 4 --context 32768 --engine rented-box"
      Then it exits with 1
      And it prints "WORKLOAD_ENGINE_UNREACHABLE"

    Scenario Outline: "--evaluate <target>" is refused with "<code>"
      When the operator runs "homelab workload --evaluate <target> --model m --allow-external"
      Then it exits with 1
      And it prints "<code>"

      Examples:
        | target                     | code                         |
        | https://api.example.com/v1 | WORKLOAD_EVALUATION_EXTERNAL |
        | nowhere                    | WORKLOAD_ENDPOINT_INVALID    |
        | http://127.0.0.1/v1        | WORKLOAD_TASKS_INVALID       |

    Scenario: The doctor names the machine that is missing
      Given "worker-one" was ingested
      When the operator runs "homelab workload --doctor"
      Then it exits with 1
      And it prints "pass  workload-ingestion:worker-one"
      And it prints "fail  workload-ingestion:worker-two  Never ingested."
      And it prints "homelab workload --ingest --node worker-two"

  Rule: A schedule runs one published release once a day

    Scenario: The job ingests and reports, and nothing runs in between
      Given installing a release succeeds
      When the operator runs "homelab workload --schedule enable --apply --yes"
      Then it exits with 0
      And a job runs every 86400 seconds:
        """
        /usr/bin/env node DIR/data/runtime/node_modules/homelab/bin/homelab.mjs workload --ingest --window 30d --json
        """

    Scenario: A checkout is not scheduled
      Given homelab runs from a checkout
      When the operator runs "homelab workload --schedule enable --apply --yes"
      Then it exits with 1
      And no job is scheduled

    Scenario: Disabling removes the job
      Given installing a release succeeds
      And the operator runs "homelab workload --schedule enable --apply --yes"
      When the operator runs "homelab workload --schedule disable --apply --yes"
      Then it exits with 0
      And no job is scheduled

  Rule: A machine is reached as fleet.json declares it, and read at low priority

    Scenario: The collector runs from standard input, over a pinned connection
      Then "worker-one" is read with a command that contains:
        | ssh    |
        | nice   |
        | -n     |
        | bun    |
      And "worker-two" is read with a command that contains:
        | nice -n 19 |
        | run -      |

  Rule: One command keeps the published report current

    Scenario: A refresh ingests and publishes one file that names no machine
      When the operator runs "homelab workload --refresh --window 24h"
      Then it exits with 0
      And it prints "ingest    done"
      And it prints "measure   skipped: no gpu in the settings"
      And it prints "tasks     skipped: no evaluation in the settings"
      And it prints "publish   done"
      And the file "data/published/report.md" contains "# One local GPU with the cloud behind it"
      And the file "data/published/report.md" contains "Rate limits by provider"
      And the file "data/published/report.md" contains "# Workload coverage"
      And the file "data/published/report.md" does not contain "worker-one"

    Scenario: A GPU that is not running is left for the next refresh
      Given the settings of --refresh are:
        """
        {"window":"24h","gpu":{"endpoint":"http://127.0.0.1:8000/v1","hardware":"RTX 5090","model":"a-model","precision":"FP8","concurrency":1,"context":65536}}
        """
      When the operator runs "homelab workload --refresh"
      Then it exits with 0
      And it prints "measure   skipped: the endpoint does not answer"
      And it prints "publish   done"

    Scenario: A GPU is measured once, at the recorded context lengths
      Given an engine answers on this machine
      And the settings of --refresh are:
        """
        {"window":"24h","gpu":{"endpoint":"http://127.0.0.1:8000/v1","hardware":"RTX 5090","model":"a-model","precision":"FP8","concurrency":1,"context":65536}}
        """
      When the operator runs "homelab workload --refresh"
      Then it prints "measure   done: at the recorded context lengths"
      And the file "data/published/report.md" contains "homelab workload, sweep, 4K × 1"

    Scenario: What was measured is not measured again
      Given an engine answers on this machine
      And the settings of --refresh are:
        """
        {"window":"24h","gpu":{"endpoint":"http://127.0.0.1:8000/v1","hardware":"RTX 5090","model":"a-model","precision":"FP8","concurrency":1,"context":65536}}
        """
      And the operator has run "homelab workload --refresh"
      When the operator runs "homelab workload --refresh"
      Then it prints "measure   kept: measured before"

    Scenario: A step that fails does not stop the report
      Given the settings of --refresh are:
        """
        {"window":"24h","publish":"out/report.md","evaluation":{"tasks":20}}
        """
      When the operator runs "homelab workload --refresh"
      Then it exits with 1
      And it prints "tasks     failed: WORKLOAD_TASKS_NONE"
      And it prints "publish   done"
      And the file "data/out/report.md" contains "Window: 24h"

    Scenario: Settings that cannot be read stop it before anything is done
      Given the settings of --refresh are:
        """
        {"gpus":1}
        """
      When the operator runs "homelab workload --refresh"
      Then it exits with 1
      And it prints "WORKLOAD_REFRESH_INVALID"

    Scenario: Once there are settings, the daily job refreshes
      Given installing a release succeeds
      And the settings of --refresh are:
        """
        {}
        """
      When the operator runs "homelab workload --schedule enable --apply --yes"
      Then it exits with 0
      And the scheduled job runs "workload --refresh"
