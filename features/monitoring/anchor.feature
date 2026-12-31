Feature: The anchor hosts the singleton services
  What must run exactly once and always, such as the monitoring hub, cannot
  depend on a laptop. A fleet names one always-on worker its anchor. The
  anchor converges those services itself, with its own secrets login, so no
  manager has to be awake. It is as replaceable as any worker: a hub without
  data restores the newest off-machine backup.

  Background:
    Given the example fleet, whose manager "manager-mac" is reached at "manager-mac-1.tail0a1b2c.ts.net" and serves the hub on port 8443
    And the fleet names the anchor "worker-one"

  Rule: One machine hosts every singleton service

    Scenario Outline: The hub of a fleet <with> runs on <host>
      Given the fleet names <anchor>
      Then the hub's private address is "<address>"
      And "<host>" hosts the hub
      And "<other>" does not host the hub

      Examples:
        | with              | anchor                  | host        | other       | address                                      |
        | with an anchor    | the anchor "worker-two" | worker-two  | manager-mac | https://worker-two.tail0a1b2c.ts.net:8443    |
        | without an anchor | no anchor               | manager-mac | worker-two  | https://manager-mac-1.tail0a1b2c.ts.net:8443 |

  Rule: The anchor converges its own hub

    Background:
      Given these commands answer:
        | command                                                                                                       | answer                                 |
        | vault token lookup -address=https://vault.example.com -format=json                                            | succeeds                               |
        | vault kv get -address=https://vault.example.com -mount=secret -field=TUNNEL_TOKEN beszel/tunnel               | prints never-output-tunnel-token       |
        | vault kv get -address=https://vault.example.com -mount=secret -field=BESZEL_FLEET_AUTH fleet/prd              | prints never-output-password           |
        | vault kv get -address=https://vault.example.com -mount=secret -field=ACCESS_KEY_ID beszel/backups             | prints never-output-access             |
        | vault kv get -address=https://vault.example.com -mount=secret -field=SECRET_ACCESS_KEY beszel/backups         | prints never-output-secret             |
        | curl … http://127.0.0.1:8090/api/health                                                                       | succeeds                               |
        | curl … https://worker-one.tail0a1b2c.ts.net:8443/api/health                                                   | succeeds                               |
        | sudo -n test -s /var/lib/homelab/anchor/beszel-tunnel/token                                                   | fails                                  |
        | docker ps … --format {{.Names}}                                                                               | prints personal-beszel-cloudflared-1\n |
        | docker inspect … personal-beszel-hub-1                                                                        | prints AUTO_LOGIN=public-viewer@example.com\n |
        | curl … https://beszel.example.com/api/health                                                                  | prints 200                             |
      And the playbook "hub-anchor.yml" succeeds
      And until the playbook "hub-anchor.yml" has run the command "tailscale serve status --json" prints "{}", and afterwards:
        """
        {
          "TCP": { "8443": { "HTTPS": true } },
          "Web": {
            "worker-one.tail0a1b2c.ts.net:8443": {
              "Handlers": { "/": { "Proxy": "http://127.0.0.1:8090" } }
            }
          }
        }
        """
      And the viewer of the dashboard is in place
      And the hub's backups are in place
      And no apply leaves a receipt

    Scenario: The hub, its connector and its route converge on the anchor
      When the hub is converged on the anchor
      Then these checks are reported:
        | check                  | status |
        | beszel:hub             | pass   |
        | beszel:public-endpoint | pass   |
        | beszel:public-viewer   | pass   |
        | beszel:backup          | pass   |
      And the first playbook run, "hub-anchor.yml", was given these variables among others:
        | beszel_hub_url           | https://worker-one.tail0a1b2c.ts.net:8443 |
        | beszel_public_url        | https://beszel.example.com                |
        | beszel_auto_login        | public-viewer@example.com                 |
        | beszel_tunnel_token      | never-output-tunnel-token                 |
        | beszel_fleet_identity    | fleet-manager@example.com                 |
        | beszel_fleet_password    | never-output-password                     |
        | beszel_backup_schedule   | 0 3 * * *                                 |
        | beszel_backup_secret_key | never-output-secret                       |
      And no "ssh" command was run
      And no command contains "never-output"
      And the checks do not contain "never-output"

    Scenario: A hub running without AUTO_LOGIN fails, although it answers
      A healthy hub that asks visitors to sign in is not converged: the
      dashboard is public, so the running container must carry the value.
      Given the command "docker inspect … personal-beszel-hub-1" prints "AUTO_LOGIN=\n"
      When the hub is converged on the anchor
      Then the summary of the check is "BESZEL_AUTO_LOGIN_NOT_SET"

    Scenario: A port that something else serves is left alone
      Given the command "tailscale serve status --json" prints:
        """
        {
          "TCP": { "8443": { "HTTPS": true } },
          "Web": {
            "worker-one.tail0a1b2c.ts.net:8443": {
              "Handlers": { "/": { "Proxy": "http://127.0.0.1:9999" } }
            }
          }
        }
        """
      When the hub is converged on the anchor
      Then the summary of the check is "BESZEL_PRIVATE_ROUTE_CONFLICT"
      And the playbook "hub-anchor.yml" was not run

    Scenario: An anchor that lost its secrets login keeps its hub and names that login
      Nobody watches an anchor, so its public URL fails instead of warning.
      Given the command "vault kv get …" fails
      And the command "vault token lookup …" fails
      And the command "vault status -address=https://vault.example.com -format=json" succeeds
      When the hub is converged on the anchor
      Then the first check passes
      And the summary of the second check is "SECRET_READ_BLOCKED by worker:vault-renewal"
      And the status of the second check is "fail"

    Scenario Outline: A playbook stopped by <code> keeps its code, and nothing it printed
      Given the command "… hub-anchor.yml …" fails printing <code> private-output
      When the hub is converged on the anchor
      Then the summary of the check is "<code>"
      And the checks do not contain "private-output"

      Examples:
        | code                       |
        | BESZEL_HUB_UPGRADE_PENDING |
        | BESZEL_ACCOUNT_REQUIRED    |
        | BESZEL_RESTORE_INCOMPLETE  |

    Scenario: Another failure of the playbook says where to look
      Given the command "… hub-anchor.yml …" fails printing private-output
      When the hub is converged on the anchor
      Then the summary of the check is "BESZEL_HUB_INSTALLATION_INCOMPLETE"
      And the remedy of the check contains "/var/lib/homelab/anchor"

  Rule: Every other worker stops what it no longer hosts, and follows the hub

    Background:
      Given the command "docker ps …" prints \n
      And the command "sudo -n cat /etc/personal-beszel/agent.env" prints HUB_URL=https://worker-one.tail0a1b2c.ts.net:8443\n

    Scenario: A worker that never was the anchor has nothing to do
      When the worker "worker-two" converges the singleton services
      Then there are no checks
      And 2 commands ran

    Scenario: A former anchor stops its hub
      Two hubs would split the public tunnel between them.
      Given the command "docker ps …" prints personal-beszel-hub-1\n
      And the playbook "hub-retire.yml" succeeds
      When the worker "worker-two" converges the singleton services
      Then these checks are reported:
        | check      | status |
        | beszel:hub | pass   |
      And the summary of the check is "This worker is no longer the anchor: its hub is stopped and its data kept."

    Scenario: A former anchor whose hub does not stop fails
      Given the command "docker ps …" prints personal-beszel-hub-1\n
      And the command "… hub-retire.yml …" fails
      When the worker "worker-two" converges the singleton services
      Then the summary of the check is "BESZEL_HUB_RETIREMENT_FAILED"

    Scenario: An agent that reports to an earlier hub is moved to the anchor's
      Given the command "sudo -n cat /etc/personal-beszel/agent.env" prints HUB_URL=https://manager-mac-1.tail0a1b2c.ts.net:8443\n
      And the playbook "agent-hub.yml" succeeds
      When the worker "worker-two" converges the singleton services
      Then these checks are reported:
        | check          | status |
        | beszel:service | pass   |
      And the first playbook run, "agent-hub.yml", was given exactly these variables:
        | beszel_hub_url | https://worker-one.tail0a1b2c.ts.net:8443 |

    Scenario: An agent that cannot be moved fails
      Given the command "sudo -n cat /etc/personal-beszel/agent.env" prints HUB_URL=https://manager-mac-1.tail0a1b2c.ts.net:8443\n
      And the command "… agent-hub.yml …" fails
      When the worker "worker-two" converges the singleton services
      Then the summary of the check is "BESZEL_AGENT_HUB_UNCHANGED"

    Scenario: A worker without an agent is left to its enrollment
      Given the command "sudo -n cat /etc/personal-beszel/agent.env" fails
      When the worker "worker-two" converges the singleton services
      Then there are no checks

  Rule: The manager gives its hub up only after an off-machine backup

    Background:
      Given the command "vault policy read …" fails
      And the anchor "worker-one" holds the policy homelab writes for it
      And the command "curl … http://127.0.0.1:8090/api/health" succeeds
      And the manager's Tailscale CLI is "/opt/homebrew/bin/tailscale"
      And the manager holds the fleet login "fleet@example.test" with the password "never-output-password"
      And the playbook "hub-handover-darwin.yml" succeeds

    Scenario: The manager backs its hub up and stops it
      When the manager hands its hub over
      Then these checks are reported:
        | check             | status |
        | auth:worker-token | pass   |
        | beszel:hub        | pass   |
      And the first playbook run, "hub-handover-darwin.yml", was given exactly these variables:
        | beszel_fleet_identity | fleet@example.test          |
        | beszel_fleet_password | never-output-password       |
        | beszel_tailscale_cli  | /opt/homebrew/bin/tailscale |
      And no command contains "never-output"

    Scenario: A manager that runs no hub has nothing to give
      Given the command "curl … http://127.0.0.1:8090/api/health" fails
      When the manager hands its hub over
      Then these checks are reported:
        | check             | status |
        | auth:worker-token | pass   |
      And the playbook "hub-handover-darwin.yml" was not run

    Scenario Outline: A manager <without> keeps its hub running
      Given <missing>
      When the manager hands its hub over
      Then the summary of the second check is "BESZEL_HUB_HANDOVER_INCOMPLETE"
      And the status of the second check is "fail"
      And the playbook "hub-handover-darwin.yml" was not run

      Examples:
        | without                       | missing                                      |
        | without the fleet login       | the manager holds no fleet login for the hub |
        | without a Tailscale CLI       | the manager has no Tailscale CLI             |
        | without a place for backups   | the fleet declares no hub backups            |

    Scenario: A backup that fails keeps the hub on the manager
      Given the command "… hub-handover-darwin.yml …" fails
      When the manager hands its hub over
      Then the summary of the second check is "BESZEL_HUB_HANDOVER_INCOMPLETE"

    Scenario: The hub stays while the anchor may not read its secrets
      Given the command "vault policy read …" fails
      When the manager hands its hub over
      Then the summary of the check is "ANCHOR_SECRETS_NOT_GRANTED"
      And the playbook "hub-handover-darwin.yml" was not run

  Rule: A fleet can leave monitoring to Grafana alone

    Background:
      Given the fleet runs no Beszel
      And the fleet publishes Grafana at "https://grafana.example.com"
      And these commands answer:
        | command                                                                                                 | answer                           |
        | vault token lookup -address=https://vault.example.com -format=json                                      | succeeds                         |
        | vault kv get -address=https://vault.example.com -mount=secret -field=TUNNEL_TOKEN beszel/tunnel         | prints never-output-tunnel-token |
        | docker ps … --format {{.Names}}                                                                         | prints personal-beszel-hub-1\n   |
        | systemctl cat beszel-agent.service                                                                      | succeeds                         |
      And the playbook "hub-retire.yml" succeeds
      And the playbook "connector.yml" succeeds
      And the playbook "agent-retire.yml" succeeds

    Scenario: The anchor retires its hub and keeps the connector Grafana needs
      When the worker "worker-one" converges the singleton services
      Then these playbooks were run: "hub-retire.yml, connector.yml, agent-retire.yml"
      And the hub was retired without its connector
      And these checks are reported:
        | check          | status |
        | beszel:hub     | pass   |
        | beszel:service | pass   |
      And no command contains "never-output"

    Scenario: Another worker only loses its agent
      Given these commands answer:
        | command                         | answer  |
        | docker ps … --format {{.Names}} | succeeds |
      When the worker "worker-two" converges the singleton services
      Then these playbooks were run: "agent-retire.yml"

    Scenario: People are pointed to Grafana
      Then the dashboard people are shown is "https://grafana.example.com"

    Scenario: A fleet without an anchor cannot retire Beszel
      Its hub, tunnel and Docker Desktop are the manager's own.
      Given the fleet names no anchor
      Then the fleet is refused at "$.services.monitoring.beszel"
