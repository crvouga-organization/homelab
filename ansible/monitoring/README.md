# Beszel owner and recovery

The [README](../../README.md) and the [manager guide](../../docs/ubuntu-sync.md)
are the normal entry points: `homelab converge`, run on the manager. This
directory holds the pinned Compose hub, the native agent unit and their
playbooks. `src/monitoring/` enrolls machines and measures registration,
connection, freshness and backups. `lock.json` pins the Beszel release, the
agent archives and the agent executables by digest. Never run an unpinned
upstream installer alongside these services.

## Manager and workers

The fleet has exactly two roles (`fleet.json`):

- **Manager** — the human's macOS machine. It runs converge locally and hosts the
  singleton hub (`src/monitoring/manager-hub.ts`, `convergeManagerHub`) only
  when the fleet names no `anchor`.
  homelab keeps it awake on AC power. Nothing is installed on it over SSH.
- **Workers** — the stateless Linux boxes. They only run the native agent
  (`agent.yml`, a hardened systemd unit) and connect to the hub's private
  URL. The worker `anchor` names also hosts the hub (`src/anchor.ts`). A worker
  is never asked for a hub over SSH (`BESZEL_NOT_HUB`) and an agent refuses any other hub URL (`BESZEL_HUB_MISMATCH`).

The manager is always a monitored system on the hub. After the hub converges,
converge enrolls the manager like a worker and installs its agent locally with
`agent-darwin.yml`: the same pinned binary (`lock.json` carries the darwin
checksums) as a per-user launchd agent with `KeepAlive`
(`~/Library/LaunchAgents/dev.homelab.beszel-agent.plist`, state under
`~/Library/Application Support/personal-beszel-agent`). Its `ProcessType` is
`Interactive`: macOS starves `Background` jobs under load, and a busy manager
would then show as down. It needs no sudo, so
converge stays unattended; it is less sandboxed than the Linux unit. It refuses
to run beside a leftover root LaunchDaemon with the same label
(`BESZEL_LEGACY_DAEMON`).

## Hub on the anchor

The anchor applies `hub-anchor.yml` to itself on every pull, with sudo and the
Docker Engine of the baseline. It is the same pinned `compose.yml`, published
to the tailnet and through the tunnel the same way. What differs:

- **Data** is in `/var/lib/homelab/anchor/beszel`, the connector's token in
  `/var/lib/homelab/anchor/beszel-tunnel/token`. The secrets are read with the
  anchor's own login.
- **A hub without data restores itself.** It starts with the fleet login, is
  given the backup storage, restores the newest backup there and only then
  starts the public connector. The marker `beszel-restore-pending` survives an
  interrupted run, so an unfinished restore is finished by the next converge.
  A fleet that never had a backup keeps the new hub.
- **An upgrade is unattended**: another image is started only after a backup to
  off-machine storage (`BESZEL_HUB_UPGRADE_PENDING` when there is none).
- **The container watchdog** is the timer `homelab-container-watchdog`.

`hub-handover-darwin.yml` takes the hub off a manager once a fleet names an
anchor: a last backup, then the launch agents, the containers and the route
go. The data stays in the user's home. `hub-retire.yml` does the same on a
former anchor and sets its data aside. `agent-hub.yml` points a worker's agent
at the hub's new address; the enrollment moves with the hub's data.

## Hub on a manager without an anchor

`hub-darwin.yml` runs as the signed-in user (no sudo) under Docker Desktop, which
must be running (`BESZEL_DOCKER_DESKTOP_REQUIRED`); enable _Start Docker Desktop
when you sign in_. It refuses to replace a different existing image
(`BESZEL_HUB_UPGRADE_PENDING`). Paths are per-user and `0700`:

- data: `~/Library/Application Support/personal-beszel` (bind-mounted as
  `/beszel_data`; it is in the human's normal home backups, but use the stock
  backups below for consistent copies);
- connector token: `~/Library/Application Support/personal-beszel-tunnel/token`
  (`0600`).

The dashboard is `https://<manager-MagicDNS-name>:8443`
(`hubUrl(definition)`), used by agents and checks. CLI output only ever prints
the stable public dashboard, `https://beszel.example.com`; tailnet addresses
are never printed. The Compose port is
loopback-only; Tailscale Serve (`tailscale serve --bg --https=8443
http://127.0.0.1:8090`, using `tailscale` on PATH or the app's
`/Applications/Tailscale.app/Contents/MacOS/Tailscale`) provides private HTTPS.
No Funnel or inbound listener is configured. Convergence passes `beszel:hub` only
after `/api/health` answers both locally and at the private URL. Before enrolling
agents, converge requires that URL to answer; otherwise workers report
`BESZEL_HUB_UNREACHABLE` (keep the manager awake and Docker Desktop running).

