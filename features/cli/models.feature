Feature: Models are loaded, unloaded, added and removed on a running worker
  fleet.json says what a fleet always serves. Trying a model, or freeing the
  memory of one, needs no converge and no restart: the inference origin of the
  worker carries it out, and homelab asks it over SSH.

  Background:
    Given a project with no roster
    And these inference workers of a fleet, seen from "worker-two":
      | worker     | model  | declared | cached | loaded | active | downloaded |
      | worker-one | small  | yes      | yes    | yes    | 0      | 100        |
      | worker-one | coder  | no       | no     | no     | 0      | 42         |
      | worker-two | small  | yes      | yes    | no     | 0      | 100        |

  Rule: A listing shows every inference worker

    Scenario: Each model is shown with its standing and where it was declared
      When the operator runs "homelab models"
      Then it exits with 0
      And it prints text containing "small  loaded           cpu  4096 tokens  2048 MiB  fleet.json"
      And it prints text containing "coder  downloading 42%  cpu  4096 tokens  2048 MiB  added here"
      And it prints text containing "small  on demand  cpu  4096 tokens  2048 MiB  fleet.json"

    Scenario: Private origins are asked like any other
      Given these private inference workers of a fleet, seen from "worker-two":
        | worker     | model  | declared | cached | loaded | active | downloaded |
        | worker-one | small  | yes      | yes    | no     | 0      | 100        |
      When the operator runs "homelab models"
      Then it exits with 0
      And it prints text containing "small  on demand  cpu  4096 tokens  2048 MiB  fleet.json"

    Scenario: A worker that cannot be reached does not hide the others
      Given "worker-one" cannot be reached
      When the operator runs "homelab models"
      Then it exits with 1
      And in the answer, "nodes.0.code" is "WORKER_UNREACHABLE"
      And in the answer, "nodes.1.ok" is true

    Scenario: A worker that still runs an older release is named as such
      Given "worker-one" runs a release without runtime control
      When the operator runs "homelab models --node worker-one"
      Then it exits with 1
      And in the answer, "nodes.0.code" is "ORIGIN_UNAVAILABLE"

  Rule: A change is asked of one worker

    Scenario Outline: "<flags>" is carried out by <worker>
      When the operator runs "homelab models <flags>"
      Then it exits with 0
      And only "<worker>" was asked, for:
        """
        <request>
        """

      Examples:
        | flags                                                     | worker     | request                                                                                    |
        | --load small                                              | worker-two | {"action":"load","model":"small"}                                                          |
        | --unload small --node worker-one                          | worker-one | {"action":"unload","model":"small"}                                                        |
        | --remove coder --node worker-one                          | worker-one | {"action":"remove","model":"coder"}                                                        |
        | --add o/r/f.gguf --node worker-one                        | worker-one | {"action":"add","source":"o/r/f.gguf"}                                                     |
        | --add o/r/f.gguf --engine llama.cpp --node worker-one     | worker-one | {"action":"add","source":"o/r/f.gguf","engine":"llama.cpp"}                                |
        | --add o/r/f.gguf --name x --context 8192 --memory 9000    | worker-two | {"action":"add","source":"o/r/f.gguf","context":8192,"memoryMiB":9000,"name":"x"}          |

    Scenario: A refusal says what to do
      Given "worker-one" refuses a change with "MODEL_BUSY"
      When the operator runs "homelab models --unload small --node worker-one"
      Then it exits with 1
      And in the answer, "nodes.0.action" contains "Try again when it is done"

    Scenario Outline: "<flags>" is refused before any worker is asked
      When the operator runs "homelab models <flags>"
      Then it is refused with "<reason>"
      And no worker was asked

      Examples:
        | flags                                               | reason                          |
        | --load small --unload small                         | Choose one of                   |
        | --load small --node worker-one --node worker-two    | Name the one worker             |
        | --load | --load takes the name of a model |
        | --node elsewhere                                    | --node must name a worker       |
        | --load small --context 8192                         | describe a model to --add       |
        | --add o/r/f.gguf --context many                     | --context takes a whole number  |
