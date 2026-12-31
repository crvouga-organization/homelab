# Native observability: VictoriaMetrics + Grafana

One UI for host, GPU-longevity and inference metrics, with no Docker and
no local time-series database on workers. It runs alongside Beszel until
the fleet says `services.monitoring.beszel: false`.

## What runs where

| Host                       | Services                                                                                  | Data                                                  |
| -------------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Anchor (Linux)             | `victoriametrics.service`, `grafana.service` (`hub.yml`)                                  | `/var/lib/homelab/anchor/observability`               |
| Manager, no anchor (macOS) | `dev.homelab.victoriametrics`, `dev.homelab.grafana` launch agents (`hub-darwin.yml`)     | `~/Library/Application Support/homelab-observability` |
| Every Linux worker         | `node-exporter.service`, plus `nvidia-gpu-exporter.service` on CUDA workers (`agent.yml`) | none                                                  |
| Manager (macOS)            | `dev.homelab.node-exporter` launch agent (`agent-darwin.yml`)                             | none                                                  |

VictoriaMetrics and Grafana bind loopback only. Grafana is published
privately with Tailscale Serve on port 3000; no Funnel, no open port.
Exporters bind only to the machine's tailnet address, so the hub scrapes
over Tailscale.

Declare `services.monitoring.observabilityPublicUrl` (for example
`https://grafana.chrisvouga.dev`) to also publish Grafana through a
Cloudflare tunnel, the same way Beszel is published: an ingress rule for
the host to `http://127.0.0.1:3000` on the hub host, owned by Cloudflare,
plus a proxied DNS record. Converge then measures it with
`observability:public-endpoint`. Without the declaration, only the
tailnet route exists.

Pins live once in [`lock.json`](lock.json) (archive SHA-256s) and
[`policy.json`](policy.json) (ports, 30 s scrapes with a 10 s timeout,
90 day retention, resource caps, and the GPU alert thresholds: warn
80 °C, fail 85 °C). The datasource port and the hub health probes read
the same `policy.json`, so a port change moves all three together.
Extracted archives are never extracted with the archive's ownership.

## What is scraped

- `node_exporter`: CPU, memory, disk, network, and the state of a few
  systemd services, among them `homelab-fault@*`, the faults homelab finds.
- `nvidia_gpu_exporter`: GPU temperature, power, VRAM, clocks, throttle.
- Inference: per node/model request and error counters, last latency and
  decode rate, health, slots, and GPU temperature/power/VRAM from node
  samples. Where workers run their own origins (`services.inference.gateway`
  is set), each origin writes them every 10 seconds to
  `/var/lib/node_exporter/inference/homelab-inference.prom`, and the worker's
  `node_exporter` serves that file with everything else. This needs no port
  and no credential on the hub, so it works wherever the hub runs. Without
  origins the manager is the gateway, and the hub scrapes its
  `GET /prometheus` (admin token, loopback), only when it runs there too.
- `llama-server` `--metrics` and `ik_llama.cpp` `--metrics`, sampled by
  `Engine` over the private engine socket and surfaced as `stats.llama`
  (prompt, cached prompt and predicted tokens). vLLM scraping is unchanged.

Metrics are numeric only, with labels bounded to declared nodes and
models. No prompts, code, paths, users or raw diagnostics are exported.

## Access and secrets

Grafana is public: `grafana.ini` enables anonymous access as a read-only
Viewer in the Main Org., so anyone who reaches it — tailnet or the public
tunnel origin — sees the dashboards without logging in. There is no login
screen: `/login` leads to the dashboards, through a placeholder OAuth
provider whose sign-in address is the home page. Password sign-in is off
in both places Grafana offers it: `[auth] disable_login` and
`[auth.basic] enabled = false`, so neither the form nor an
`Authorization` header can sign in. Without the optional secret
`monitoring-observability-password` Grafana creates no admin account at
all on first start (`disable_initial_admin_creation`); with it, the
account is created with that password (never argv or output) and still
cannot sign in. Change dashboards and alerts in source. The gateway
scrape uses the existing `inference-admin` secret as a Bearer
`credentials_file`, written to a 0600 file on the hub host and removed
when the scrape no longer uses it.

## Dashboards and alerts

Provisioned from source, never clicked into: the datasource, the
`Homelab fleet` dashboard, which is the home page, and Grafana Alerting
rules: everything Beszel alerts on, at its thresholds (machine down,
temperature, disk, memory, load, failed services), GPU at 80/85 °C and
gateway errors. The rules show in Grafana; no contact point is set, so
they send nothing. `grafana/provisioning/` is the only
source of truth; rebuilding the hub host restores everything except
retained series.

The inference row is closed until you open it. Its panels are empty in a
fleet without inference, and in one whose manager is the gateway while the
hub runs on an anchor, which cannot reach it. GPU panels and rules read `nvidia_gpu_exporter`. Grafana opens in
its light theme, without the bundled plugin that advertises Grafana Cloud's
Assistant.

The inference row shows decode tokens per second for every engine (last
measured, plus the tokens llama.cpp generated and read, and the share of the
prompt it had cached), concurrency as requests in
flight against effective slot use, last request latency, the queue waiting
for a slot, error ratio and recoveries per second. Alerts fire on the
gateway scrape going down, an origin that stopped reporting, a queue backlog and a model held at full slot
use, beside the existing gateway-error rule.

## Retire Beszel

1. Check in Grafana that every machine is up, that the GPU panels move with
   load and that the Faults column has data.
2. Set `services.monitoring.beszel` to `false` in `fleet.json` and run
   `homelab converge` on the manager. This needs an anchor.

Every machine then loses its Beszel agent, and the anchor its hub, its private
route on port 8443 and its watchdog. The hub's data is set aside as
`/var/lib/homelab/anchor/beszel-retired-<time>`, and off-machine backups are
left alone. The Cloudflare connector keeps running, because Grafana is
published through it. Its container and token keep their Beszel names.

`homelab workload` reads machine history from the Beszel hub, so its reports
lack that part afterwards. Remove the public Beszel hostname from Cloudflare
yourself: homelab does not own it.
