import { resolve } from 'node:path';
import observabilityPolicy from '../../ansible/observability/policy.json';
import type { FleetDefinition } from '../definition';
import { secretVia } from '../fleet-config';
import { runAnsible } from '../platform/ansible';
import { runAnsibleWithReceipt } from '../platform/ansible-receipt';
import { record } from '../config';
import { hostsHub } from '../topology';
import type { Check, Runner } from '../types';

/** One machine the hub scrapes, by its tailnet address. */
export interface ObservabilityTarget {
  node: string;
  address: string;
}

/** Whether an address is a tailnet DNS name or a Tailscale CGNAT address
 * (100.64.0.0/10). Exporters bind only to such an address, never to all
 * interfaces and never to a public or private LAN address. */
export function isTailnetAddress(address: string): boolean {
  if (/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net$/.test(address))
    return true;
  const octets = address.split('.');
  if (octets.length !== 4) return false;
  const octet = /^(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])$/;
  if (!octets.every((part) => octet.test(part))) return false;
  const second = Number(octets[1]);
  return Number(octets[0]) === 100 && second >= 64 && second <= 127;
}

/** Every machine the hub scrapes: the manager and each worker. */
export function observabilityTargets(
  definition: FleetDefinition
): ObservabilityTarget[] {
  return [
    {
      node: definition.manager.id,
      address: definition.manager.network.tailscaleName,
    },
    ...definition.workers
      .filter((worker) => worker.network !== undefined)
      .map((worker) => ({
        node: worker.id,
        address: worker.network!.tailscaleName,
      })),
  ];
}

/** Workers whose declared inference models run on a CUDA device. */
export function observabilityGpuTargets(
  definition: FleetDefinition
): ObservabilityTarget[] {
  const inference = definition.services.inference;
  if (!inference) return [];
  const cuda = new Set<string>();
  for (const [node, placement] of Object.entries(inference.nodes ?? {})) {
    const models = (placement as { models?: unknown } | undefined)?.models;
    if (
      Array.isArray(models) &&
      models.some(
        (model) =>
          typeof model === 'object' &&
          model !== null &&
          typeof (model as { device?: unknown }).device === 'string' &&
          (model as { device: string }).device.startsWith('CUDA')
      )
    )
      cuda.add(node);
  }
  return observabilityTargets(definition).filter((target) =>
    cuda.has(target.node)
  );
}

/** The manager's gateway answers /prometheus on loopback only, so only a hub
 * on the manager (a fleet without an anchor) can scrape it. Where workers run
 * origins there is no such gateway: each origin's measurements come with the
 * worker's node_exporter. */
export function observabilityGatewayTargets(
  definition: FleetDefinition
): ObservabilityTarget[] {
  const { inference } = definition.services;
  return definition.anchor === undefined && inference && !inference.gateway
    ? [{ node: definition.manager.id, address: '127.0.0.1' }]
    : [];
}

function failure(id: string, summary: string, action: string): Check {
  return { id, status: 'fail', summary, remedy: { action } };
}

async function grafanaPassword(run: Runner): Promise<string | null> {
  return secretVia(run)('monitoring-observability-password');
}

async function gatewayAdminToken(run: Runner): Promise<string | null> {
  return secretVia(run)('inference-admin');
}

function hubInput(
  definition: FleetDefinition,
  password: string | null,
  gatewayToken: string | null
): Record<string, unknown> {
  return {
    obs_targets: observabilityTargets(definition),
    obs_gpu_targets: observabilityGpuTargets(definition),
    obs_gateway_targets: observabilityGatewayTargets(definition),
    ...(password ? { obs_grafana_admin_password: password } : {}),
    ...(gatewayToken && observabilityGatewayTargets(definition).length > 0
      ? { obs_gateway_admin_token: gatewayToken }
      : {}),
  };
}

/** Which hub endpoints answer, so a failure can name the service that is
 * down instead of sending an agent to inspect both. Ports come from
 * ansible/observability/policy.json, the same source the playbooks use. */
