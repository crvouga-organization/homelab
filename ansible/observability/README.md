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
[`policy.json`](policy.json) (ports, 30 s scrapes, 90 day retention,
resource caps, alert thresholds: GPU warn 80 °C, fail 85 °C).

## What is scraped

- `node_exporter`: CPU, memory, disk, network, and the state of a few
  systemd services, among them `homelab-fault@*`, the faults homelab finds.
- `nvidia_gpu_exporter`: GPU temperature, power, VRAM, clocks, throttle.
- The inference gateway `GET /prometheus` (admin token, loopback): per
  node/model request and error counters, last latency and decode rate,
  health, slots, and GPU temperature/power/VRAM from node samples. Only
  when the hub is on the manager, which owns the gateway loopback.
- `llama-server` `--metrics` and `ik_llama.cpp` `--metrics`, sampled by
  `Engine` over the private engine socket and surfaced as `stats.llama`
  (prompt/predicted tokens per second, context utilisation). vLLM
  scraping is unchanged.

Metrics are numeric only, with labels bounded to declared nodes and
models. No prompts, code, paths, users or raw diagnostics are exported.

## Access and secrets

Grafana is public: `grafana.ini` enables anonymous access as a read-only
Viewer in the Main Org., so anyone who reaches it — tailnet or the public
tunnel origin — sees the dashboards without logging in. There is no login
screen: `/login` leads to the dashboards, through a placeholder OAuth
provider whose sign-in address is the home page. Password sign-in is off,
over HTTP basic auth too, so nobody is an administrator: change dashboards
and alerts in source. The optional secret
`monitoring-observability-password` (never argv or output; written to a
0600 file on the hub host) only sets the unused built-in admin account's
password when Grafana first creates its database. The gateway
scrape uses the existing `inference-admin` secret as a Bearer
`credentials_file`.

## Dashboards and alerts

Provisioned from source, never clicked into: the datasource, the
`Homelab fleet` dashboard, which is the home page, and Grafana Alerting
rules: everything Beszel alerts on, at its thresholds (machine down,
temperature, disk, memory, load, failed services), GPU at 80/85 °C and
gateway errors. The rules show in Grafana; no contact point is set, so
they send nothing. `grafana/provisioning/` is the only
source of truth; rebuilding the hub host restores everything except
retained series.

The hub on an anchor cannot reach the gateway, so the three inference
panels, in a closed row, say that nothing is collected and the gateway error rule stays
quiet. GPU panels and rules read `nvidia_gpu_exporter`. Grafana opens in
its light theme, without the bundled plugin that advertises Grafana Cloud's
Assistant.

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
