Feature: A report says what it knows, how, and what it does not
  Decisions are made on it, so every number carries its unit, its window,
  its source and how sure it is, and the same facts always give the same
  report.

  Background:
    Given these session facts:
      | key | project        |
      | a   | a-real-project |
    And these request facts of "a-real-machine":
      | session | start | end   | uncached | cached | output | context |
      | a       | 10:00 | 10:10 | 100      | 900    | 50     | 1000    |

  Scenario: The same store gives the same report, whenever it is made
    When the last "30d" are reported twice, beside the other windows
    Then both reports are the same to the byte

  Scenario: Every number says what it is
    When the last "7d" are reported twice, beside the other windows
    Then every metric has a unit, a window and a basis

  Scenario: What no source has is unavailable, never zero
    When the last "24h" are reported
    Then the metric "speed.prompt" is unavailable
    And the metric "cost.list" is unavailable
    And the coverage report says "- Prompt processing speed of a request: No source records both"

  Scenario: A window longer than the history says so
    When the last "30d" are reported
    Then the report says "The history begins 2026-01-10T10:00:00.000Z: 0.583 days, 1.94% of the window."

  Scenario: An ingestion that failed is part of the report
    Given an ingestion that ended at "20:00" with "WORKLOAD_INTERRUPTED"
    When the last "24h" are reported
    Then the report says "The last ingestion did not finish on: worker-one: WORKLOAD_INTERRUPTED."

  Scenario: T3's own counts show how much of the past was deleted
    Given these daily facts:
      | day        | input | output |
      | 2026-01-10 | 3900  | 300    |
    When the last "7d" are reported
    Then the table "coverage_retention" has:
      | Source | Counted by T3 Code | Found | Share |
      | claude | 4200               | 1050  | 0.25  |

  Scenario: An anonymous report names no machine and no project
    When the last "24h" are reported anonymously
    Then the report names neither "a-real-machine" nor "a-real-project"

  Scenario: Tables are exported whole, for a spreadsheet
    When the last "24h" are reported
    Then the CSV file "usage_provider.csv" is:
      """
      provider,sessions,requests,uncached_input_tokens,cached_input_tokens,output_tokens,reasoning_output_tokens,prefix_reuse,context_median,context_p95,context_max
      claude,1,1,100,900,50,,0.9,1000,1000,1000
      """
