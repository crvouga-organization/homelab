Feature: Tokens are counted, and contexts measured, without mixing the two
  A session that sent the same 100,000 tokens fifty times used five million
  and never needed memory for more than 100,000. Volumes say what is paid and
  read; contexts say what a GPU must hold.

  Rule: A context is one request's

    Background:
      Given these request facts:
        | session | start | end   | uncached | cached | cacheWrite | output | reasoning | context |
        | a       | 10:00 | 10:10 | 100      | 800    | 100        | 50     | 10        | 1000    |
        | a       | 10:10 | 10:20 | 100      | 1900   | 0          | 50     | -         | 2000    |
        | b       | 10:05 | 10:15 | 3000     | 0      | 0          | 100    | 0         | 3000    |

    Scenario: Requests, sessions and the window each have their own figures
      When the last "24h" are reported
      Then these metrics are reported:
        | metric                   | mean | max  | count | value | coverage |
        | context.request          | 2000 | 3000 | 3     |       | 1        |
        | context.session_peak     | 2500 | 3000 | 2     |       |          |
        | tokens.cached.session    | 1350 | 2700 | 2     |       |          |
        | tokens.uncached.request  | 1100 | 3000 | 3     |       |          |
        | tokens.reasoning.request | 5    | 10   | 2     |       | 0.6667   |
        | volume.uncached          |      |      |       | 3300  |          |
        | volume.cached            |      |      |       | 2700  |          |
        | volume.output            |      |      |       | 200   |          |
        | prefix.reuse             |      |      |       | 0.45  |          |

    Scenario: Contexts add up only while their requests overlap
      When the last "24h" are reported
      Then these metrics are reported:
        | metric            | max  | count   |
        | context.in_flight | 5000 | 1200000 |

    Scenario: An active agent's context is held between its requests
      Given these request facts of "worker-two":
        | key | session | start    | end      | context |
        | r8  | c       | 12:00:00 | 12:01:00 | 4000    |
        | r9  | c       | 12:02:00 | 12:03:00 | 5000    |
        | r7  | d       | 12:01:10 | 12:01:50 | 600     |
      When the last "24h" are reported
      Then these metrics are reported:
        | metric            | max  |
        | context.in_flight | 5000 |
        | context.resident  | 5000 |

  Rule: Throughput is spread over the time a request took

    Scenario: Two requests side by side add up
      Given these request facts:
        | session | start    | end      | uncached | output | context |
        | a       | 10:00:00 | 10:01:00 | 6000     | 600    | 6000    |
        | b       | 10:00:00 | 10:01:00 | 0        | 1200   | 100     |
      When the last "24h" are reported
      Then these metrics are reported:
        | metric                          | max | value |
        | throughput.output               | 30  |       |
        | throughput.uncached             | 100 |       |
        | throughput.output.sustained60m  |     | 0.5   |
        | speed.request                   | 20  |       |
      And the metric "speed.prompt" is unavailable

  Rule: Compactions are counted against requests and sessions

    Scenario: One of two sessions compacted once in four requests
      Given these request facts:
        | session | start | end   |
        | a       | 10:00 | 10:01 |
        | a       | 10:01 | 10:02 |
        | a       | 10:02 | 10:03 |
        | b       | 10:00 | 10:01 |
      And these compaction facts:
        | session | at    | before | after |
        | a       | 10:01 | 150000 | 20000 |
      When the last "24h" are reported
      Then these metrics are reported:
        | metric                      | value | mean   |
        | compaction.count            | 1     |        |
        | compaction.per_1000_requests | 250  |        |
        | compaction.sessions         | 0.5   |        |
        | compaction.before           |       | 150000 |

  Rule: Every percentile is a value that occurred

    Scenario: Nearest rank, on ten samples
      Then samples of "10 20 30 40 50 60 70 80 90 100" have these figures:
        | mean   | 55  |
        | median | 50  |
        | p90    | 90  |
        | p95    | 100 |
        | p99    | 100 |
        | max    | 100 |
        | count  | 10  |

    Scenario: For any samples, by count or by time
      Then for 300 made-up samples every percentile is the one a sorted list gives

  Rule: Usage is told apart by model, provider and project

    Scenario: Two providers in one project
      Given these session facts:
        | key | project |
        | a   | app     |
        | b   | app     |
      And these request facts:
        | session | source | model   | start | end   | uncached | cached | output | context |
        | a       | claude | a-model | 10:00 | 10:01 | 10       | 90     | 5      | 100     |
        | b       | codex  | b-model | 10:00 | 10:01 | 50       | 50     | 5      | 100     |
      When the last "24h" are reported
      Then the table "usage_provider" has:
        | Provider | Sessions | Requests | Uncached input tokens | Prefix reuse |
        | claude   | 1        | 1        | 10                    | 0.9          |
        | codex    | 1        | 1        | 50                    | 0.5          |
      And the table "usage_project" has:
        | Project | Sessions | Requests | Output tokens |
        | app     | 2        | 2        | 10            |

  Rule: Tokens are counted once

    Scenario: Reasoning is within the output, and a copied conversation is one
      Given these request facts:
        | session | start    | end      | uncached | cached | context | output | reasoning |
        | a       | 10:00:00 | 10:00:10 | 100      | 900    | 1000    | 50     | 40        |
        | copy    | 10:00:00 | 10:00:10 | 100      | 900    | 1000    | 50     | 40        |
        | b       | 10:01:00 | 10:01:10 | 100      | 900    | 1200    | 50     | 60        |
      When the last "24h" are reported
      Then the table "token_accounting" has:
        | Check                                                         | Records | Exceptions |
        | Reasoning is within the output                                | 3       | 1          |
        | Uncached, cached and cache-written input add up to the context | 3      | 1          |
        | No request is recorded under two sessions                     | 3       | 1          |
      And the metric "context.request" was seen 2 times