export interface HubHealth {
  victoriaMetrics: boolean;
  grafana: boolean;
}

export async function hubHealth(run: Runner): Promise<HubHealth> {
  const probe = async (url: string) =>
    (
      await run(['curl', '-fsS', '--max-time', '10', '-o', '/dev/null', url], {
        timeoutMs: 15_000,
      })
    ).ok;
  return {
    victoriaMetrics: await probe(
      `http://127.0.0.1:${observabilityPolicy.vmPort}/health`
    ),
    grafana: await probe(
      `http://127.0.0.1:${observabilityPolicy.grafanaPort}/api/health`
    ),
  };
}

async function verifyHealth(run: Runner): Promise<boolean> {
  const health = await hubHealth(run);
  return health.victoriaMetrics && health.grafana;
}

/** The fix for an unhealthy hub: which endpoint failed, the exact probes
 * and logs for it on this host, the data to preserve, and the rerun. */
function hubUnhealthyRemedy(
  health: HubHealth,
  platform: 'anchor' | 'manager'
): string {
  const failed: string[] = [];
  if (!health.victoriaMetrics)
    failed.push(
      `VictoriaMetrics (curl -fsS http://127.0.0.1:${observabilityPolicy.vmPort}/health)`
    );
  if (!health.grafana)
    failed.push(
      `Grafana (curl -fsS http://127.0.0.1:${observabilityPolicy.grafanaPort}/api/health)`
    );
  const what = failed.join(' and ');
  if (platform === 'anchor')
    return `The hub playbook applied but ${what} did not answer. On the anchor run: systemctl status victoriametrics.service grafana.service; journalctl -u victoriametrics.service -n 100; journalctl -u grafana.service -n 100. Preserve /var/lib/homelab/anchor/observability. Fix the failing service, then run homelab converge from the manager.`;
  return `The hub playbook applied but ${what} did not answer. On the manager run: launchctl print gui/$(id -u)/dev.homelab.victoriametrics; launchctl print gui/$(id -u)/dev.homelab.grafana; tail -n 100 ~/Library/Application\\ Support/homelab-observability/data/grafana/logs/grafana.log. Preserve ~/Library/Application Support/homelab-observability. Fix the failing agent, then run homelab converge.`;
}

/** Whether this is the body of Grafana's health endpoint, which it indents. */
function grafanaHealthy(body: string): boolean {
  try {
    const health: unknown = JSON.parse(body);
    return record(health) && health['database'] === 'ok';
  } catch {
    return false;
  }
}

/** observability:public-endpoint: the declared public Grafana origin
 * answers through the Cloudflare tunnel. Read-only; the route can take a
 * few seconds to register, so an answer is tried a bounded number of
 * times. The tunnel's ingress rule (this host to 127.0.0.1:3000 on the hub
 * host) is owned by Cloudflare, as with the Beszel hub's public URL. */
export async function publicEndpointCheck(
  run: Runner,
  publicUrl: string,
  pause: () => Promise<void> = () =>
    new Promise((done) => setTimeout(done, 5_000))
): Promise<Check> {
  // Only Grafana's own health body passes: any other 2xx/3xx/4xx (a
  // tunnel error page, a wrong ingress target, a redirect) proves nothing
  // about the hub behind the tunnel. HTTPS only, no redirects.
  let code = 0;
  let grafanaHealth = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await pause();
    const answer = await run(
      [
        'curl',
        '-sS',
        '--proto',
        '=https',
        '--max-time',
        '10',
        '-w',
        '\n%{http_code}',
        `${publicUrl}/api/health`,
      ],
      { timeoutMs: 15_000 }
    );
    const out = answer.stdout.trimEnd();
    const split = out.lastIndexOf('\n');
    code = answer.ok ? Number(out.slice(split + 1)) || 0 : 0;
    grafanaHealth =
      answer.ok && code === 200 && grafanaHealthy(out.slice(0, split));
    if (grafanaHealth) break;
  }
  if (grafanaHealth)
    return {
      id: 'observability:public-endpoint',
      status: 'pass',
      summary: `The public Grafana origin ${publicUrl} answers Grafana's health endpoint (HTTP 200).`,
    };
  const observed =
    code === 0
      ? 'nothing (DNS, TLS or the tunnel answered nothing)'
      : `HTTP ${code} without Grafana's health body`;
  return failure(
    'observability:public-endpoint',
    'OBSERVABILITY_PUBLIC_ENDPOINT_OFFLINE',
    `${publicUrl} answered ${observed}. Confirm Grafana itself with curl -fsS http://127.0.0.1:${observabilityPolicy.grafanaPort}/api/health on the hub host, then check the Cloudflare tunnel: a proxied DNS record for ${publicUrl}, an ingress rule for it to http://127.0.0.1:${observabilityPolicy.grafanaPort} on the hub host, and a running connector (docker logs personal-beszel-cloudflared-1 on the anchor). Then run homelab converge from the manager. The tailnet route is unaffected.`
  );
}

