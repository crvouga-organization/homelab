Feature: A load test has the shape of the real work and none of its content
  Whether a GPU is fast enough only a measurement tells. The recorded
  requests become a load test with their timing, sizes and dependencies, and
  prompts made up as it runs.

  Rule: What is exported is timing and size

    Background:
      Given these session facts:
        | key         | parent      | project       |
        | the-session | -           | secret-client |
        | the-child   | the-session | secret-client |
      And these request facts:
        | session     | start    | end      | context | cached | output |
        | the-session | 10:00:00 | 10:00:10 | 1000    | 0      | 50     |
        | the-session | 10:00:12 | 10:00:20 | 1500    | 1000   | 60     |
        | the-child   | 10:00:15 | 10:00:18 | 300     | 0      | 5      |
        | the-session | 10:00:30 | 10:00:40 | 400     | 0      | 70     |
        | the-child   | -        | 10:00:50 | 300     | 0      | 5      |

    Scenario: Requests keep their order, delays and prefixes
      When the "burst" benchmark of the last "24h" is exported
      Then it has these requests:
        | session | parent | at    | delay | prompt | cached | epoch | output |
        | 0       | -      | 0     | -     | 1000   | 0      | 0     | 50     |
        | 0       | -      | 12000 | 2000  | 1500   | 1000   | 0     | 60     |
        | 1       | 0      | 15000 | -     | 300    | 0      | 0     | 5      |
        | 0       | -      | 30000 | 10000 | 400    | 0      | 1     | 70     |
      And it left out 1 request
      And it names neither "the-session" nor "secret-client"

    Scenario Outline: "<profile>" is the hour with <load>
      Given these request facts of "worker-two":
        | key | session | start | end   | context | output |
        | s1  | x       | 14:00 | 14:20 | 111     | 1      |
        | s2  | x       | 16:00 | 16:50 | 222     | 1      |
      When the "<profile>" benchmark of the last "24h" is exported
      Then it has these requests:
        | session | prompt   |
        | 0       | <prompt> |

      Examples:
        | profile   | load                  | prompt |
        | normal    | the median load       | 111    |
        | sustained | the highest load      | 222    |

    Scenario: The window is stretches of every load, one after another
      Given these request facts of "worker-two":
        | key | session | start | end   | context | cached | output |
        | s1  | x       | 14:00 | 14:03 | 111     | 0      | 1      |
        | s2  | x       | 16:00 | 16:06 | 222     | 100    | 1      |
      When the "window" benchmark of the last "24h" is exported
      Then it has these requests:
        | stage | session | prompt | warm |
        | 0     | 0       | 1000   | 0    |
        | 0     | 0       | 1500   | 0    |
        | 0     | 1       | 300    | 0    |
        | 0     | 0       | 400    | 0    |
        | 1     | 2       | 111    | 0    |
        | 2     | 3       | 222    | 100  |

  Rule: A prefix is shared with whom it was shared

    Scenario: Forks, common instructions, compactions and expired caches
      # The fork begins with what its parent had read, "q" and "r" with the
      # instructions of their client. "p" is compacted. "q" comes back after
      # the hosted cache let go of it: its prompt is still the same.
      Given these session facts:
        | key  | parent |
        | p    | -      |
        | fork | p      |
        | q    | -      |
        | r    | -      |
      And these request facts:
        | session | start    | end      | context | cached | output |
        | p       | 10:00:00 | 10:00:10 | 1000    | 0      | 50     |
        | fork    | 10:00:20 | 10:00:30 | 1200    | 900    | 50     |
        | q       | 10:00:40 | 10:00:50 | 500     | 400    | 50     |
        | r       | 10:01:00 | 10:01:10 | 500     | 300    | 50     |
        | p       | 10:02:00 | 10:02:10 | 600     | 100    | 50     |
        | q       | 10:20:00 | 10:20:10 | 800     | 0      | 50     |
      When the "sustained" benchmark of the last "24h" is exported
      Then it has these requests:
        | session | parent | prompt | epoch | base       |
        | 0       | -      | 1000   | 0     | -          |
        | 1       | 0      | 1200   | 0     | s0.0 + 900 |
        | 2       | -      | 500    | 0     | f0 + 400   |
        | 3       | -      | 500    | 0     | f0 + 300   |
        | 0       | -      | 600    | 1     | f0 + 100   |
        | 2       | -      | 800    | 0     | -          |

    Scenario: One of several replicas gets whole tasks
      Given these session facts:
        | key  | parent |
        | p    | -      |
        | fork | p      |
        | q    | -      |
      And these request facts:
        | session | start    | end      | context | output |
        | p       | 10:00:00 | 10:00:10 | 1000    | 50     |
        | q       | 10:00:05 | 10:00:10 | 1500    | 50     |
        | fork    | 10:00:20 | 10:00:30 | 1200    | 50     |
      When the "burst" benchmark of the last "24h" is exported
      Then one of 2 replicas gets the sessions "0 2"

  Rule: Without any request there is no load test

    Scenario: An empty window
      When the "normal" benchmark of the last "24h" is exported
      Then there is no such benchmark

  Rule: Prompts are made up, and share prefixes as the recorded ones did

    Scenario: A longer prompt of a session begins with its shorter one
      Given the made-up prompts of:
        | session | epoch | tokens |
        | 0       | 0     | 100    |
        | 0       | 0     | 150    |
        | 0       | 1     | 100    |
        | 1       | 0     | 100    |
      Then prompt 2 begins with all of prompt 1
      And prompts 1 and 3 differ within their first 10 words
      And prompts 1 and 4 differ within their first 10 words

    Scenario: Prompts share exactly what the recorded ones shared
      Given the made-up prompts of:
        | session | epoch | tokens | begins with |
        | 0       | 0     | 100    | f0 + 40     |
        | 1       | 0     | 100    | f0 + 60     |
        | 2       | 0     | 200    | s0.0 + 80   |
      Then prompts 1 and 2 share exactly their first 40 words
      And prompts 1 and 3 share exactly their first 80 words

    Scenario: Prompts are as long as the model under test counts
      Given the endpoint counts 1.25 tokens a word and 7 for its template
      When its words are counted
      Then 0.8 words make a token

  Rule: A run stays within its limits

    Background:
      Given these request facts:
        | session | start    | end      | context | output |
        | a       | 10:00:00 | 10:00:01 | 10      | 5      |
        | b       | 10:00:00 | 10:00:01 | 20      | 5      |
        | c       | 10:00:00 | 10:00:01 | 30      | 5      |
        | a       | 10:00:03 | 10:00:04 | 40      | 5      |
      And the "burst" benchmark of the last "24h" is exported

    Scenario: An agent asks again once it was answered and its tools have run
      When it is sent to "http://127.0.0.1:8000/v1" with:
        | concurrency | 10  |
        | rate        | 100 |
      Then they began at these seconds: "0 0 0 3"
      And at most 3 requests ran at once
      And the run reports:
        | sent    | 4 |
        | failed  | 0 |
        | skipped | 0 |
        | seconds | 4 |

    Scenario: No more run at once than allowed
      When it is sent to "http://127.0.0.1:8000/v1" with:
        | concurrency | 1   |
        | rate        | 100 |
      Then they began at these seconds: "0 1 2 3"
      And at most 1 request ran at once

    Scenario: No more begin in a minute than allowed
      When it is sent to "http://127.0.0.1:8000/v1" with:
        | concurrency | 10 |
        | rate        | 2  |
      Then they began at these seconds: "0 0 60 60"

    Scenario: Requests the endpoint cannot take, or beyond the number asked for, are skipped
      When it is sent to "http://127.0.0.1:8000/v1" with:
        | concurrency | 10  |
        | rate        | 100 |
        | context     | 30  |
        | requests    | 1   |
      Then the endpoint got 1 request
      And the run reports:
        | sent    | 1 |
        | skipped | 3 |

    Scenario: The engine's own counts are read before and after
      Given the engine says of itself:
        | metric                              | before | after |
        | vllm:request_queue_time_seconds_sum   | 10   | 16    |
        | vllm:request_queue_time_seconds_count | 5    | 8     |
        | vllm:prefix_cache_queries_total       | 100  | 300   |
        | vllm:prefix_cache_hits_total          | 50   | 200   |
        | vllm:num_requests_waiting             | 0    | 2     |
        | vllm:kv_cache_usage_perc              | 0.25 | 0.5   |
      When it is sent to "http://127.0.0.1:8000/v1" with:
        | concurrency | 10  |
        | rate        | 100 |
      Then the run reports:
        | engineQueue       | 2    |
        | engineReuse       | 0.75 |
        | mostWaiting       | 2    |
        | cacheUse          | 0.5  |
        | memoryGiB         | -    |
        | firstToken.median | 1    |

    Scenario: Waiting for a place is part of the time to the first token
      When it is sent to "http://127.0.0.1:8000/v1" with:
        | concurrency | 1   |
        | rate        | 100 |
      Then the run reports:
        | held.max       | 2 |
        | firstToken.max | 3 |

  Rule: A sweep measures every length at every number of requests

    Scenario: What does not fit is not run, and says why
      Given the engine says of itself:
        | metric                     | before | after |
        | sglang:max_total_num_tokens | 100000 | 0    |
      When "http://127.0.0.1:8000/v1" is swept with:
        | concurrency | 2     |
        | context     | 65536 |
      Then the sweep ran these cells:
        | K    | at once | outcome                        |
        | 32   | 1       | ran                            |
        | 32   | 2       | ran                            |
        | 64   | 1       | ran                            |
        | 64   | 2       | more than the KV cache holds   |
        | 128  | 1       | longer than the endpoint takes |
        | 128  | 2       | longer than the endpoint takes |
        | 256  | 1       | longer than the endpoint takes |
        | 256  | 2       | longer than the endpoint takes |
        | 512  | 1       | longer than the endpoint takes |
        | 512  | 2       | longer than the endpoint takes |
        | 1024 | 1       | longer than the endpoint takes |
        | 1024 | 2       | longer than the endpoint takes |

    Scenario: Each prompt comes cold, then a tool's answer longer
      When "http://127.0.0.1:8000/v1" is swept with:
        | concurrency | 1     |
        | context     | 65536 |
      Then the endpoint got 4 requests
      And each prompt was sent twice, the second time 1024 tokens longer

  Rule: Nothing is sent outside this network unless that was asked for

    Background:
      Given these request facts:
        | session | start    | end      | context | output |
        | a       | 10:00:00 | 10:00:01 | 10      | 5      |
      And the "burst" benchmark of the last "24h" is exported

    Scenario Outline: "<endpoint>" is refused
      When it is sent to "<endpoint>" with:
        | concurrency | 1  |
        | rate        | 10 |
      Then it is refused with "<code>"
      And the endpoint got 0 requests

      Examples:
        | endpoint                        | code                       |
        | https://api.example.com/v1      | WORKLOAD_ENDPOINT_EXTERNAL |
        | http://8.8.8.8/v1               | WORKLOAD_ENDPOINT_EXTERNAL |
        | http://172.32.0.1/v1            | WORKLOAD_ENDPOINT_EXTERNAL |
        | http://localhost.example.com/v1 | WORKLOAD_ENDPOINT_EXTERNAL |
        | http://[2001:db8::1]/v1         | WORKLOAD_ENDPOINT_EXTERNAL |
        | http://user:pass@127.0.0.1/v1   | WORKLOAD_ENDPOINT_INVALID  |
        | ftp://127.0.0.1/v1              | WORKLOAD_ENDPOINT_INVALID  |

    Scenario Outline: "<endpoint>" is on this network
      When it is sent to "<endpoint>" with:
        | concurrency | 1  |
        | rate        | 10 |
      Then the endpoint got 1 request

      Examples:
        | endpoint                          |
        | http://localhost:8000/v1          |
        | http://192.168.1.4:8000/v1        |
        | http://100.100.1.1:8000/v1        |
        | http://[::1]:8000/v1              |
        | https://gpu.example.ts.net/v1     |

    Scenario: An external endpoint is used only when it is allowed by name
      When it is sent to "https://api.example.com/v1" with:
        | concurrency    | 1   |
        | rate           | 10  |
        | allow external | yes |
      Then the endpoint got 1 request