The same hub is also served at `https://beszel.example.com` through an
outbound-only Cloudflare Tunnel: the inventory's
`cloudflare.additional_tunnels.beszel` entry makes OpenTofu own the tunnel, its
proxied DNS record and the isolated `secret/beszel/tunnel` Vault document. The
hub converge reads that document with the manager's own Vault session (the
human's session; never printed or placed in argv), writes it to the per-user
token file and starts the pinned `cloudflared` Compose profile. Vault is
needed only to write or rotate the token: a token an earlier run left in that
file starts and keeps the connector without a Vault read. Every run then
measures the result, read-only: the connector container is running and the
public URL does not answer with a Cloudflare tunnel error (HTTP 530 with error
1033, or any other 5xx or no answer). A connector that is not running fails
`beszel:public-endpoint` (`BESZEL_CONNECTOR_NOT_RUNNING`), as does a public
URL that answers a tunnel error (`BESZEL_PUBLIC_ENDPOINT_OFFLINE`); the remedy
names the `cloudflared` service of the `personal-beszel` Compose project. With
no credential to read and no token kept, an operator's run warns
(`BESZEL_TUNNEL_CREDENTIAL_UNAVAILABLE`, or `SECRET_READ_BLOCKED` while the
manager is logged out of Vault or cannot reach it, which `manager:vault-renewal`
owns) and a scheduled run fails, so the schedule's report and notification say
the public URL is offline. The private dashboard is unaffected. Agents
and the manager keep using the private URL.

The dashboard needs no login: the hub runs with `AUTO_LOGIN` set to the
read-only user `public-viewer@example.com`, so every visitor (public or
tailnet) is signed in as that account and cannot change systems, alerts or
settings. Each hub converge (`converge`) creates that user through the hub's
loopback API using the fleet admin login from Vault (random unused password,
never printed), re-reads it to prove the role, and demotes it to read-only if it
ever had another role (`beszel:public-viewer`). If the admin login is
unavailable the step warns and the hub shows its normal login page; create the
user by hand (Settings > Users, role **Read-only**) as a fallback. Never point
`AUTO_LOGIN` at an admin account. The fleet admin login is still needed to change anything.

## The agent on a worker

Native agents use outbound authenticated WebSockets, per-node tokens and
persistent identity. They do not need inbound SSH monitoring ports, Docker socket
access or journals.

- **Unprivileged.** The unit runs as the `beszel` system account with no other
  group, no capability, no journal and no Docker socket
  (`features/monitoring/agent-privileges.feature`).
  `SKIP_SYSTEMD_LOGS=true` deliberately excludes potentially sensitive service
  logs. System services may be visible; user T3 service information is not
  certified by that fact. Sensors, SMART, Docker stats and user-service metrics
  stay unavailable until their specific permissions are reviewed: nothing grants
  them by default.
- **Repeatable.** `agent.yml` compares the installed executable with the digest
  of the pinned build (`agentBinaries` in `lock.json`). An unchanged agent is left
  running; one an interrupted upgrade or an edit left behind is removed,
  extracted again from the checksummed archive and restarted once. Edited unit
  or connection settings are restored the same way.
- **Boots without a login.** It is a system unit (`WantedBy=multi-user.target`),
  so it starts at boot with nobody signed in.
- **Measured from the worker's side** (`src/monitoring/agent-evidence.ts`):

  | Check                   | Summary                                                       | Meaning                                                              |
  | ----------------------- | ------------------------------------------------------------- | -------------------------------------------------------------------- |
  | `beszel:disk`           | `BESZEL_DISK_FULL`, `BESZEL_DISK_UNVERIFIED`                  | Less than 256 MiB free where the agent installs; nothing was changed |
  | `beszel:service`        | `BESZEL_SERVICE_STOPPED`                                      | The unit is not enabled and active                                   |
  | `beszel:hub-connection` | `BESZEL_AGENT_TOKEN_REJECTED`                                 | The hub answered the agent's token with 401                          |
  |                         | `BESZEL_AGENT_KEY_REJECTED`                                   | The hub did not prove the key the agent was given                    |
  |                         | `BESZEL_HUB_UNAVAILABLE_TO_AGENT` (warn)                      | The private route answered 502–504: the hub behind it is down        |
  |                         | `BESZEL_AGENT_CONNECTION_PENDING`, `…_LOG_UNAVAILABLE` (skip) | No outcome yet, or the log could not be read                         |

  The outcome is the newest of a few fixed texts the pinned agent logs, taken
  from its source; nothing of the log is reported. The hub's own view
  (registration, `BESZEL_AGENT_DISCONNECTED`, `BESZEL_METRICS_STALE`) is
  measured separately by `check --workers`.