/** Converges VictoriaMetrics + Grafana on the anchor, native systemd units
 * (no Docker), and measures both health endpoints. Runs on the anchor's own
 * pull, beside the Beszel hub, until the cutover retires Beszel. */
export async function convergeObservabilityHub(
  root: string,
  definition: FleetDefinition,
  run: Runner,
  options: { receipts?: string; node?: string } = {}
): Promise<Check[]> {
  const node = options.node ?? definition.anchor;
  if (definition.services.monitoring.enabled === false) return [];
  if (node === undefined || !hostsHub(definition, node))
    return [
      failure(
        'observability:hub',
        'OBSERVABILITY_NOT_ANCHOR',
        'The observability hub runs on the anchor; run converge on the anchor.'
      ),
    ];
  const observability = resolve(root, 'ansible/observability');
  const result = await runAnsibleWithReceipt(
    run,
    'hub.yml',
    {
      cwd: observability,
      input: JSON.stringify(
        hubInput(
          definition,
          await grafanaPassword(run),
          await gatewayAdminToken(run)
        )
      ),
      timeoutMs: 600_000,
    },
    {
      name: 'observability-hub',
      sources: [observability],
      verify: () => verifyHealth(run),
      ...(options.receipts ? { directory: options.receipts } : {}),
    }
  );
  if (!result.ok)
    return [
      failure(
        'observability:hub',
        'OBSERVABILITY_HUB_INCOMPLETE',
        'The hub playbook did not apply on the anchor. Check outbound access to GitHub and dl.grafana.com for the pinned downloads, df -h /var/lib/homelab/anchor for free disk, and systemctl status victoriametrics.service grafana.service there. Preserve /var/lib/homelab/anchor/observability, then run homelab converge from the manager.'
      ),
    ];
  const health = await hubHealth(run);
  if (!health.victoriaMetrics || !health.grafana)
    return [
      failure(
        'observability:hub',
        'OBSERVABILITY_HUB_UNHEALTHY',
        hubUnhealthyRemedy(health, 'anchor')
      ),
    ];
  const checks: Check[] = [
    {
      id: 'observability:hub',
      status: 'pass',
      summary:
        'VictoriaMetrics and Grafana are healthy on the anchor, published privately on port 3000.',
    },
  ];
  const publicUrl = definition.services.monitoring.observabilityPublicUrl;
  if (publicUrl) checks.push(await publicEndpointCheck(run, publicUrl));
  return checks;
}

/** The same hub on the macOS manager of a fleet without an anchor, as
 * per-user launchd agents. */
