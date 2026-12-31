# What converges a machine, and what is not Ansible yet

The goal is one convergence engine: Ansible, on every platform, with the CLI
as an orchestrator that validates the fleet configuration, runs playbooks,
reads their results and reports checks. Today three mechanisms change a
machine: the playbooks under `ansible/`, the bootstrap scripts, and some
TypeScript. This page lists every step that is not an Ansible task yet, each
with the reason it is not, so the list can only shrink.
`features/rules/convergence.feature` fails when a file that changes a machine
is missing from it.

## Ansible

| Playbook                                                                    | Converges                                                                            |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `ansible/ubuntu/tests/fixture.yml`                                          | Disposable VM setup only: marker-gated package timers and package-lock readiness     |
| `ansible/ubuntu/baseline.yml`                                               | A worker's packages, Docker, services, power, user, SSH, disk and headless OS        |
| `ansible/ubuntu/quiet.yml`                                                  | Hardware-specific CPU quiet policy, also imported by baseline                        |
| `ansible/ubuntu/quiet-rollback.yml`                                         | Restore pre-quiet CPU policy ownership and governors                                 |
| `ansible/ubuntu/native-ssh.yml`                                             | Enroll and verify native SSH in both directions                                      |
| `ansible/ubuntu/manager-key.yml`                                            | The manager's key on a worker that authorises none, for private networks only        |
| `ansible/ubuntu/t3-mesh.yml`                                                | Replace or create one declared full-access T3 grant                                  |
| `ansible/ubuntu/retire-screen-sharing.yml`                                  | Retire the desktop sharing a worker once had, before changing the firewall           |
| `ansible/ubuntu/tailscale.yml`                                              | Tailscale on a worker                                                                |
| `ansible/ubuntu/t3-headless.yml`                                            | The T3 server as a lingering user service, retiring the desktop app                  |
| `ansible/ubuntu/t3-policy.yml`                                              | T3's administrator policy                                                            |
| `ansible/ubuntu/t3-route.yml`                                               | T3's private tailnet route                                                           |
| `ansible/ubuntu/recovery.yml`                                               | Recovery of a stopped T3 server                                                      |
| `ansible/ubuntu/worker-account.yml`                                         | The declared account on an image that lets only root in, from the manager            |
| `ansible/ubuntu/account-password.yml`                                       | The fleet's one password hash for root and the developer account                     |
| `ansible/ubuntu/reboot.yml`                                                 | One worker's first-converge or maintenance reboot, from the manager                  |
| `ansible/ubuntu/tailscale-upgrade.yml`                                      | One worker's maintenance upgrade of Tailscale to its pin, from the manager           |
| `ansible/monitoring/agent.yml`                                              | The Beszel agent on a worker                                                         |
| `ansible/monitoring/agent-darwin.yml`                                       | The Beszel agent on the manager                                                      |
| `ansible/monitoring/hub-darwin.yml`                                         | The Beszel hub and its tunnel on the manager                                         |
| `ansible/monitoring/hub-anchor.yml`                                         | The Beszel hub, its tunnel and its route on the anchor, by the anchor itself         |
| `ansible/monitoring/hub-retire.yml`                                         | A former anchor's hub, stopped with its data set aside                               |
| `ansible/monitoring/hub-handover-darwin.yml`                                | The manager's hub, backed up and stopped once the fleet has an anchor                |
| `ansible/monitoring/agent-hub.yml`                                          | The hub address a worker's Beszel agent reports to                                   |
| `ansible/monitoring/hub-route-darwin.yml`                                   | The hub's private tailnet route                                                      |
| `ansible/monitoring/connector.yml`                                          | The public Cloudflare connector alone, on the anchor of a fleet without Beszel       |
| `ansible/monitoring/agent-retire.yml`                                       | Removes the Beszel agent from a worker of a fleet without Beszel                     |
| `ansible/monitoring/agent-retire-darwin.yml`                                | Removes the Beszel agent from the manager of a fleet without Beszel                  |
| `ansible/observability/hub.yml`                                             | VictoriaMetrics and Grafana on the anchor, native systemd units                      |
| `ansible/observability/hub-darwin.yml`                                      | VictoriaMetrics and Grafana on the manager of a fleet without an anchor              |
| `ansible/observability/agent.yml`                                           | node_exporter and the GPU exporter on a worker                                       |
| `ansible/observability/agent-darwin.yml`                                    | node_exporter on the manager                                                         |
| `ansible/observability/retire.yml`                                          | A former anchor's observability hub, stopped with its data kept                      |
| `ansible/observability/grafana/provisioning/datasources/datasources.yml.j2` | The VictoriaMetrics datasource Grafana is provisioned with (port from `policy.json`) |
| `ansible/observability/grafana/provisioning/alerting/rules.yml`             | The Grafana alert rules provisioned from source, never clicked into                  |
| `ansible/inference/tasks.yml`                                               | Optional inference runtimes and the authenticated manager gateway                    |
| `ansible/inference/edge/origins.yml`                                        | A worker's inference origin, and its tunnel unless private, by the worker itself     |
| `ansible/inference/edge/close-tunnel.yml`                                   | The tunnel of a private or a retired origin, stopped and removed                     |
| `ansible/inference/edge/retire-muse.yml`                                    | Replace the standalone Muse service with a declared origin placement                 |
| `ansible/inference/edge/origins-retire.yml`                                 | The origin and tunnel of a worker without a placement, stopped                       |
| `ansible/chat/chat.yml`                                                     | The private chat of a fleet, beside the models of the worker that hosts it           |
| `ansible/chat/chat-retire.yml`                                              | The chat of a worker that no longer hosts it, stopped with its data kept             |
| `ansible/macos/manager.yml`                                                 | The manager's power settings, network time and notify job, unattended                |
| `ansible/macos/t3-policy.yml`                                               | T3's administrator policy on the manager: its own updater on                         |
| `ansible/macos/manager-privilege.yml`                                       | The one administrator grant: sudoers, job log rotation and the T3 policy             |
| `ansible/macos/worker-host-key.yml`                                         | A worker's pinned SSH host key in the manager's known_hosts                          |
| `ansible/macos/vault-renew.yml`                                             | The launch agent that renews the manager's own Vault session                         |
| `ansible/github/git.yml`                                                    | The Git identity and GitHub credentials of every node                                |
| `ansible/github/quota.yml`                                                  | Cached GitHub status reads, trace summaries and agent guidance                       |

