Feature: Tools, tasks, machines and costs are measured with their limits
  What agents do between requests, how large their tasks are, how the
  machines bear it and what it would cost, each with what is not known.

  Rule: Tools are counted by what they are for

    Scenario: Failures, retries and calls side by side
      Given these tool facts:
        | session | name | category | start    | end      | failed |
        | a       | Bash | test     | 10:00:00 | 10:00:10 | yes    |
        | a       | Bash | test     | 10:01:00 | 10:01:10 | no     |
        | a       | Read | read     | 10:02:00 | 10:02:04 | no     |
        | a       | Read | read     | 10:02:01 | 10:02:03 | -      |
      And these request facts:
        | session | start    | end      |
        | a       | 10:00:10 | 10:00:20 |
        | a       | 10:01:10 | 10:01:20 |
      When the last "24h" are reported
      Then these metrics are reported:
        | metric               | value  | mean | max | coverage |
        | tools.count          | 4      |      |     |          |
        | tools.per_request    | 2      |      |     |          |
        | tools.failure_rate   | 0.3333 |      |     | 0.75     |
        | tools.retry_rate     | 1      |      |     |          |
        | tools.parallel_share | 0.25   |      |     |          |
        | tools.latency        |        | 6.5  | 10  |          |
      And the table "tools_category" has:
        | Kind | Calls | Failure rate | Median (s) |
        | test | 2     | 0.5          | 10         |
        | read | 2     | 0            | 2          |

  Rule: A task is everything one request of the user set off

    Scenario: A task spans its sub-agents
      Given these session facts:
        | key   | parent |
        | main  | -      |
        | child | main   |
        | other | -      |
      And these request facts:
        | session | start | end   | output |
        | main    | 10:00 | 10:10 | 10     |
        | child   | 10:05 | 10:20 | 20     |
        | other   | 11:00 | 11:10 | 5      |
      And these touch facts:
        | session | file             | changed |
        | main    | aaaaaaaaaaaaaaaa | yes     |
        | child   | aaaaaaaaaaaaaaaa | yes     |
        | child   | bbbbbbbbbbbbbbbb | yes     |
        | child   | cccccccccccccccc | no      |
      When the last "24h" are reported
      Then these metrics are reported:
        | metric             | value | mean | max    | count | coverage |
        | tasks.count        | 2     |      |        |       |          |
        | task.requests      |       | 1.5  | 2      | 2     |          |
        | task.subagents     |       |      | 1      | 2     |          |
        | task.files_changed |       |      | 2      | 1     | 0.5      |
        | task.files_read    |       |      | 1      | 1     | 0.5      |
        | task.active        |       |      | 0.3333 | 2     |          |

    Scenario: A task that is still going on is not completed
      Given these turn facts:
        | thread | requested | started | status    |
        | t3:t1  | 10:00     | 10:00   | completed |
        | t3:t2  | 10:00     | 10:00   | completed |
        | t3:t2  | 11:00     | 11:00   | running   |
      And these request facts:
        | session | start | end   |
        | a       | 10:00 | 10:10 |
      When the last "24h" are reported
      Then these metrics are reported:
        | metric          | value |
        | tasks.completed | 1     |

    Scenario: Outcomes of pull requests
      Given these pull facts:
        | key | state  | created | merged | files | added | removed | checks  |
        | p1  | merged | 08:00   | 10:00  | 4     | 10    | 2       | passing |
        | p2  | merged | 08:00   | 09:00  | 2     | 5     | 0       | failing |
        | p3  | open   | 08:00   | -      | -     | -     | -       | pending |
      And these request facts:
        | session | start | end   |
        | a       | 10:00 | 10:10 |
      When the last "24h" are reported
      Then these metrics are reported:
        | metric       | value | mean | coverage |
        | pulls.merged | 2     |      |          |
        | ci.pass_rate | 0.5   |      | 0.6667   |
        | pull.files   |       | 3    | 1        |
        | pull.lines   |       | 8.5  | 1        |
        | pull.hours   |       | 1.5  | 1        |

  Rule: A machine's load is weighed by time and set beside its work

    Scenario: A coarse sample is used only before the finer ones begin
      Given these request facts:
        | session | start | end   |
        | a       | 10:00 | 10:10 |
      And these sample facts:
        | machine    | at    | span  | cpu |
        | worker-one | 08:00 | 28800 | 10  |
        | worker-one | 16:00 | 28800 | 90  |
        | worker-one | 08:01 | 60    | 50  |
        | worker-one | 08:02 | 60    | 70  |
      When the last "24h" are reported
      Then the table "machine_resources" has:
        | Machine    | Resource | Mean    | Max | Samples |
        | worker-one | CPU      | 10.2075 | 70  | 3       |

    Scenario: A machine without samples is shown as unknown
      Given these request facts:
        | session | start | end   |
        | a       | 10:00 | 10:10 |
      When the last "24h" are reported
      Then the metric "machine.worker-one.cpu" is unavailable
      And the table "machine_resources" is empty

    Scenario: Several builds on one machine at once
      Given these tool facts:
        | session | category | start | end   |
        | a       | build    | 10:00 | 10:20 |
        | b       | test     | 10:10 | 10:20 |
      And these request facts:
        | session | start | end   |
        | a       | 09:59 | 10:00 |
      When the last "24h" are reported
      Then the table "machine_builds" has:
        | Machine    | Hours with any | Share of it with several | Max |
        | worker-one | 0.3333         | 0.5                      | 2   |

  Rule: Costs are estimates at list price, never what was paid

    Background:
      Given these rate facts:
        | key     | input | output | cached | cacheWrite | tier   | tierInput | tierOutput | tierCached |
        | a-model | 10    | 50     | 1      | 12         | 200000 | 20        | 80         | 2          |

    Scenario: Each kind of token has its price, and a long context its own
      Given these request facts:
        | session | model   | start | end   | uncached | cached  | cacheWrite | output | context |
        | a       | a-model | 10:00 | 10:01 | 100000   | 50000   | 10000      | 10000  | 160000  |
        | b       | a-model | 10:00 | 10:01 | 100000   | 200000  | 0          | 10000  | 300000  |
      When the last "24h" are reported
      Then these metrics are reported:
        | metric    | value | basis     | coverage |
        | cost.list | 4.87  | estimated | 1        |

    Scenario: A variant is priced as its model, an unknown model not at all
      Given these request facts:
        | session | model        | start | end   | uncached |
        | a       | a-model-high | 10:00 | 10:01 | 100000   |
        | b       | z-model      | 10:00 | 10:01 | 300000   |
      When the last "24h" are reported
      Then these metrics are reported:
        | metric    | value | coverage |
        | cost.list | 1     | 0.25     |
      And the table "cost_model" has:
        | Model        | Cost (USD) |
        | a-model-high | 1          |
        | z-model      | -          |

    Scenario: A merged pull request costs the whole task that led to it
      Given these session facts:
        | key   | parent |
        | main  | -      |
        | child | main   |
      And these request facts:
        | session | model   | start | end   | uncached |
        | main    | a-model | 09:00 | 09:01 | 100000   |
        | child   | a-model | 09:00 | 09:01 | 100000   |
        | other   | a-model | 09:00 | 09:01 | 200000   |
      And these pull facts:
        | key | state  | merged |
        | p1  | merged | 10:00  |
      And these pullLink facts:
        | pull | owner |
        | p1   | main  |
      When the last "24h" are reported
      Then these metrics are reported:
        | metric        | value |
        | cost.pull     | 2     |
        | cost.pull.all | 4     |
      And the metric "cost.subscriptions" is unavailable
      And the table "payback" is empty

    Scenario: Refusals that overlap block an account once
      Given these fault facts:
        | at    | until |
        | 10:00 | 12:00 |
        | 11:00 | 13:00 |
        | 14:00 | -     |
      And these request facts:
        | session | start | end   |
        | a       | 10:00 | 10:10 |
      When the last "24h" are reported
      Then these metrics are reported:
        | metric         | value | coverage |
        | limits.count   | 3     |          |
        | limits.blocked | 3     | 0.6667   |

    Scenario: Payback needs prices, which the assumptions give
      Given these request facts:
        | session | start | end   |
        | a       | 10:00 | 10:10 |
      And these assumptions:
        """
        {
          "monthlySubscriptionUsd": 500, "electricityUsdPerKwh": 0.2, "powerDutyCycle": 0.5, "servedShares": [0.5, 0.1],
          "hardware": [{"name": "A card", "memoryGiB": 32, "usableShare": 1, "watts": 1000, "priceUsd": 3540.8}]
        }
        """
      When the last "24h" are reported
      Then the table "payback" has:
        | Hardware | Share of work served | Electricity (USD/month) | Months against subscriptions |
        | A card   | 0.5                  | 72.96                   | 20                           |
        | A card   | 0.1                  | 72.96                   | -                            |

  Rule: Waiting for the disk is traced to what was short

    Scenario: Memory pressure at the same time points to memory
      Given these session facts:
        | key | source |
        | a   | claude |
      And these request facts:
        | session | start | end   |
        | a       | 10:00 | 11:00 |
      And these sample facts:
        | at    | source  | span | ioPressure | memoryPressure |
        | 10:10 | sysstat | 600  | 90         | 70             |
        | 10:20 | sysstat | 600  | 60         | 40             |
        | 12:00 | sysstat | 600  | 1          | 0              |
      And these sample facts of "worker-two":
        | key | machine    | at    | source  | span | ioPressure | memoryPressure |
        | x   | worker-two | 10:10 | sysstat | 600  | 50         | 0              |
      When the last "24h" are reported
      Then the table "machine_io" has:
        | Machine    | Hours at 30% or more | Highest (%) | Active agents then | Points to                                       |
        | worker-one | 0.3333               | 90          | 1                  | short memory: files are dropped and read again |
        | worker-two | 0.1667               | 50          | 0                  | reads, with memory to spare                     |