export async function convergeManagerObservability(
  root: string,
  definition: FleetDefinition,
  run: Runner,
  options: { receipts?: string } = {}
): Promise<Check[]> {
  if (definition.services.monitoring.enabled === false) return [];
  if (definition.anchor !== undefined)
    return [
      failure(
        'observability:hub',
        'OBSERVABILITY_NOT_MANAGER',
        'The hub runs on the anchor in this fleet.'
      ),
    ];
  const observability = resolve(root, 'ansible/observability');
  const result = await runAnsibleWithReceipt(
    run,
    'hub-darwin.yml',
    {
      cwd: observability,
      input: JSON.stringify(
        hubInput(
          definition,
          await grafanaPassword(run),
          await gatewayAdminToken(run)
        )
      ),
      timeoutMs: 600_000,
    },
    {
      name: 'observability-hub-manager',
      sources: [observability],
      verify: () => verifyHealth(run),
      ...(options.receipts ? { directory: options.receipts } : {}),
    }
  );
  if (!result.ok)
    return [
      failure(
        'observability:hub',
        'OBSERVABILITY_HUB_INCOMPLETE',
        'The hub playbook did not apply on the manager. Check outbound access to GitHub and dl.grafana.com for the pinned downloads, df -h ~/Library/Application\\ Support for free disk, and launchctl print gui/$(id -u)/dev.homelab.victoriametrics and launchctl print gui/$(id -u)/dev.homelab.grafana there. Preserve ~/Library/Application Support/homelab-observability, then run homelab converge.'
      ),
    ];
  const health = await hubHealth(run);
  if (!health.victoriaMetrics || !health.grafana)
    return [
      failure(
        'observability:hub',
        'OBSERVABILITY_HUB_UNHEALTHY',
        hubUnhealthyRemedy(health, 'manager')
      ),
    ];
  const checks: Check[] = [
    {
      id: 'observability:hub',
      status: 'pass',
      summary:
        'VictoriaMetrics and Grafana are healthy on the manager, published privately on port 3000.',
    },
  ];
  const publicUrl = definition.services.monitoring.observabilityPublicUrl;
  if (publicUrl) checks.push(await publicEndpointCheck(run, publicUrl));
  return checks;
}

/** Stops the observability hub a worker still runs although it is no longer
 * the anchor; its data is kept. Silent where there is none. */
export async function retireObservability(
  root: string,
  run: Runner
): Promise<Check[]> {
  const found = await run([
    'systemctl',
    'is-enabled',
    'victoriametrics.service',
  ]);
  if (!found.ok) return [];
  const result = await runAnsible(run, 'retire.yml', {
    cwd: resolve(root, 'ansible/observability'),
    input: '{}',
    timeoutMs: 120_000,
  });
  return result.ok
    ? [
        {
          id: 'observability:hub',
          status: 'pass',
          summary:
            'This worker is no longer the anchor: its observability hub is stopped and its data kept.',
        },
      ]
    : [
        failure(
          'observability:hub',
          'OBSERVABILITY_RETIREMENT_FAILED',
          'This worker still runs the observability hub although it is no longer the anchor. On it run: sudo systemctl stop grafana.service victoriametrics.service && sudo systemctl disable grafana.service victoriametrics.service. Preserve /var/lib/homelab/anchor/observability, then run homelab converge from the manager.'
        ),
      ];
}

/** Installs node_exporter (and the GPU exporter on CUDA workers) on a Linux
 * worker, bound to its tailnet address. */
export async function convergeObservabilityAgent(
  root: string,
  definition: FleetDefinition,
  node: string,
  run: Runner
): Promise<Check[]> {
  if (definition.services.monitoring.enabled === false) return [];
  const worker = definition.workers.find(
    (entry) => entry.id === node && entry.network !== undefined
  );
  if (!worker) return [];
  const gpu = observabilityGpuTargets(definition).some(
    (target) => target.node === node
  );
  const result = await runAnsible(run, 'agent.yml', {
    cwd: resolve(root, 'ansible/observability'),
    input: JSON.stringify({
      obs_bind_address: worker.network!.tailscaleName,
      obs_gpu: gpu,
    }),
    timeoutMs: 300_000,
  });
  if (!result.ok)
    return [
      failure(
        'observability:agent',
        'OBSERVABILITY_AGENT_INCOMPLETE',
        `The exporter playbook did not apply on ${node}. Check sudo, outbound access to GitHub for the pinned downloads, and df -h / for free disk on ${node}, then run homelab converge from the manager.`
      ),
    ];
  return [await exporterCheck(run, node, worker.network!.tailscaleName, gpu)];
}

