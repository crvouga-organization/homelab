Feature: Whether a model does the work is tested on work that was done
  Merged pull requests that came with tests are done again from the commit
  before them. Their tests decide. The model's commands run in a sandbox and
  the tasks go to no endpoint outside this network.

  Rule: A task must tell a right answer from none

    Scenario Outline: Tests that <before> before the change and <after> after it: <verdict>
      Given a task whose tests <before> before the change and <after> after it
      When the task is checked
      Then it is "<verdict>"

      Examples:
        | before | after | verdict                           |
        | fail   | pass  | valid                             |
        | pass   | pass  | the tests pass without the change |
        | fail   | fail  | the tests fail with the change    |

    Scenario: A setup that fails is not blamed on a model
      Given a task whose tests fail before the change and pass after it
      And its setup fails
      When the task is checked
      Then it is "the setup fails"

  Rule: The tests decide, not what the model says

    Background:
      Given a task whose tests fail before the change and pass after it

    Scenario: A model that makes the change resolves it
      Given a model that runs "make the change" and says it is done
      When the model does the task
      Then the attempt is "resolved" after 2 requests
      And the model never saw the answer
      And its commands had no network, no home and no other files of this user

    Scenario: A model that only says so does not
      Given a model that runs "ls" and says it is done
      When the model does the task
      Then the attempt is "not resolved" after 2 requests

    Scenario: An endpoint that fails counts for no model
      Given a model that does not answer
      When the model does the task
      Then the attempt is "invalid" after 1 request

    Scenario: A model that never ends is stopped
      Given a model that runs "ls" for ever
      When the model does the task
      Then the attempt is "not resolved" after 5 requests

  Rule: Results are shown with how sure they are

    Scenario: A share of a few tasks has a wide range
      Given these assumptions:
        """
        {"evaluations": [{"model": "a-model", "precision": "NVFP4", "tasks": 20, "resolved": 10, "invalid": 1,
          "medianSeconds": 60, "medianOutputTokens": 900, "set": "0123456789abcdef", "source": "homelab workload"}]}
        """
      When the last "24h" are reported
      Then the table "model_quality" has:
        | Model   | Tasks | Resolved | Share resolved | Share at least (95%) | Share at most (95%) |
        | a-model | 20    | 10       | 0.5            | 0.2993               | 0.7007              |

    Scenario: Nothing is said of a model nobody evaluated
      When the last "24h" are reported
      Then the table "model_quality" is empty
      And the report says "Speed and memory say nothing about whether a model can do the work."

  Rule: Tasks are drawn from merged pull requests with tests of their own

    Scenario: Tasks can be drawn from one agent's work alone
      Given these pull facts:
        | key                                   | merged | added | removed | files |
        | https://github.com/example/app/pull/1 | 10:00  | 30    | 5       | 3     |
        | https://github.com/example/app/pull/2 | 11:00  | 30    | 5       | 3     |
      And these session facts:
        | key     | source |
        | codex:a | codex  |
        | claude:b | claude |
      And these pullLink facts:
        | key | pull                                  | owner    |
        | a   | https://github.com/example/app/pull/1 | codex:a  |
        | b   | https://github.com/example/app/pull/2 | claude:b |
      And GitHub says pull request 1 changed "src/a.ts src/a.test.ts"
      And GitHub says pull request 2 changed "src/b.ts src/b.test.ts"
      When 3 tasks of "codex" are drafted
      Then the tasks are "app-1"

    Scenario: A pull request without a test is passed over
      Given these pull facts:
        | key                                     | merged | added | removed | files |
        | https://github.com/example/app/pull/1   | 10:00  | 30    | 5       | 3     |
        | https://github.com/example/app/pull/2   | 11:00  | 30    | 5       | 3     |
        | https://github.com/example/app/pull/3   | 12:00  | 90000 | 5       | 3     |
      And GitHub says pull request 1 changed "src/a.ts src/a.test.ts"
      And GitHub says pull request 2 changed "src/a.ts README.md"
      When 3 tasks are drafted
      Then the tasks are "app-1"
      And task "app-1" is tested with "bun test {tests}" over "src/a.test.ts"
