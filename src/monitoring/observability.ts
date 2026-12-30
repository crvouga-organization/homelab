import { resolve } from 'node:path';
import type { FleetDefinition } from '../definition';
import { secretVia } from '../fleet-config';
import { runAnsible } from '../platform/ansible';
import { runAnsibleWithReceipt } from '../platform/ansible-receipt';
import { hostsHub } from '../topology';
import type { Check, Runner } from '../types';

/** One machine the hub scrapes, by its tailnet address. */
export interface ObservabilityTarget {
  node: string;
  address: string;
}

/** Whether an address is a tailnet DNS name or an IPv4 literal. Exporters
 * bind only to such an address, never to all interfaces. */
export function isTailnetAddress(address: string): boolean {
  if (/^([a-z0-9.-]+\.)?([a-z0-9.-]+\.)?ts\.net$/.test(address)) return true;
  const octets = address.split('.');
  if (octets.length !== 4) return false;
  const octet = /^(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])$/;
  return (
    /^(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]?)$/.test(octets[0]!) &&
    octets.slice(1).every((part) => octet.test(part))
  );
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

/** The gateway's /prometheus is loopback-only on the manager, so only a hub
 * on the manager (a fleet without an anchor) can scrape it. */
export function observabilityGatewayTargets(
  definition: FleetDefinition
): ObservabilityTarget[] {
  return definition.anchor === undefined && definition.services.inference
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

async function verifyHealth(run: Runner): Promise<boolean> {
  const probe = (url: string) =>
    run(['curl', '-fsS', '--max-time', '10', '-o', '/dev/null', url], {
      timeoutMs: 15_000,
    });
  return (
    (await probe('http://127.0.0.1:8428/health')).ok &&
    (await probe('http://127.0.0.1:3000/api/health')).ok
  );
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
  let code = 0;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await pause();
    const answer = await run(
      [
        'curl',
        '-sS',
        '-o',
        '/dev/null',
        '-w',
        '%{http_code}',
        '--max-time',
        '10',
        `${publicUrl}/api/health`,
      ],
      { timeoutMs: 15_000 }
    );
    code = answer.ok ? Number(answer.stdout.trim()) || 0 : 0;
    if (code > 0 && code < 500) break;
  }
  if (code > 0 && code < 500)
    return {
      id: 'observability:public-endpoint',
      status: 'pass',
      summary: `The public Grafana origin ${publicUrl} answers (HTTP ${code}).`,
    };
  return failure(
    'observability:public-endpoint',
    'OBSERVABILITY_PUBLIC_ENDPOINT_OFFLINE',
    `${publicUrl} answered ${code === 0 ? 'nothing' : `HTTP ${code}`}. Add a Cloudflare tunnel ingress rule for ${publicUrl} to http://127.0.0.1:3000 on the hub host and a proxied DNS record for it, then run converge. The tailnet route is unaffected.`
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
        'Inspect the pinned downloads, systemd units and free disk on the anchor; preserve /var/lib/homelab/anchor/observability.'
      ),
    ];
  if (!(await verifyHealth(run)))
    return [
      failure(
        'observability:hub',
        'OBSERVABILITY_HUB_UNHEALTHY',
        'The hub playbook applied but a health endpoint did not answer. Inspect victoriametrics.service and grafana.service on the anchor.'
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
        'Inspect the pinned downloads, launchd agents and free disk on the manager; preserve ~/Library/Application Support/homelab-observability.'
      ),
    ];
  if (!(await verifyHealth(run)))
    return [
      failure(
        'observability:hub',
        'OBSERVABILITY_HUB_UNHEALTHY',
        'The hub playbook applied but a health endpoint did not answer. Inspect dev.homelab.victoriametrics and dev.homelab.grafana on the manager.'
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
          'Stop victoriametrics.service and grafana.service on this worker, then converge.'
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
  const result = await runAnsible(run, 'agent.yml', {
    cwd: resolve(root, 'ansible/observability'),
    input: JSON.stringify({
      obs_bind_address: worker.network!.tailscaleName,
      obs_gpu: observabilityGpuTargets(definition).some(
        (target) => target.node === node
      ),
    }),
    timeoutMs: 300_000,
  });
  if (!result.ok)
    return [
      failure(
        'observability:agent',
        'OBSERVABILITY_AGENT_INCOMPLETE',
        'Inspect sudo, pinned artifact access and free disk on the worker, then rerun converge.'
      ),
    ];
  const active = await run(['systemctl', 'is-active', 'node-exporter.service']);
  return [
    {
      id: 'observability:agent',
      status: active.ok ? 'pass' : 'fail',
      summary: active.ok
        ? 'node_exporter is enabled and active on its tailnet address.'
        : 'OBSERVABILITY_AGENT_STOPPED',
    },
  ];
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
  return result.ok
    ? [
        {
          id: 'observability:agent',
          status: 'pass',
          summary: 'node_exporter is loaded on the manager.',
        },
      ]
    : [
        failure(
          'observability:agent',
          'OBSERVABILITY_AGENT_INCOMPLETE',
          'Inspect the launch agent dev.homelab.node-exporter on the manager, then rerun converge.'
        ),
      ];
}