async function exporterCheck(
  run: Runner,
  node: string,
  bindAddress: string,
  gpu: boolean
): Promise<Check> {
  const services = gpu
    ? ['node-exporter.service', 'nvidia-gpu-exporter.service']
    : ['node-exporter.service'];
  for (const service of services) {
    const active = await run(['systemctl', 'is-active', service]);
    if (!active.ok)
      return failure(
        'observability:agent',
        'OBSERVABILITY_AGENT_STOPPED',
        `The exporter playbook applied on ${node} but ${service} is not active. On ${node} run: systemctl status ${service}; journalctl -u ${service} -n 100. Fix the service, then run homelab converge from the manager.`
      );
  }
  const probes: [string, number][] = [
    ['node_exporter', observabilityPolicy.nodePort],
  ];
  if (gpu) probes.push(['nvidia_gpu_exporter', observabilityPolicy.gpuPort]);
  for (const [name, port] of probes) {
    const answer = await run(
      [
        'curl',
        '-fsS',
        '--max-time',
        '10',
        '-o',
        '/dev/null',
        `http://${bindAddress}:${port}/metrics`,
      ],
      { timeoutMs: 15_000 }
    );
    if (!answer.ok)
      return failure(
        'observability:agent',
        'OBSERVABILITY_AGENT_UNREACHABLE',
        `The exporter playbook applied on ${node} but ${name} does not answer curl -fsS http://${bindAddress}:${port}/metrics. Check Tailscale is up on ${node} and that ${bindAddress} is this machine's tailnet address in fleet.json; then systemctl status ${name === 'node_exporter' ? 'node-exporter.service' : 'nvidia-gpu-exporter.service'} and journalctl -u ${name === 'node_exporter' ? 'node-exporter.service' : 'nvidia-gpu-exporter.service'} -n 100 on ${node}, and rerun homelab converge from the manager.`
      );
  }
  return {
    id: 'observability:agent',
    status: 'pass',
    summary: gpu
      ? 'node_exporter and the GPU exporter are active and answer on their tailnet address.'
      : 'node_exporter is enabled and active on its tailnet address.',
  };
}

/** Installs node_exporter on the macOS manager as a per-user launch agent. */
export async function installManagerObservability(
  root: string,
  definition: FleetDefinition,
  run: Runner
): Promise<Check[]> {
  if (definition.services.monitoring.enabled === false) return [];
  const result = await runAnsible(run, 'agent-darwin.yml', {
    cwd: resolve(root, 'ansible/observability'),
    input: JSON.stringify({
      obs_bind_address: definition.manager.network.tailscaleName,
    }),
    timeoutMs: 300_000,
  });
  if (!result.ok)
    return [
      failure(
        'observability:agent',
        'OBSERVABILITY_AGENT_INCOMPLETE',
        'The exporter playbook did not apply on the manager. Check outbound access to GitHub for the pinned download and launchctl print gui/$(id -u)/dev.homelab.node-exporter, then run homelab converge.'
      ),
    ];
  const bindAddress = definition.manager.network.tailscaleName;
  const answer = await run(
    [
      'curl',
      '-fsS',
      '--max-time',
      '10',
      '-o',
      '/dev/null',
      `http://${bindAddress}:${observabilityPolicy.nodePort}/metrics`,
    ],
    { timeoutMs: 15_000 }
  );
  if (!answer.ok)
    return [
      failure(
        'observability:agent',
        'OBSERVABILITY_AGENT_UNREACHABLE',
        `The exporter playbook applied but node_exporter does not answer curl -fsS http://${bindAddress}:${observabilityPolicy.nodePort}/metrics. Check Tailscale is up and that ${bindAddress} is the manager's tailnet address in fleet.json; then launchctl print gui/$(id -u)/dev.homelab.node-exporter, and rerun homelab converge.`
      ),
    ];
  return [
    {
      id: 'observability:agent',
      status: 'pass',
      summary: 'node_exporter is loaded and answers on the manager.',
    },
  ];
}
