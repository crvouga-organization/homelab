Feature: A worker converges its own inference origin
  The gateway runs on Cloudflare and reaches each worker through that worker's
  own tunnel. The worker installs both itself, on every pull, so a release
  reaches every origin and nobody has to apply a playbook by hand. A fleet
  that wants no way in from the internet has private origins, with no tunnel.

  Background:
    Given the example fleet, whose manager "manager-mac" is reached at "manager-mac-1.tail0a1b2c.ts.net" and serves the hub on port 8443
    And the fleet places inference on "worker-one" behind the gateway "cloudflare-worker"
    And the fleet keeps each worker's inference credentials in a document of its own
    And no apply leaves a receipt

  Rule: A worker with a placement runs its origin and tunnel

    Background:
      Given these commands answer:
        | command                                                                                                               | answer                         |
        | vault token lookup -address=https://vault.example.com -format=json                                                    | succeeds                       |
        | vault kv get -address=https://vault.example.com -mount=secret -field=ORIGIN_TOKEN inference/origins/worker-one        | prints never-output-origin     |
        | vault kv get -address=https://vault.example.com -mount=secret -field=TUNNEL_TOKEN inference/tunnels/worker-one        | prints never-output-tunnel     |
        | systemctl is-active --quiet homelab-inference-tunnel.service                                                          | succeeds                       |
        | systemctl --user is-active --quiet homelab-inference-origin.service                                                   | succeeds                       |
      And the playbook "origins.yml" succeeds

    Scenario: The origin converges with the worker's own credentials
      When the worker "worker-one" converges its inference origin
      Then these checks are reported:
        | check            | status |
        | inference:origin | pass   |
      And the first playbook run, "origins.yml", was given these variables among others:
        | edge_id           | worker-one          |
        | edge_origin_token | never-output-origin |
        | edge_tunnel_token | never-output-tunnel |
      And that playbook was to open the tunnel
      And no command contains "never-output"
      And the checks do not contain "never-output"

    @ansible
    Scenario: An update restarts an origin only when it cannot be handed over
      Then an update leaves the inference origin in these states:
        | changed        | backend | state     |
        | nothing        | cuda    | started   |
        | the runtime    | cuda    | reloaded  |
        | the placement  | cuda    | reloaded  |
        | only its price | cuda    | started   |
        | the credential | cpu     | reloaded  |
        | the unit       | cuda    | restarted |
        | the runtime    | vulkan  | restarted |

    Scenario: A draining rental receives the approved device and its admission policy together
      Given "worker-one" is a draining rental at 2 USD per hour
      And the manager approved "tiny" on "worker-one" device "CUDA0"
      When the worker "worker-one" converges its inference origin
      Then the origin playbook receives this node configuration:
        """
        {
          "backend":"cuda","reserveMiB":512,"budgetMiB":2048,
          "draining":true,"rented":true,"hourlyRate":2,"currency":"USD",
          "models":[{"model":"tiny","device":"CUDA0","engine":"vllm","state":"serve",
            "context":1024,"slots":1,"threads":2,"memoryMiB":1024,"tools":true,"idleSeconds":120}]
        }
        """
      And no command contains "never-output"

    Scenario: A worker that may not read its credentials keeps the installed ones
      Given the command "vault kv get …" fails
      And the command "test -s …" succeeds
      And the command "sudo -n test -s /etc/homelab-inference/tunnel-token" succeeds
      When the worker "worker-one" converges its inference origin
      Then these checks are reported:
        | check            | status |
        | inference:origin | pass   |
      And the first playbook run, "origins.yml", was not given the variable "edge_origin_token"
      And the first playbook run, "origins.yml", was not given the variable "edge_tunnel_token"

    Scenario: A new origin without credentials is not installed
      Given the command "vault kv get …" fails
      And the command "test -s …" fails
      When the worker "worker-one" converges its inference origin
      Then the summary of the check is "INFERENCE_ORIGIN_CREDENTIALS_REQUIRED"
      And the playbook "origins.yml" was not run

    Scenario Outline: <service> that does not stay up fails
      Given the command "<asked>" fails
      And the command "systemd-analyze condition --unit=homelab-inference-tunnel.service" succeeds
      When the worker "worker-one" converges its inference origin
      Then the check fails with "INFERENCE_ORIGIN_INSTALLATION_INCOMPLETE"

      Examples:
        | service   | asked                                                               |
        | An origin | systemctl --user is-active --quiet homelab-inference-origin.service |
        | A tunnel  | systemctl is-active --quiet homelab-inference-tunnel.service        |

    Scenario Outline: A tunnel somebody holds closed is respected while the origin <origin>
      Closing the way in from the internet is always safe, and one machine it
      was closed on must not keep a release from the rest of the fleet.
      Given the command "systemctl is-active --quiet homelab-inference-tunnel.service" fails
      And the command "systemd-analyze condition --unit=homelab-inference-tunnel.service" fails saying Conditions failed.
      And the command "systemctl --user is-active --quiet homelab-inference-origin.service" <answer>
      When the worker "worker-one" converges its inference origin
      Then the check <verdict>
      And the summary of the check is "<summary>"
      And the check <holds> the release back

      Examples:
        | origin  | answer   | verdict | summary                                  | holds         |
        | answers | succeeds | warns   | INFERENCE_TUNNEL_HELD                    | does not hold |
        | is down | fails    | fails   | INFERENCE_ORIGIN_INSTALLATION_INCOMPLETE | holds         |

  Rule: A tunnel opens only to an origin that refuses a stranger

    @ansible
    Scenario: What an origin answers a caller without a credential decides
      An operator may run a program of their own in the origin's place. One
      that refuses everyone is as safe to open a tunnel to as one that asks for
      a credential, and must not fail the worker or hold a release back.
      Then the origin playbook goes on to the tunnel as this says:
        | the origin answers a stranger | goes on |
        | 401                           | yes     |
        | 403                           | yes     |
        | 200                           | no      |
        | 302                           | no      |
        | 404                           | no      |
        | 503                           | no      |

  Rule: A private origin has no tunnel

    Background:
      Given the fleet places inference on "worker-one" behind the gateway "private"
      And these commands answer:
        | command                                                                                                               | answer                         |
        | vault token lookup -address=https://vault.example.com -format=json                                                    | succeeds                       |
        | vault kv get -address=https://vault.example.com -mount=secret -field=ORIGIN_TOKEN inference/origins/worker-one        | prints never-output-origin     |
        | systemctl is-active --quiet homelab-inference-tunnel.service                                                          | fails                          |
        | systemctl --user is-active --quiet homelab-inference-origin.service                                                   | succeeds                       |
      And the playbook "origins.yml" succeeds

    Scenario: The origin converges, and the credential of a tunnel is not even read
      When the worker "worker-one" converges its inference origin
      Then the check passes
      And the summary of the check is "The inference origin runs on this worker, with no tunnel to it."
      And that playbook was to close the tunnel
      And the first playbook run, "origins.yml", was given these variables among others:
        | edge_origin_token | never-output-origin |
      And the first playbook run, "origins.yml", was not given the variable "edge_tunnel_token"

    Scenario: A tunnel that stays open fails
      Given the command "systemctl is-active --quiet homelab-inference-tunnel.service" succeeds
      When the worker "worker-one" converges its inference origin
      Then the check fails with "INFERENCE_ORIGIN_INSTALLATION_INCOMPLETE"

    Scenario: A missing credential is asked for, and no tunnel's
      Given the command "vault kv get …" fails
      And the command "test -s …" fails
      When the worker "worker-one" converges its inference origin
      Then the check fails with "INFERENCE_ORIGIN_CREDENTIALS_REQUIRED"
      And the remedy of the check contains "inference-origin-token"
      And the remedy of the check does not contain "inference-tunnel-token"

    Scenario: The policy of the worker names no tunnel
      Then the Vault policy of "worker-one" grants "inference/origins/worker-one"
      And the Vault policy of "worker-one" does not grant "inference/tunnels/worker-one"

  Rule: A worker without a placement runs neither

    Scenario: A worker that never had an origin has nothing to do
      Given the command "test -e …/homelab-inference-origin.service" fails
      When the worker "worker-two" converges its inference origin
      Then there are no checks

    Scenario Outline: A worker that lost its placement stops its origin, or fails
      Given the command "test -e …/homelab-inference-origin.service" succeeds
      And the command "… origins-retire.yml …" <outcome>
      When the worker "worker-two" converges its inference origin
      Then these checks are reported:
        | check            | status   |
        | inference:origin | <status> |

      Examples:
        | outcome  | status |
        | succeeds | pass   |
        | fails    | fail   |

  Rule: A worker may read only its own inference credentials

    Scenario: The policy of a worker names its own documents
      Then the Vault policy of "worker-one" grants "inference/origins/worker-one"
      And the Vault policy of "worker-one" grants "inference/tunnels/worker-one"
      And the Vault policy of "worker-one" does not grant "inference/origins/worker-two"
      And the Vault policy of "worker-two" does not grant "inference/origins/worker-two"