Accounts need no manual step. On a hub's first start (empty data directory),
`hub-darwin.yml` passes Beszel's `USER_EMAIL`/`USER_PASSWORD` once, so the hub
creates `fleet-manager@example.com` as a verified user and as its superuser,
with the password OpenTofu generates as `BESZEL_FLEET_AUTH` in
`secret/personal/prd`. Later runs never pass it, and existing data is never
changed. Sign in to the dashboard with that account.
The hub runs with `SHARE_ALL_SYSTEMS=true`, so systems that account registers are
visible to every hub login.
Store only the password in the secret. The manager's existing
Vault credential must renew unattended. Superuser credentials are not distributed
to nodes or needed for enrollment. Revocation produces action-required results.

## Declared alerts

Every converge gives each enrolled machine the alerts in `policy.json`, as the
fleet account (`src/monitoring/alerts.ts`), and reads them back as
`beszel:alerts`. It writes only what differs. A declared alert changed in the UI
is set back: change `policy.json` instead. An alert that is not declared, or
that belongs to another account, is never changed or deleted, and one that is no
longer declared stays until a person removes it.

- Beszel holds one threshold per alert name and account, so there is no second,
  critical temperature.
- `abovePerThread` is multiplied by the CPU threads the agent reports, because
  the hub compares a load average with an absolute number.
