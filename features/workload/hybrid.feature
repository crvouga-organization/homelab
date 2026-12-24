Feature: One local GPU works with the cloud behind it
  A GPU need not carry all of the work to be worth its price. Whole sessions
  stay where their prefix is, and what the GPU cannot take in time goes to
  the cloud. What that saves is counted in whole subscriptions.

  Rule: A session stays local as long as the GPU keeps up

    Background:
      # Reads 1,000 tokens a second, writes 10 for each reply.
      Given replicas that:
        | hold tokens | 100000             |
        | read        | 1: 1000            |
        | write       | 1: 10, 10: 100     |

    Scenario: A session that fits is local from end to end
      Given a gate that:
        | lets in at once | 1 |
      And this work:
        | session | at | delay | prompt | output | recorded |
        | 1       | 0  | -     | 1000   | 10     | 1        |
        | 1       | 3  | 1     | 2000   | 10     | 1        |
      When 1 GPU with the cloud behind carries it
      Then the requests went:
        | session | at | went  | cold |
        | 1       | 0  | local | no   |
        | 1       | 3  | local | no   |
      And of the local requests:
        | hitRate   | 0.33333 |
        | localPace | 2       |
        | queue.max | 0       |

    Scenario: What finds no place goes to the cloud and stays there with its session
      Given a gate that:
        | lets in at once | 1 |
      And this work:
        | session | at | delay | prompt | output | recorded |
        | 1       | 0  | -     | 1000   | 100    | 1        |
        | 2       | 1  | -     | 1000   | 10     | 1        |
        | 2       | 20 | 18    | 1000   | 10     | 1        |
        | 2       | 900 | 879  | 1000   | 10     | 1        |
      When 1 GPU with the cloud behind carries it
      Then the requests went:
        | session | at  | went             | cold |
        | 1       | 0   | local            | no   |
        | 2       | 1   | no place in time | no   |
        | 2       | 20  | no place in time | no   |
        | 2       | 900 | local            | no   |

    Scenario Outline: A request waits <patience> seconds for a place at most
      Given a gate that:
        | lets in at once | 1          |
        | lets wait (s)   | <patience> |
      And this work:
        | session | at | delay | prompt | output | recorded |
        | 1       | 0  | -     | 1000   | 100    | 1        |
        | 2       | 1  | -     | 1000   | 10     | 1        |
      When 1 GPU with the cloud behind carries it
      Then the requests went:
        | session | at | went   | cold |
        | 1       | 0  | local  | no   |
        | 2       | 1  | <went> | no   |

      Examples:
        | patience | went             |
        | 9        | no place in time |
        | 11       | local            |

    Scenario: A session that leaves takes no prefix with it
      Given a gate that:
        | lets in at once | 1 |
      And this work:
        | session | at | delay | prompt | output | recorded |
        | 1       | 0  | -     | 1000   | 10     | 1        |
        | 2       | 3  | -     | 1000   | 100    | 1        |
        | 1       | 4  | 2     | 2000   | 10     | 1        |
      When 1 GPU with the cloud behind carries it
      Then the requests went:
        | session | at | went             | cold |
        | 1       | 0  | local            | no   |
        | 2       | 3  | local            | no   |
        | 1       | 4  | no place in time | yes  |

    Scenario Outline: The cloud takes what is <reason>
      Given a gate that:
        | lets read (s)        | 60           |
        | commits of the cache | <commitment> |
      And this work:
        | session | at | delay | prompt   | output | recorded |
        | 1       | 0  | -     | 20000    | 10     | 1        |
        | 2       | 50 | -     | <prompt> | 10     | 1        |
      When 1 GPU with the cloud behind carries it
      Then the requests went:
        | session | at | went     | cold |
        | 1       | 0  | local    | no   |
        | 2       | 50 | <reason> | no   |

      Examples:
        | reason                  | prompt | commitment |
        | context too long        | 95000  | 1          |
        | prompt too slow to read | 70000  | 1          |
        | cache spoken for        | 20000  | 0.3        |

    Scenario: A second GPU takes what the first has no place for
      Given a gate that:
        | lets in at once | 1 |
      And this work:
        | session | at | delay | prompt | output | recorded |
        | 1       | 0  | -     | 1000   | 100    | 1        |
        | 2       | 1  | -     | 1000   | 10     | 1        |
      When 2 GPUs with the cloud behind carry it
      Then the requests went:
        | session | at | went  | cold |
        | 1       | 0  | local | no   |
        | 2       | 1  | local | no   |

    Scenario: Trust in the model decides who may go local, apart from room
      Given a gate that:
        | lets in at once | 8 |
      And this work:
        | session | at | delay | prompt | output | recorded |
        | 1       | 0  | -     | 1000   | 10     | 1        |
        | 2       | 1  | -     | 1000   | 10     | 1        |
      When 1 GPU carries it, trusted with session 2 alone
      Then the requests went:
        | session | at | went         | cold |
        | 1       | 0  | not eligible | no   |
        | 2       | 1  | local        | no   |

    Scenario: Replies are written slower with a long context
      # 10 tokens at 0.1 s, and 10,000 tokens of context at 0.00001 s each.
      Given replicas that:
        | take besides for each token of context | 0.00001 |
      And a gate that:
        | lets in at once | 1 |
      And this work:
        | session | at | delay | prompt | output | recorded |
        | 1       | 0  | -     | 10000  | 10     | 1        |
      When 1 GPU with the cloud behind carries it
      Then of the local requests:
        | firstToken.max | 10 |
        | localPace      | 12 |

    Scenario: For any work
      Then for 100 made-up workloads every request goes somewhere and nothing waits longer than allowed

  Rule: A subscription is given up as a whole or not at all

    Background:
      Given these assumptions:
        """
        {"subscriptions": [
          {"name": "One", "monthlyUsd": 200, "count": 2, "source": "claude", "weeklyListUsd": 1000},
          {"name": "Two", "monthlyUsd": 100, "count": 1, "source": "codex", "weeklyListUsd": 1000},
          {"name": "Three", "monthlyUsd": 50, "count": 1, "source": "grok"}
        ]}
        """

    Scenario Outline: A week of <week> dollars
      Then a dearest week of <week> dollars with 0.25 headroom needs:
        | provider | kept   | short   | saved (USD) |
        | claude   | <kept> | <short> | <saved>     |

      Examples:
        | week | kept | short | saved |
        | 1600 | 2    | 0     | 0     |
        | 1000 | 2    | 0     | 0     |
        | 800  | 1    | 0     | 200   |
        | 2000 | 2    | 1     | 0     |

    Scenario: Without its limit nothing is said about an account
      Then a dearest week of 800 dollars with 0.25 headroom needs:
        | provider | kept | short | saved (USD) |
        | codex    | 1    | 0     | 0           |
        | grok     | -    | -     | -           |
        | all      | -    | -     | -           |

    Scenario: The dearest seven days on end count, not a calendar week
      Then days that cost "1 1 1 9 9 9 9 9 9 9 1" have a dearest week of 63

  Rule: The report keeps capacity, trust and money apart

    Background:
      Given the file ".claude/projects/p/one.jsonl" on "worker-one":
        """
        {"type":"user","timestamp":"2026-01-10T10:00:00Z","message":{"content":"hello"}}
        {"type":"assistant","timestamp":"2026-01-10T10:00:04Z","message":{"id":"m1","model":"a-model","usage":{"input_tokens":1000,"output_tokens":5},"content":[]}}
        """
      And "worker-one" was ingested

    Scenario: It is a report of its own
      When the operator runs "homelab workload --hybrid --window 24h"
      Then it exits with 0
      And it prints "One RTX PRO 6000 Blackwell Workstation at 50% of the published speed: 100% of all requests in the window are local"
      And it prints "The money figures are unknown until prices, electricity and the limits of the subscriptions are given."
      And it wrote, for this user alone:
        | data/reports/24h/hybrid.md                  |
        | data/reports/24h/hybrid.json                |
        | data/reports/24h/csv/hybrid_replacement.csv |
        | data/reports/24h/csv/hybrid_money.csv       |

    Scenario: Without a known speed there is none
      Given an assumptions file with:
        """
        {"published": []}
        """
      When the operator runs "homelab workload --hybrid --window 24h --assumptions DIR/assumptions.json"
      Then it exits with 1
      And it prints "no speed is known for the hardware and model of hybrid"
