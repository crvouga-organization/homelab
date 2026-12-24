Feature: What agents did is read from their clients' own histories
  Every client keeps a history of its own, in a format of its own. The
  profiler reads them where they are, changes none of them, and keeps counts
  and instants: what was said, run or written stays where it was.

  Rule: A Claude request is one message, however many lines it takes

    Scenario: The blocks of a message are one request with one usage
      Given the file ".claude/projects/p/one.jsonl" on "worker-one":
        """
        {"type":"user","timestamp":"2026-01-10T10:00:00Z","cwd":"/home/someone/github.com/someone/app","message":{"content":"hello"}}
        {"type":"assistant","timestamp":"2026-01-10T10:00:04Z","message":{"id":"m1","model":"a-model","usage":{"input_tokens":10,"cache_read_input_tokens":900,"cache_creation_input_tokens":90,"output_tokens":5},"content":[{"type":"text","text":"a"}]}}
        {"type":"assistant","timestamp":"2026-01-10T10:00:06Z","message":{"id":"m1","model":"a-model","usage":{"input_tokens":10,"cache_read_input_tokens":900,"cache_creation_input_tokens":90,"output_tokens":40},"content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"bun test"}}]}}
        {"type":"user","timestamp":"2026-01-10T10:00:09Z","message":{"content":[{"type":"tool_result","tool_use_id":"t1","is_error":true}]}}
        """
      When "worker-one" is ingested
      Then the store holds these requests:
        | session    | start    | startBasis | end      | uncached | cached | cacheWrite | output | context |
        | claude:one | 10:00:00 | derived    | 10:00:06 | 10       | 900    | 90         | 40     | 1000    |
      And the store holds these tools:
        | name | category | start    | end      | failed |
        | Bash | test     | 10:00:06 | 10:00:09 | 1      |
      And the store holds these sessions:
        | key        | project | started  | ended    |
        | claude:one | app     | 10:00:00 | 10:00:09 |

    Scenario: A recorded start is used instead of the input before
      Given the file ".claude/projects/p/one.jsonl" on "worker-one":
        """
        {"type":"user","timestamp":"2026-01-10T10:00:00Z","message":{"content":"hello"}}
        {"type":"api-request","id":"r1","timestamp":"2026-01-10T10:00:02Z"}
        {"type":"assistant","requestRef":"r1","timestamp":"2026-01-10T10:00:06Z","message":{"id":"m1","model":"a-model","usage":{"input_tokens":10,"output_tokens":40},"content":[]}}
        """
      When "worker-one" is ingested
      Then the store holds these requests:
        | start    | startBasis | end      |
        | 10:00:02 | observed   | 10:00:06 |

    Scenario: A compaction and a quota are kept with their sizes and reset
      Given the file ".claude/projects/p/one.jsonl" on "worker-one":
        """
        {"type":"system","subtype":"compact_boundary","uuid":"u1","timestamp":"2026-01-10T10:00:00Z","compactMetadata":{"preTokens":150000,"postTokens":20000,"durationMs":30000}}
        {"type":"assistant","isApiErrorMessage":true,"error":"rate_limit","uuid":"u2","quotaLimits":{"resetsAt":1768046400},"timestamp":"2026-01-10T10:00:06Z","message":{"id":"m1","model":"<synthetic>","content":[]}}
        """
      When "worker-one" is ingested
      Then the store holds these compactions:
        | at       | before | after | duration |
        | 10:00:00 | 150000 | 20000 | 30000    |
      And the store holds these faults:
        | at       | fault      | until    |
        | 10:00:06 | rate_limit | 12:00:00 |
      And the store holds 0 requests

    Scenario: A sub-agent's transcript names the session it belongs to
      Given the file ".claude/projects/p/one/subagents/agent-a.meta.json" on "worker-one":
        """
        {"toolUseId":"t1"}
        """
      And the file ".claude/projects/p/one/subagents/agent-a.jsonl" on "worker-one":
        """
        {"type":"user","timestamp":"2026-01-10T10:00:00Z","message":{"content":"look"}}
        """
      When "worker-one" is ingested
      Then the store holds these sessions:
        | key                | parent     | parentTool | subagent |
        | claude:one:agent-a | claude:one | claude:t1  | 1        |

  Rule: A Codex request is one step, never the running total

    Scenario: The size of a request is its own usage
      Given the file ".codex/sessions/2026/01/10/rollout-a.jsonl" on "worker-one":
        """
        {"timestamp":"2026-01-10T10:00:00Z","type":"session_meta","payload":{"id":"a","cwd":"/home/someone/app"}}
        {"timestamp":"2026-01-10T10:00:00Z","type":"turn_context","payload":{"model":"b-model"}}
        {"timestamp":"2026-01-10T10:00:01Z","type":"event_msg","payload":{"type":"user_message"}}
        {"timestamp":"2026-01-10T10:00:05Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":1100},"last_token_usage":{"input_tokens":1000,"cached_input_tokens":800,"output_tokens":100,"reasoning_output_tokens":60}}}}
        {"timestamp":"2026-01-10T10:00:05Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":1100},"last_token_usage":{"input_tokens":1000,"cached_input_tokens":800,"output_tokens":100,"reasoning_output_tokens":60}}}}
        {"timestamp":"2026-01-10T10:00:09Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":2350},"last_token_usage":{"input_tokens":1200,"cached_input_tokens":1000,"output_tokens":50}}}}
        """
      When "worker-one" is ingested
      Then the store holds 2 requests
      And the last "24h" are reported
      And these metrics are reported:
        | metric                    | count | mean | max  |
        | context.request           | 2     | 1100 | 1200 |
        | tokens.uncached.request   | 2     | 200  | 200  |
        | tokens.reasoning.request  | 1     | 60   | 60   |

    Scenario: A window seen full and the time to a turn's first token are kept
      Given the file ".codex/sessions/2026/01/10/rollout-a.jsonl" on "worker-one":
        """
        {"timestamp":"2026-01-10T10:00:00Z","type":"session_meta","payload":{"id":"a","cwd":"/home/someone/app"}}
        {"timestamp":"2026-01-10T10:00:05Z","type":"event_msg","payload":{"type":"token_count","rate_limits":{"primary":{"used_percent":100,"window_minutes":10080,"resets_at":1768046400}}}}
        {"timestamp":"2026-01-10T10:00:09Z","type":"event_msg","payload":{"type":"token_count","rate_limits":{"primary":{"used_percent":100,"window_minutes":10080,"resets_at":1768046405}}}}
        {"timestamp":"2026-01-10T10:00:10Z","type":"event_msg","payload":{"type":"task_complete","turn_id":"one","started_at":1768039200,"time_to_first_token_ms":1500}}
        """
      When "worker-one" is ingested
      Then the store holds these faults:
        | source | fault         | at       | until    |
        | codex  | limit_reached | 10:00:05 | 12:00:05 |
      And the store holds these turns:
        | source | firstTokenMs |
        | codex  | 1500         |
      And the last "24h" are reported
      And the table "limits_provider" has:
        | Provider | Usage windows seen full | Refusals in the client’s history |
        | codex    | 1                       | 0                                |
      And the store holds these limits:
        | source | share | windowMinutes |
        | codex  | 100   | 10080         |
        | codex  | 100   | 10080         |

    Scenario: A refused turn of T3 Code counts for the provider it was of
      Given T3 Code on "worker-one" has these rows in "orchestration_v2_projection_threads":
        | thread_id | payload_json |
        | t1        | {"id":"t1"}  |
      And T3 Code on "worker-one" has these rows in "orchestration_v2_projection_provider_threads":
        | provider_thread_id | thread_id | driver      | updated_at | payload_json |
        | p1                 | t1        | antigravity | 1          | {}           |
      And T3 Code on "worker-one" has these rows in "orchestration_v2_projection_turn_items":
        | turn_item_id | provider_thread_id | thread_id | type  | status | updated_at | payload_json                                                                                                  |
        | i1           | p1                 | t1        | error | failed | 1          | {"startedAt":"2026-01-10T10:00:00Z","threadId":"t1","failure":{"message":"quota reached. Resets in 1h30m0s."}} |
      When "worker-one" is ingested
      Then the last "24h" are reported
      And the table "limits_provider" has:
        | Provider    | Refused turns in T3 Code | Hours over a limit, at most |
        | antigravity | 1                        | 1.5                         |

  Rule: A Grok turn is tokens without requests, and requests without tokens

    Scenario: Streams give times and contexts, the turn gives the sums
      Given the file ".grok/sessions/%2Fhome%2Fsomeone%2Fapp/s1/updates.jsonl" on "worker-one":
        """
        {"params":{"_meta":{"agentTimestampMs":1768039202000,"streamStartMs":1768039200000,"totalTokens":5000},"update":{"sessionUpdate":"agent_message_chunk"}}}
        {"params":{"_meta":{"agentTimestampMs":1768039204000,"streamStartMs":1768039200000,"totalTokens":5050},"update":{"sessionUpdate":"agent_message_chunk"}}}
        {"params":{"_meta":{"agentTimestampMs":1768039205000},"update":{"sessionUpdate":"turn_completed","prompt_id":"p1","usage":{"inputTokens":9000,"cachedReadTokens":4000,"outputTokens":70,"modelCalls":2,"modelUsage":{"c-model":{}}}}}}
        """
      When "worker-one" is ingested
      Then the last "24h" are reported
      And these metrics are reported:
        | metric                | count | value | max  |
        | context.request       | 1     |       | 5000 |
        | volume.output         |       | 70    |      |
        | volume.uncached       |       | 5000  |      |
      And the metric "tokens.output.request" is unavailable

  Rule: Antigravity is read from T3 Code's cache of it

    Background:
      Given the file ".t3/userdata/usage-antigravity-cache-v1.json" on "worker-one":
        """
        {"version":3,"strings":["d-model","c1"],"databases":{"x":{"c":[[1768039205000,0,1,100,900,0,30,10,"r1",0,0,0,[]],[1768039215000,0,1,50,1000,0,20,0,"r2",0,0,0,[]]]}}}
        """

    Scenario: A request begins when the last input before it had arrived
      Given T3 Code on "worker-one" has these rows in "orchestration_v2_projection_provider_threads":
        | thread_id | driver      | updated_at           | payload_json                                                                       |
        | t1        | antigravity | 2026-01-10T10:01:00Z | {"driver":"antigravity","appThreadId":"t1","nativeThreadRef":{"nativeId":"c1"}}    |
      And T3 Code on "worker-one" has these rows in "orchestration_v2_projection_turn_items":
        | turn_item_id | thread_id | type              | status    | updated_at           |
        | i1           | t1        | user_message      | completed | 2026-01-10T10:00:00Z |
        | i2           | t1        | command_execution | completed | 2026-01-10T10:00:09Z |
      When "worker-one" is ingested
      Then the store holds these tools:
        | category | start    | end      |
        | shell    | 10:00:05 | 10:00:09 |
      And the last "24h" are reported
      And the table "coverage_requests" has:
        | Source      | Requests | Start derived | Start unknown |
        | antigravity | 2        | 1             | 0             |

    Scenario: Without T3's items the start stays unknown
      When "worker-one" is ingested
      Then the last "24h" are reported
      And the table "coverage_requests" has:
        | Source      | Requests | Start derived | Start unknown |
        | antigravity | 2        | 0             | 1             |
      And the metric "requests.simultaneous" is unavailable

    Scenario: A cache of an unknown version is not guessed at
      Given ".t3/userdata/usage-antigravity-cache-v1.json" on "worker-one" is replaced by:
        """
        {"version":4,"strings":[],"databases":{}}
        """
      When "worker-one" is ingested
      Then the source "antigravity" is "unsupported", because "WORKLOAD_SOURCE_FORMAT"
      And the store holds 0 requests

  Rule: T3 Code says which thread started which

    Scenario: Threads, turns and pull requests are taken from its database
      Given T3 Code on "worker-one" has these rows in "projection_projects":
        | project_id | workspace_root     |
        | p1         | /home/someone/app  |
      And T3 Code on "worker-one" has these rows in "orchestration_v2_projection_threads":
        | thread_id | payload_json                                                                                                                                                                                                             |
        | t1        | {"id":"t1","projectId":"p1","createdAt":"2026-01-10T09:00:00Z","createdBy":"user","pullRequests":[{"url":"https://github.com/someone/app/pull/7"}]}                                                                       |
        | t2        | {"id":"t2","projectId":"p1","createdAt":"2026-01-10T09:01:00Z","createdBy":"agent","lineage":{"parentThreadId":"t1","relationshipToParent":"subagent"}}                                                                   |
      And T3 Code on "worker-one" has these rows in "orchestration_v2_projection_runs":
        | run_id | thread_id | payload_json                                                                                                                                                         |
        | r1     | t1        | {"id":"r1","threadId":"t1","status":"completed","requestedAt":"2026-01-10T09:00:00Z","startedAt":"2026-01-10T09:00:05Z","completedAt":"2026-01-10T09:10:00Z"}         |
      When "worker-one" is ingested
      Then the store holds these threads:
        | key   | project | parent | relation |
        | t3:t1 | app     | -      | -        |
        | t3:t2 | app     | t3:t1  | subagent |
      And the store holds these turns:
        | thread | requested | started  | ended    | status    |
        | t3:t1  | 09:00:00  | 09:00:05 | 09:10:00 | completed |
      And the store holds these pullLinks:
        | pull                                  | owner |
        | https://github.com/someone/app/pull/7 | t3:t1 |

    Scenario: A table that changed is left out and named; the others are read
      Given T3 Code on "worker-one" has these rows in "orchestration_v2_projection_threads":
        | thread_id | payload_json                                        |
        | t1        | {"id":"t1","createdAt":"2026-01-10T09:00:00Z"}      |
      And T3 Code on "worker-one" renamed the column "payload_json" of "orchestration_v2_projection_runs"
      When "worker-one" is ingested
      Then the source "t3" is "unsupported", because "WORKLOAD_SOURCE_FORMAT"
      And the store holds 1 thread
      And the store holds 0 turns

  Rule: Reading again changes nothing, and reads only what is new

    Background:
      Given the file ".claude/projects/p/one.jsonl" on "worker-one":
        """
        {"type":"user","timestamp":"2026-01-10T10:00:00Z","message":{"content":"hello"}}
        {"type":"assistant","timestamp":"2026-01-10T10:00:04Z","message":{"id":"m1","model":"a-model","usage":{"input_tokens":10,"output_tokens":5},"content":[{"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"/home/someone/app/a.ts"}}]}}
        {"type":"user","timestamp":"2026-01-10T10:00:05Z","message":{"content":[{"type":"tool_result","tool_use_id":"t1"}]}}
        {"type":"assistant","timestamp":"2026-01-10T10:00:08Z","message":{"id":"m2","model":"a-model","usage":{"input_tokens":20,"output_tokens":6},"content":[]}}
        """

    Scenario: An unchanged history is not read twice
      Given "worker-one" was ingested
      When "worker-one" is ingested
      Then nothing but cursors and sources was read again
      And the store is the same as after the first time

    Scenario: A message that was half written is finished by the next run
      Given "worker-one" was ingested
      And ".claude/projects/p/one.jsonl" gains these lines on "worker-one":
        """
        {"type":"assistant","timestamp":"2026-01-10T10:00:11Z","message":{"id":"m2","model":"a-model","usage":{"input_tokens":20,"output_tokens":60},"content":[]}}
        """
      When "worker-one" is ingested
      Then the store holds these requests:
        | key       | start    | end      | output |
        | claude:m1 | 10:00:00 | 10:00:04 | 5      |
        | claude:m2 | 10:00:05 | 10:00:11 | 60     |

    Scenario: A copied history is counted once
      Given the file ".claude-accounts/other/projects/p/two.jsonl" on "worker-one":
        """
        {"type":"assistant","timestamp":"2026-01-10T11:00:04Z","message":{"id":"m1","model":"a-model","usage":{"input_tokens":10,"output_tokens":5},"content":[]}}
        """
      When "worker-one" is ingested
      Then the store holds these requests:
        | key       | session    | end      |
        | claude:m1 | claude:one | 10:00:04 |
        | claude:m2 | claude:one | 10:00:08 |

    Scenario: A rewritten history is read from its start
      Given "worker-one" was ingested
      And ".claude/projects/p/one.jsonl" on "worker-one" is replaced by:
        """
        {"type":"assistant","timestamp":"2026-01-10T12:00:00Z","message":{"id":"m9","model":"a-model","usage":{"input_tokens":1,"output_tokens":1},"content":[]}}
        """
      When "worker-one" is ingested
      Then the store holds 3 requests

    Scenario: A damaged line costs only itself
      Given ".claude/projects/p/one.jsonl" gains these lines on "worker-one":
        """
        {"type":"assistant","timestamp":"2026-01-1
        {"type":"assistant","timestamp":"2026-01-10T10:00:12Z","message":{"id":"m3","model":"a-model","usage":{"input_tokens":1,"output_tokens":1},"content":[]}}
        """
      When "worker-one" is ingested
      Then 1 line of "claude" is malformed
      And the store holds 3 requests

    Scenario: An ingestion cut off anywhere is completed by the next
      Given "worker-one" was ingested
      When "worker-one" is ingested again, cut off after every number of messages in turn
      Then the store is the same as after the first time

    Scenario: A cut connection is reported, and what arrived is kept
      Given the connection to "worker-one" breaks after 6 messages
      When "worker-one" is ingested
      Then the ingestion fails with "WORKLOAD_INTERRUPTED"

    Scenario: A machine that cannot be reached is a failure of its own
      When "worker-two" is ingested
      Then the ingestion fails with "WORKLOAD_COLLECTOR_FAILED"

    Scenario: A run that died is marked when the next begins
      Given a run of "worker-one" that never ended
      When "worker-one" is ingested
      Then the runs of "worker-one" are "WORKLOAD_INTERRUPTED, ok"

    Scenario Outline: For any history, facts may come in any order and any number of times
      Then for <count> made-up histories any order and any repetition of the facts gives the same store

      Examples:
        | count |
        | 150   |

  Rule: Nothing private leaves a history

    Scenario: Prompts, code, commands, paths and errors are neither sent nor kept
      Given the file ".claude/projects/p/one.jsonl" on "worker-one":
        """
        {"type":"user","timestamp":"2026-01-10T10:00:00Z","cwd":"/home/someone/app","message":{"content":"PRIVATE-PROMPT"}}
        {"type":"assistant","timestamp":"2026-01-10T10:00:04Z","message":{"id":"m1","model":"a-model","usage":{"input_tokens":10,"output_tokens":5},"content":[{"type":"text","text":"PRIVATE-REPLY"},{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"curl -H SECRET-TOKEN"}},{"type":"tool_use","id":"t2","name":"Edit","input":{"file_path":"/home/someone/app/private-name.ts","new_string":"PRIVATE-CODE"}}]}}
        {"type":"user","timestamp":"2026-01-10T10:00:05Z","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"PRIVATE-OUTPUT","is_error":true}]}}
        """
      When "worker-one" is ingested
      Then neither what was sent nor the store contains:
        | PRIVATE-PROMPT |
        | PRIVATE-REPLY  |
        | SECRET-TOKEN   |
        | private-name   |
        | PRIVATE-CODE   |
        | PRIVATE-OUTPUT |
        | /home/someone  |
      And the histories of "worker-one" are unchanged

  Rule: The store is kept within bounds and carried forward

    Scenario: Old facts are dropped, newer ones stay
      Given these request facts:
        | session | end                  |
        | a       | 2024-01-10T10:00:00Z |
        | a       | 2026-01-10T10:00:00Z |
      When facts older than "2025-01-01T00:00:00Z" are dropped
      Then the store holds 1 request
      And opening the store again changes nothing

  Rule: The hub and GitHub add what no history has

    Scenario: The hub's averages become samples
      When the hub answers with these samples of "worker-one":
        | type | created                  | cpu | memory |
        | 1m   | 2026-01-10 10:00:00.000Z | 40  | 50     |
        | 480m | 2026-01-10 08:00:00.000Z | 10  | 20     |
      Then the store holds these samples:
        | machine    | at       | span  | cpu | memory |
        | worker-one | 10:00:00 | 60    | 40  | 50     |
        | worker-one | 08:00:00 | 28800 | 10  | 20     |

    Scenario: The card of a machine is read from the hub, not the processor's chip
      When the hub answers with these samples of "worker-one":
        | type | created                  | cpu | memory | card |
        | 1m   | 2026-01-10 10:00:00.000Z | 40  | 50     | 8    |
      Then the store holds these samples:
        | machine    | gpu | gpuMemory | gpuPower |
        | worker-one | 80  | 25        | 450      |

    Scenario: A pull request is asked about until its outcome is known
      Given these pullLink facts:
        | pull                                  | owner |
        | https://github.com/someone/app/pull/7 | t3:t1 |
        | https://github.com/someone/app/pull/8 | t3:t1 |
      And GitHub answers:
        """
        {"data":{"p0":{"pullRequest":{"state":"MERGED","createdAt":"2026-01-08T09:00:00Z","mergedAt":"2026-01-08T10:00:00Z","closedAt":"2026-01-08T10:00:00Z","additions":10,"deletions":2,"changedFiles":3,"commits":{"nodes":[{"commit":{"statusCheckRollup":{"state":"SUCCESS"}}}]}}},"p1":null}}
        """
      When the pull requests are refreshed
      Then the store holds these pulls:
        | key                                   | state   | files | checks  |
        | https://github.com/someone/app/pull/7 | merged  | 3     | passing |
        | https://github.com/someone/app/pull/8 | unknown | -     | unknown |

    Scenario: A settled pull request is not asked about again
      Given these pullLink facts:
        | pull                                  | owner |
        | https://github.com/someone/app/pull/7 | t3:t1 |
      And these pull facts:
        | key                                   | state  | merged   | files |
        | https://github.com/someone/app/pull/7 | merged | 09:00:00 | 3     |
      When the pull requests are refreshed
      Then GitHub was asked 0 times
