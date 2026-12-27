import { managedConnectOrigin, sshTarget } from '../definition';
import { mapBounded } from '../report';
import { workerRouteChecks } from '../worker-route-checks';
import { listT3Links, verifyT3Linked } from '../t3-linked-check';
import { verifyT3Endpoint } from '../t3-endpoint';
import type { Check, NodeReport, Runner } from '../types';
import { fleet as definition } from '../fleet-config';
import { enrolledRoster } from '../enrolled-roster';
import { readParked } from '../state/workers';
import { discoverTailnet, type Tailnet } from '../tailscale';
import type { FleetNode } from '../types';
import {
  publicHubUrl,
  verifyBeszel,
  type BeszelRequest,
} from '../monitoring/beszel';
import { hubAccess } from '../monitoring/hub-access';
import { hubUrl, singletonHost } from '../topology';
import { leftoverSystems, listSystems } from '../monitoring/systems';
import { blockedBySecretsLogin, blockedCode } from '../secrets-blocked';

export interface DashboardAccess {
  (hub: string): Promise<{ request: BeszelRequest }>;
}

/** The hub runs on the host of the singleton services, reached by its
 * MagicDNS name. */
export function dashboardUrl(tailnet: Tailnet): string | null {
  const canonical = definition;
  if (canonical.services.monitoring.enabled === false) return null;
  const visible = tailnet.computers.some(
    (computer) =>
      computer.dns.replace(/\.$/, '') === singletonHost(canonical).tailscaleName
  );
  return visible ? hubUrl(canonical) : null;
}

/** Centralized dashboard evidence for every canonical worker: the hub must answer
 * privately, and each node must be registered, connected and reporting fresh
 * samples. A missing manager Vault session is reported, never silently passed.
 */
export async function appendDashboardEvidence(
  reports: NodeReport[],
  tailnet: Tailnet,
  options: { access?: DashboardAccess; fetcher?: typeof fetch } = {}
): Promise<string | null> {
  if (definition.services.monitoring.enabled === false) return null;
  const hub = dashboardUrl(tailnet);
  const dashboard: NodeReport = { node: 'dashboard', checks: [] };
  reports.push(dashboard);
  if (!hub) {
    dashboard.checks.push(
      fail(
        'beszel:hub',
        'BESZEL_HUB_SELECTION_REQUIRED',
        `The hub runs on ${singletonHost(definition).id}, which is not visible in Tailscale. Start it and reconnect it to the tailnet.`
      )
    );
    return null;
  }
  const fetcher = options.fetcher ?? fetch;
  const [privateCheck, publicCheck] = await Promise.all([
    hubReachable(hub, fetcher),
    publicEndpoint(fetcher),
    nodeEvidence(reports, dashboard, hub, options.access ?? hubAccess),
  ]);
  dashboard.checks.unshift(privateCheck, publicCheck);
  return hub;
}

async function nodeEvidence(
  reports: NodeReport[],
  dashboard: NodeReport,
  hub: string,
  access: DashboardAccess
): Promise<void> {
  const canonical = definition;
  try {
    const { request } = await access(hub);
    // The hub version is shared by this audit. Registration and metrics are
    // specific to each worker, even if several lookups finish out of order.
    let info: Promise<unknown> | undefined;
    const read: BeszelRequest = (path) =>
      path === '/api/beszel/info' ? (info ??= request(path)) : request(path);
    const results = await mapBounded(canonical.workers, async (machine) => ({
      machine,
      evidence: await verifyBeszel(hub, machine.id, read),
    }));
    for (const { machine, evidence } of results) {
      const report =
        reports.find(
          (entry) =>
            entry.node === machine.network?.tailscaleName ||
            entry.node === machine.id
        ) ?? dashboard;
      report.checks.push(...evidence.checks);
    }
    dashboard.checks.push(...(await leftovers(request)));
  } catch (error) {
    if (blockedCode(error)) {
      dashboard.checks.push(blockedBySecretsLogin('beszel:access', 'skip'));
      return;
    }
    dashboard.checks.push({
      id: 'beszel:access',
      status: 'skip',
      summary:
        error instanceof Error && error.message.startsWith('BESZEL_')
          ? error.message
          : 'BESZEL_ACCOUNT_REQUIRED',
      remedy: {
        action:
          'Authenticate this manager to Vault so BESZEL_FLEET_AUTH can be read, then rerun check --workers. Node registration and metric freshness are unverified until then.',
      },
    });
  }
}