- The temperature alert is silent on a machine whose agent reports no sensor.
- `SystemdFailed` is on while a service of `SERVICE_PATTERNS`
  (`beszel-agent.service`) has failed. It has no threshold and never waits. This
  is how drives, GPUs and services reach the hub: see
  [Failed services of a worker](#failed-services-of-a-worker).

## Settings kept only in the hub's UI

Beszel keeps network monitors, further alert rules and backup settings in its
own data, set in its UI. homelab does not write them: there is no reconciler and no
endpoint beyond the stock API (`features/monitoring/stock-api.feature`). They
are preserved by the hub's backups. Set them once, as the fleet account:

- **Network monitors.** Add them per system from that system's page. Probe from
  a few chosen origins (for example the manager to each worker) rather than an
  all-to-all mesh, so a failed check names a path you can reason about.
- **Further alerts.** The [declared ones](#declared-alerts) need no setup. Any
  other alert is yours and is never touched. Prefer sustained thresholds over
  instant ones. Do not add a notification destination until one you are allowed
  to use exists.
- **T3 restart counts.** The pinned Beszel agent reads
  a fixed set of metrics and has no input for custom ones, so the restarts
  of T3 per 24 hours are not shown next to CPU, memory and pressure there.
  `homelab check` shows them for each worker (`t3Restarts24h`, and `health:
degraded` above what `worker:t3-stability` allows), and the check fails
  on the worker. The exact count in the hub is tracked in [#528](https://github.com/crvouga/homelab/issues/528)
  and depends on [Beszel custom metrics](https://github.com/henrygd/beszel/issues/2562).

## Stock backup and restore

1. Open the hub's private PocketBase administration route `/_/` and authenticate
   as its superuser. Keep that credential separate from fleet enrollment access.
2. Open **Settings → Backups**. Create and download a backup before maintenance.
   Set a schedule, how many to keep, and S3-compatible storage there, using
   storage you already approved. Do not provision a bucket or reuse unrelated
   credentials to bypass access gates.
3. Protect downloaded archives as secrets: they contain registrations, tokens,
   account data, alert configuration and history. Use the existing approved
   encrypted backup destination; a backup on the same disk is not disaster recovery.
4. Restore the archive into an isolated instance of the same pinned release with
   outbound agent connections blocked. Use the stock upload/restore action, never
   database edits. Restoring restarts the hub. Verify original node IDs, fingerprints,
   history and settings before selecting a replacement host. Fence the old hub
   before production recovery; never operate two copies of its identity.
5. Run the manager command and require new metric timestamps after recovery.
   Old historical samples do not prove agent connectivity.

Every hub converge in `converge` reads these settings back as the hub's
superuser (`GET /api/settings`, `GET /api/backups`; `src/monitoring/hub-backup.ts`)
and reports `beszel:backup`. It only warns, and never names the storage:

| Summary                          | Meaning                                                  |
| -------------------------------- | -------------------------------------------------------- |
| `BESZEL_BACKUP_UNSCHEDULED`      | No backup schedule is set                                |
| `BESZEL_BACKUP_OFFHOST_REQUIRED` | Backups stay on the hub's own disk                       |
| `BESZEL_BACKUP_STALE`            | A schedule is set but no backup is newer than 48 hours   |
| `BESZEL_BACKUP_UNVERIFIED`       | The settings could not be read (no fleet login, refused) |

## Moving the hub to the manager

The hub previously ran on worker `worker-one` (`/var/lib/personal-beszel`,
Compose project `personal-beszel`). Move it once, as an operator, in this order;
never run two copies of its identity or two tunnel connectors:

1. On the old hub host, create and download a stock backup (**Settings → Backups**) and keep
   it as a secret.
2. Fence the old hub on that host: `sudo docker compose -p personal-beszel down`
   (stops the hub and its `cloudflared` connector; keep `/var/lib/personal-beszel`
   untouched until the move is verified), then
   `sudo tailscale serve --https=8443 off`.
3. On the manager, with Docker Desktop running, run converge. It starts a fresh
   hub, which creates the fleet account itself, and enrolls every worker. To keep
   history instead, restore the backup afterwards through the stock **Backups**
   upload/restore action as the superuser.
4. Confirm fresh samples from every worker in the dashboard.
5. Only after verification, remove the old host's hub data and its `beszel-hub-read`
   Vault grant (OpenTofu).

`tests/upstream.py` exercises real pinned binaries with disposable loopback data:
authenticated registration, fresh metrics, restart identity preservation, no
duplicate record, the supported PocketBase backup/restore API, and the recovery
drill above: a downloaded backup restored into a second, isolated hub after the
first is fenced, keeping node IDs, fingerprints, history and settings. It does
not contact live nodes, prove Tailscale routing, verify systemd reboot, or use an
off-host storage service. Those remain operational checks:

- From a second tailnet machine, `homelab check --workers` reports
  `beszel:registration`, `beszel:connection` and `beszel:freshness` passing for
  every worker.
- `beszel:backup` passes on the manager once off-host storage is configured.
- After a worker reboots, the same checks pass again without anyone signing in.

References: [agent](https://beszel.dev/guide/agent-installation),
[systemd](https://beszel.dev/guide/systemd),
[network monitors](https://beszel.dev/guide/network-monitors),
[backup API](https://pocketbase.io/docs/api-backups/).

### Failed services of a worker

The hub takes no finding from a machine but its failed services. So a worker has
a service for each kind of fault, which fails while one stands. In the
**Systemd Services** panel, a failed

| Service                  | Means                                                                                              |
| ------------------------ | -------------------------------------------------------------------------------------------------- |
| `homelab-fault@drives`   | A drive fails or wears out: a `DRIVE_*` code                                                       |
| `homelab-fault@gpu`      | A GPU is missing, slowed, badly connected or has errors: `HARDWARE_GPU_*`                          |
| `homelab-fault@hardware` | Memory errors, a CPU slowed by heat, or no hardware readings: another `HARDWARE_*`                 |
| `homelab-fault@services` | A service failed, or restarts again and again: `WORKER_UNITS_*`                                    |
| `homelab-fault@converge` | The worker failed to converge three times in a row, or none of its pulls has ended for three hours |
| `personal-t3-stability`  | T3 restarted or answered slowly too often within 24 hours, or its log could not be read            |

`homelab check --workers` says more about each, and
[docs/runbooks.md](../../docs/runbooks.md) what to do about its code. Heat is not
among them: it has the temperature alert, and comes and goes with the work.

The worker records what its checks found at the end of each converge
(`src/pull/faults.ts`), and the services read that every quarter of an hour, and
when the machine starts. The agent looks at them every ten minutes. So the hub
has a fault within half an hour of the converge that found it, and drops it as
long after the one that no longer does. The kinds and limits are `faultUnits` in
`ansible/ubuntu/policy.json`.

The alert is one for all services of a machine. A second one that fails gets a
row in the panel and no alert of its own. `homelab fleet --watch` tells of each
fault by itself, and of the manager's, which has no such services
([docs/operations.md](../../docs/operations.md)).

#### T3 stability

The worker recomputes the verdict of `personal-t3-stability` every minute from
the latest 24 hours, against the limits in `ansible/ubuntu/policy.json`. A
successful measurement clears the failure, and Beszel may hide the successful
oneshot.

Use `homelab check --workers --json` for the per-worker restart count and
`worker:t3-stability` for the reason and available hang snapshots. Beszel's
[service monitoring](https://beszel.dev/guide/systemd) reports service state.
Its [agent configuration](https://beszel.dev/guide/environment-variables)
has no custom-metric input, so the numeric restart chart remains open. A
separate exporter would require a collector and dashboard that support its
metrics.
