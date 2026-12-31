Feature: A private chat about the fleet
  A worker that serves a model can also run a chat about the machines. It
  answers with that worker's own model and reads the metrics Grafana shows any
  visitor, so it needs no new credential and can change nothing.

  Background:
    Given the example fleet, whose manager "manager-mac" is reached at "manager-mac-1.tail0a1b2c.ts.net" and serves the hub on port 8443
    And the fleet names the anchor "worker-two"
    And "worker-one" serves these models behind the gateway "cloudflare-worker":
      | model   | tools |
      | plain   | no    |
      | capable | yes   |

  Rule: The worker the fleet names runs the chat

    Background:
      Given the fleet runs its chat on "worker-one"
      And the playbook "chat.yml" succeeds

    Scenario: The chat uses the worker's own models that can call tools
      When the worker "worker-one" converges the chat
      Then these checks are reported:
        | check        | status |
        | chat:service | pass   |
      And the checks contain "https://worker-one.tail0a1b2c.ts.net:8445"
      And the first playbook run, "chat.yml", was given these variables among others:
        | chat_url         | https://worker-one.tail0a1b2c.ts.net:8445 |
        | chat_grafana_url | https://worker-two.tail0a1b2c.ts.net:3000 |
      And the chat was given the models "capable"

    Scenario: A chat that does not start leaves the worker ready
      Given the command "… chat.yml …" fails
      When the worker "worker-one" converges the chat
      Then the summary of the check is "CHAT_INCOMPLETE"
      And the check warns
      And the checks hold back no deployment

    Scenario: Another worker has nothing to do with it
      Given these commands answer:
        | command                                      | answer |
        | docker container inspect homelab-chat        | fails  |
      When the worker "worker-two" converges the chat
      Then there are no checks
      And the playbook "chat.yml" was not run

  Rule: A worker that no longer hosts the chat stops it

    Scenario: The chat is stopped
      Given these commands answer:
        | command                                      | answer   |
        | docker container inspect homelab-chat        | succeeds |
      And the playbook "chat-retire.yml" succeeds
      When the worker "worker-one" converges the chat
      Then these playbooks were run: "chat-retire.yml"
      And the check passes

    Scenario: A chat that does not stop is told
      Given these commands answer:
        | command                                      | answer   |
        | docker container inspect homelab-chat        | succeeds |
        | … chat-retire.yml …                          | fails    |
      When the worker "worker-one" converges the chat
      Then the summary of the check is "CHAT_RETIREMENT_FAILED"

  Rule: The configuration refuses a chat that could not answer

    Scenario: A worker with a model that calls tools is accepted
      Given the fleet runs its chat on "worker-one"
      Then the fleet's services are accepted

    Scenario Outline: A chat on <where> is refused
      Given the fleet runs its chat on "<node>"
      Then the fleet's services are refused at "$.services.chat.node"

      Examples:
        | where                     | node        |
        | a worker without a model  | worker-two  |
        | the manager               | manager-mac |
        | a machine nobody declared | nobody      |

  Rule: The chat can only read, and only the tailnet reaches it

    Scenario: Its services listen on loopback and its tools cannot write
      Then every service of the chat listens on loopback only
      And the chat's metrics tools are started with "--disable-write"
      And the chat's metrics tools send no usage statistics
      And the images of the chat are pinned by digest
