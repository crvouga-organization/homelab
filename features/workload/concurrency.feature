Feature: Concurrency is what overlapped, not what existed
  How many agents and requests ran at once decides how much a local service
  must carry. It is computed from when each began and ended, and weighted by
  how long each number held.

  Rule: Overlap is counted instant by instant

    Scenario: Requests that overlap for half the time
      Given these request facts:
        | session | start    | end      |
        | a       | 00:00    | 12:00    |
        | b       | 06:00    | 18:00    |
      When the last "24h" are reported
      Then these metrics are reported:
        | metric                     | mean | median | p95 | max |
        | requests.simultaneous      |      |        | 2   | 2   |

    Scenario: What ends when another begins does not overlap it
      Given these request facts:
        | session | start | end   |
        | a       | 10:00 | 10:05 |
        | b       | 10:05 | 10:10 |
      When the last "24h" are reported
      Then these metrics are reported:
        | metric                     | max | count  |
        | requests.simultaneous.busy | 1   | 600000 |

    Scenario: The highest hour is a mean, not a moment
      Given these request facts:
        | session | start | end   |
        | a       | 10:00 | 10:30 |
        | b       | 10:00 | 10:30 |
      When the last "24h" are reported
      Then these metrics are reported:
        | metric                             | value |
        | requests.simultaneous.sustained5m  | 2     |
        | requests.simultaneous.sustained60m | 1     |

    Scenario: For any schedule the numbers are those of a plain count
      Then for 200 made-up schedules the concurrency at every instant is a plain count

  Rule: An agent is at work while it thinks or runs a tool

    Scenario: A short pause does not end a spell, a long one does
      Given these request facts:
        | session | start    | end      |
        | a       | 10:00:00 | 10:01:00 |
        | a       | 10:02:30 | 10:03:00 |
        | a       | 10:10:00 | 10:11:00 |
      When the last "24h" are reported
      Then these metrics are reported:
        | metric          | count  | max |
        | agents.all.busy | 240000 | 1   |

    Scenario: Waiting for a clock or for another agent is not work
      Given these request facts:
        | session | start | end   |
        | a       | 10:00 | 10:01 |
      And these tool facts:
        | session | category | start | end   |
        | a       | wait     | 10:01 | 10:20 |
        | a       | delegate | 10:01 | 10:20 |
        | a       | test     | 10:01 | 10:06 |
      When the last "24h" are reported
      Then these metrics are reported:
        | metric          | count  |
        | agents.all.busy | 360000 |

    Scenario: The share of its work an agent spends in inference
      Given these request facts:
        | session | start | end   |
        | a       | 10:00 | 10:01 |
      And these tool facts:
        | session | start | end   |
        | a       | 10:01 | 10:04 |
      When the last "24h" are reported
      Then these metrics are reported:
        | metric         | mean |
        | duty.inference | 0.25 |

  Rule: Sub-agents are told from the agents that started them

    Background:
      Given these session facts:
        | key    | parent | parentTool | subagent |
        | main   | -      | -          | no       |
        | child  | main   | -          | yes      |
        | nested | main   | tool-0     | yes      |
      And these request facts:
        | session | start | end   |
        | main    | 10:00 | 10:10 |
        | child   | 10:02 | 10:08 |
        | nested  | 10:04 | 10:06 |

    Scenario: A nested agent's parent is the one whose tool call started it
      Given these tool facts:
        | session | category | start | end   |
        | child   | delegate | 10:04 | 10:06 |
      When the last "24h" are reported
      Then these metrics are reported:
        | metric           | max | mean | value |
        | agents.root      | 1   |      |       |
        | agents.sub       | 2   |      |       |
        | agents.all       | 3   |      |       |
        | delegation.depth | 2   | 1    |       |
        | fanout.children  | 1   | 1    |       |
        | tasks.count      |     |      | 1     |

    Scenario: Two agents of one parent are its fan-out
      Given these thread facts:
        | key   | parent | relation |
        | t3:t1 | -      | -        |
        | t3:t2 | t3:t1  | subagent |
        | t3:t3 | t3:t1  | subagent |
        | t3:t4 | t3:t1  | fork     |
      And these link facts:
        | session | thread |
        | one     | t3:t1  |
        | two     | t3:t2  |
        | three   | t3:t3  |
        | four    | t3:t4  |
      And these session facts of "worker-two":
        | key   |
        | one   |
        | two   |
        | three |
        | four  |
      And these request facts of "worker-two":
        | key | session | start | end   |
        | r1  | one     | 12:00 | 12:10 |
        | r2  | two     | 12:01 | 12:05 |
        | r3  | three   | 12:02 | 12:06 |
        | r4  | four    | 12:03 | 12:07 |
      When the last "24h" are reported
      Then these metrics are reported:
        | metric              | max |
        | fanout.children     | 2   |
        | fanout.simultaneous | 2   |
        | agents.root         | 2   |

    Scenario: Agents that name each other as parent end the search
      Given these session facts:
        | key | parent |
        | x   | y      |
        | y   | x      |
      And these request facts of "worker-two":
        | key | session | start | end   |
        | r8  | x       | 12:00 | 12:10 |
      When the last "24h" are reported
      Then these metrics are reported:
        | metric      | value |
        | tasks.count | 2     |

  Rule: A time that is not known well is left out and counted

    Scenario: A request without a start has tokens and no concurrency
      Given these request facts:
        | session | start | startBasis | end   | output |
        | a       | 10:00 | observed   | 10:10 | 100    |
        | b       | -     | -          | 10:10 | 100    |
      When the last "24h" are reported
      Then these metrics are reported:
        | metric                | max | coverage | value |
        | requests.simultaneous | 1   | 0.5      |       |
        | volume.output         |     |          | 200   |

    Scenario Outline: A <basis> request of <length> minutes <counts>
      Given these request facts:
        | session | start | startBasis | end   |
        | a       | 10:00 | <basis>    | <end> |
        | b       | 10:00 | observed   | 10:01 |
      When the last "24h" are reported
      Then these metrics are reported:
        | metric                | coverage   |
        | requests.simultaneous | <coverage> |

      Examples:
        | basis    | length | end   | coverage | counts        |
        | derived  | 9      | 10:09 | 1        | counts        |
        | derived  | 11     | 10:11 | 0.5      | is left out   |
        | observed | 11     | 10:11 | 1        | counts        |

    Scenario: Antigravity's tool ends that were written long afterwards are unknown
      Given these request facts:
        | session | source      | start | end   |
        | a       | antigravity | 10:00 | 10:01 |
      And these tool facts:
        | session | source      | start | end   |
        | a       | antigravity | 10:01 | 10:02 |
        | a       | antigravity | 10:01 | 16:00 |
      When the last "24h" are reported
      Then these metrics are reported:
        | metric        | coverage | max |
        | tools.latency | 0.5      | 60  |

  Rule: Waiting is told from working

    Scenario: The pause between two requests of a session, and the wait of a turn
      Given these request facts:
        | session | start    | end      |
        | a       | 10:00:00 | 10:00:10 |
        | a       | 10:00:40 | 10:00:50 |
      And these turn facts:
        | thread | requested | started  |
        | t3:t1  | 10:00:00  | 10:00:07 |
        | t3:t1  | 10:01:00  | -        |
      When the last "24h" are reported
      Then these metrics are reported:
        | metric                | mean | count |
        | idle.between_requests | 30   | 1     |
        | queue.turn            | 7    | 1     |
      And the metric "queue.provider" is unavailable