/** Systems the hub watches that no declared worker (parked ones included)
 * and not the manager is named after. A hub whose list cannot be read says
 * nothing here; its access is reported above.
 */
async function leftovers(request: BeszelRequest): Promise<Check[]> {
  try {
    return leftoverSystems(await listSystems(request), [
      definition.manager.id,
      ...definition.workers.map((worker) => worker.id),
    ]);
  } catch {
    return [];
  }
}

async function hubReachable(
  hub: string,
  fetcher: typeof fetch
): Promise<Check> {
  try {
    const response = await fetcher(`${hub}/api/health`, {
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    if (response.ok)
      return {
        id: 'beszel:hub',
        status: 'pass',
        summary: `Dashboard answers privately at ${hub}.`,
      };
  } catch {
    /* Connection details are not evidence; fall through. */
  }
  return fail(
    'beszel:hub',
    'BESZEL_HUB_UNREACHABLE',
    `The private dashboard did not answer at ${hub}/api/health. ${definition.anchor === undefined ? 'The hub runs on the manager: keep it awake with Docker Desktop running, then run homelab converge there.' : `The hub runs on the anchor ${definition.anchor}: check that it is on, then run homelab converge --node ${definition.anchor}.`}`
  );
}

/** The Cloudflare hostname is convenience access; the private hub stays canonical,
 * so an offline connector warns instead of failing the audit.
 */
async function publicEndpoint(fetcher: typeof fetch): Promise<Check> {
  try {
    const response = await fetcher(`${publicHubUrl()}/api/health`, {
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    if (response.ok)
      return {
        id: 'beszel:public-endpoint',
        status: 'pass',
        summary: `Dashboard answers publicly at ${publicHubUrl()}.`,
      };
  } catch {
    /* Connection details are not evidence; fall through. */
  }
  return {
    id: 'beszel:public-endpoint',
    status: 'warn',
    summary: 'BESZEL_PUBLIC_ENDPOINT_OFFLINE',
    remedy: {
      action: `${publicHubUrl()} did not answer. Create the Cloudflare tunnel and store its token in the fleet's secrets, then run converge so the hub starts its Cloudflare connector. The private dashboard is unaffected.`,
    },
  };
}

function fail(id: string, summary: string, action: string): Check {
  return { id, status: 'fail', summary, remedy: { action } };
}

/** Explicit developer scope; the ordinary health command still audits all peers. */
export function managedHealthScope(
  tailnet: Tailnet,
  roster: FleetNode[],
  includeManager = true
) {
  // A parked worker is off on purpose: it is not audited, not missing and
  // its device is not expected online (check lists it as parked).
  const parked = readParked();
  const canonical = {
    ...definition,
    workers: definition.workers.filter((entry) => !parked[entry.id]),
  };
  const declared = roster.filter((node) =>
    canonical.workers.some((entry) => entry.id === node.id)
  );
  const nodes = declared.length
    ? enrolledRoster(canonical, { version: 1, nodes: declared }).nodes
    : [];
  const computers = tailnet.computers.filter(
    (peer) =>
      (includeManager && peer.self) ||
      canonical.workers.some(
        (node) =>
          peer.dns === node.network?.tailscaleName ||
          peer.dns.split('.')[0] === node.ssh ||
          nodes.some(
            (entry) => entry.id === node.id && entry.tailscaleId === peer.id
          )
      )
  );
  const missing = canonical.workers.filter(
    (node) => !nodes.some((entry) => entry.id === node.id)
  );
  return {
    nodes,
    tailnet: {
      ...tailnet,
      computers,
      checks: [
        ...tailnet.checks,
        ...missing.map((node) => ({
          id: `fleet:enrollment:${node.id}`,
          status: 'fail' as const,
          summary:
            'Canonical developer node lacks a verified SSH/check-out registration.',
          remedy: {
            action: `Enroll ${node.id} with homelab enroll, or use interactive converge enrollment.`,
          },
        })),
      ],
    },
    excluded: tailnet.computers
      .filter((peer) => !computers.includes(peer))
      .map((peer) => peer.dns),
  };
}

export async function appendManagerLinks(
  reports: NodeReport[],
  registered: FleetNode[],
  run: Runner,
  request: Parameters<typeof verifyT3Endpoint>[2] = fetch
): Promise<void> {
  const targets = registered.flatMap((node) => {
    const machine = definition.workers.find((entry) => entry.id === node.id);
    const report = reports.find(
      (entry) =>
        entry.node === machine?.network?.tailscaleName || entry.node === node.id
    );
    return report ? [{ node, report }] : [];
  });
  if (!targets.length) return;
  // Take fresh manager inventories once for this report. Every endpoint
  // and enrolled identity still gets its own independent checks.
  const tailnet = await discoverTailnet(run);
  let links: Promise<unknown[]> | undefined;
  const list = () => (links ??= listT3Links(run));
  await mapBounded(targets, async ({ node, report }) => {
    const [endpoint, linked] = await Promise.all([
      verifyT3Endpoint(node, tailnet, request),
      verifyT3Linked(node, run, { list }),
    ]);
    report.checks.push(...endpoint, linked);
  });
}

/** Each active worker gets route checks, even when discovery or SSH fails. */
export async function appendWorkerRoutes(
  reports: NodeReport[],
  registered: FleetNode[],
  tailnet: Tailnet,
  run: Runner
): Promise<void> {
  const parked = readParked();
  const workers = definition.workers.filter((worker) => !parked[worker.id]);
  const evidence = await mapBounded(workers, async (worker) => {
    const node = registered.find((entry) => entry.id === worker.id);
    const name = worker.network?.tailscaleName;
    const peer = tailnet.computers.find(
      (entry) =>
        !entry.self &&
        (node?.tailscaleId ? entry.id === node.tailscaleId : entry.dns === name)
    );
    const dns = [name, peer?.dns]
      .map((host) => host?.toLowerCase())
      .find((host) => host && /^[a-z0-9.-]+\.ts\.net$/.test(host));
    const privateOrigin = dns ? `https://${dns}` : undefined;
    const tailnetTarget = peer?.ips[0] ?? dns;
    const connectOrigin = managedConnectOrigin(worker);
    const checks = await workerRouteChecks(
      {
        id: worker.id,
        ssh: sshTarget(worker),
        ...(tailnetTarget ? { tailnetTarget } : {}),
        ...(privateOrigin ? { privateOrigin } : {}),
        ...(connectOrigin ? { t3ConnectOrigin: connectOrigin } : {}),
        ...(node?.t3EnvironmentId
          ? { t3EnvironmentId: node.t3EnvironmentId }
          : {}),
      },
      run
    );
    return { worker, peer, name, checks };
  });
  for (const { worker, peer, name, checks } of evidence) {
    const report =
      reports.find((entry) => entry.node === worker.id) ??
      reports.find((entry) => entry.node === (peer?.dns ?? name));
    const reachability = checks[0]!.result;
    const readiness =
      reachability === 'pass'
        ? checks.every(
            (check) =>
              check.status === 'pass' ||
              (check.status === 'skip' && check.required === false)
          )
          ? 'ready'
          : 'degraded'
        : reachability === 'unavailable'
          ? 'unavailable'
          : 'unreachable';
    if (report) {
      report.checks.push(...checks);
      report.routeReadiness = readiness;
    } else {
      reports.push({ node: worker.id, checks, routeReadiness: readiness });
    }
  }
}