Every playbook passes `ansible-lint` in the production profile, every command
in it says when it changes something and runs, or is skipped, in a dry run
(`features/rules/playbooks.feature`). The Beszel agent playbook is proven on a
systemd machine to report no change on a second run and in `--check`, and to
report drift, and only that drift (`features/monitoring/agent-lifecycle.feature`).

The fresh-box scenarios exercise the production SSH bootstrap, including interrupted
package, checkout and toolchain phases. An unchanged second apply compares the
installed Bun, Node and gh files. In the bootstrap VM, a worker receives
a Git signing identity. The test changes its Git author, runs the production
bootstrap again, and compares the T3 process start, public signing key, SSH host
key, Bun binary and baseline files across repair and the following apply.
The desktop VM installs GNOME first and proves converge leaves the worker
headless, with the desktop removed and the T3 server running.

## Not Ansible yet

| Step                                                                                    | Where                                                                                                                       | Why it is not a task yet                                                                                                    |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Install Git, curl, CA certificates, Python and Ansible                                  | `bootstrap/fleet-remote-bootstrap.sh`                                                                                       | It must run before Ansible exists on the machine; it is the minimal bootstrap                                               |
| Create the worker account, its host key, the privilege rule and Tailscale on first boot | `bootstrap/worker-seed.yaml` (written by `provision`), `bootstrap/rental-expiry.yaml` (appended by `rent`)                  | cloud-init runs it before the manager can reach the machine; converge converges everything else with Ansible afterwards     |
| Install mise and the pinned toolchain                                                   | `bootstrap/bootstrap.sh`, `bootstrap/setup.ts`                                                                              | mise must exist before any tool does, and `mise install --locked` already converges from a lock                             |
| Install a worker's subset of tools                                                      | `bootstrap/worker-tools.ts`, `bootstrap/worker-features.ts`, `bootstrap/worker-renames.ts`, `bootstrap/worker-workloads.ts` | It chooses which locked tools `mise install` gets, for a worker by the id it has now; moving it means a toolchain role      |
| Install homelab's own packages on a worker                                              | `bootstrap/worker-packages.ts`                                                                                              | homelab's TypeScript runs from them, so they must be there before any playbook starts                                       |
| Replace a file, wait for the drive or note an install, so that a power cut does no harm | `bootstrap/durable.ts`                                                                                                      | Shared by the steps in this table that run before Ansible; Ansible replaces files at once by itself                         |
| Publish the global mise configuration                                                   | `bootstrap/global-config.ts`                                                                                                | Derived from `mise.toml` and the agent worktree roots on every run; a `toolchain` role with a template would replace it     |
| `PATH` lines in shell profiles                                                          | `bootstrap/shell-path.ts`                                                                                                   | Edits files a person owns, guarded by markers; a `blockinfile` task would replace it                                        |
| The `homelab` launcher link                                                             | `bootstrap/install-launcher.sh`                                                                                             | Points at the fleet-owned checkout of the revision, known only during the run                                               |
| The T3 server archive                                                                   | `bootstrap/native-t3.ts`, `bootstrap/t3-release.ts`                                                                         | Installed with the toolchain, checked against the upstream nightly digest; a `t3` role would replace it                     |
| Docker Desktop on the manager                                                           | `bootstrap/docker-desktop.sh`                                                                                               | A person installs and approves it on macOS; homelab only measures it                                                        |
| A worker's service credentials from Vault                                               | `bootstrap/worker-github.ts`, `bootstrap/worker-auth.ts`                                                                    | A login belongs to a machine and a person; it is read from a session, never declared                                        |
| The manager's own convergence: profiles, hub, agent                                     | `src/cli/fleet-sync-manager.ts`                                                                                             | Orchestrates the manager playbooks                                                                                          |
| Scheduled runs                                                                          | `src/cli/fleet-sync-schedule.ts`, `src/platform/launchd.ts`, `src/platform/systemd-user.ts`                                 | Writes a launchd job or systemd timer from TypeScript; listed in `docs/declared.md` as a schedule that should be a playbook |

Worker safety units are installed when converge reaches the Ubuntu baseline. Run converge for a worker whose last apply failed. Fleet status reports its last applied revision, recorded time and failed check when that evidence is available.

## Still to do

Roles with a common interface (`baseline`, `toolchain`, `agents`, `t3`,
`network`, `monitoring`, `recovery`, `manager`), an inventory generated from
the fleet configuration, and `site.yml`, `manager.yml` and `workers.yml` that
bring a fresh manager and worker to ready with no other mutating step. Each
row of the table above moves into one of those roles.

The manager snapshots T3 desktop preferences once per full sync. Workers apply
`ansible/t3/client-settings.yml` under the worker operation lock and measure the
installed preferences; the server watches them, so nothing restarts. T3 watches its keybindings
and published themes. Workers install changed files and remove retired files
with `ansible/t3/customizations.yml`. The manager uses the same playbook when
recovering these files from fleet state.

The manager's T3 desktop is never installed, replaced or restarted by homelab: it updates itself. `ansible/macos/manager.yml` retires the copies earlier releases staged under `~/Applications/homelab`, keeping the running one.

The manager playbook retires replaced monitoring jobs after verifying
that the new process is running and confirms the same process survived cleanup.
