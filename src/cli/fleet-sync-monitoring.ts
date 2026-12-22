import pWaitFor from 'p-wait-for';
import type { FleetNode, Runner, Check } from '../types';
import type { FleetDefinition } from '../definition';
import { fleet } from '../fleet-config';
import { hubUrl, roleOf } from '../topology';
import { discoverTailnet } from '../tailscale';
import { fleetIdentity, hubAccess } from '../monitoring/hub-access';
import { ensureAlerts } from '../monitoring/alerts';
import { enrollBeszel } from '../monitoring/enroll';
import { verifyBeszel } from '../monitoring/beszel';
import { installRemoteAgent } from '../monitoring/remote';
import { installManagerAgent } from '../monitoring/manager-agent';
import { SECRET_READ_BLOCKED, blockedBySecretsLogin } from '../secrets-blocked';

export interface MonitoringDependencies {
  access?: typeof hubAccess;
  sampleDeadlineMs?: number;
}

/** Enrolls one worker's Beszel agent against the fleet's hub. Called
 * after source bootstrap, only under approved manager application.
 */
export function synchronizeMonitoringWith(
  dependencies: MonitoringDependencies = {}
) {
  return async function synchronize(
    node: FleetNode,
    definition: FleetDefinition,
    revision: string,
    run: Runner
  ): Promise<Check[]> {
    if (definition.services.monitoring.enabled === false) return [];
    try {
      return await enrollWorker(node, definition, {
        revision,
        run,
        ...dependencies,
      });
    } catch (error) {
      return unavailable(errorCode(error));
    }
  };
}
export const synchronizeMonitoring = synchronizeMonitoringWith();

/** Pull workers cannot attest to what the private hub actually received, and
 * hold no login that could set their alerts there: the manager does both.
 */
export async function convergePulledMonitoring(
  node: string,
  definition: FleetDefinition,
  run: Runner,
  dependencies: MonitoringDependencies = {}
): Promise<Check[]> {
  if (definition.services.monitoring.enabled === false) return [];
  try {
    const hub = hubUrl(definition);
    const access = await (dependencies.access ?? hubAccess)(hub, run);
    const { checks } = await verifyBeszel(hub, node, access.request);
    return [...checks, await ensureAlerts(access.request, node)];
  } catch (error) {
    return unavailable(errorCode(error));
  }
}

/** The manager is always a monitored system on the fleet's hub: after the hub
 * converges, converge enrolls the manager like a worker, but installs its
 * agent locally as a per-user launch agent (no SSH, no sudo).
 */
export async function enrollManagerMonitoring(
  definition: FleetDefinition,
  workspace: string,
  run: Runner,
  dependencies: MonitoringDependencies & {
    install?: typeof installManagerAgent;
  } = {}
): Promise<Check[]> {
  const { manager } = definition;
  try {
    const hub = hubUrl(definition);
    if (!(await hubReachable(hub, run))) {
      const checks = unavailable('BESZEL_HUB_UNREACHABLE');
      // An anchor converges after the manager, from what the manager is about
      // to publish: its hub being away must not hold that back.
      return definition.anchor === undefined
        ? checks
        : checks.map((check) => ({ ...check, status: 'warn' as const }));
    }
    const access = await (dependencies.access ?? hubAccess)(hub);
    const enrollment = await enrollBeszel(
      {
        node: manager.id,
        host: manager.network.tailscaleName,
        hub,
        userId: access.userId,
      },
      access.request
    );
    const checks = await (dependencies.install ?? installManagerAgent)(
      workspace,
      { node: manager.id, enrollment },
      run
    );
    if (checks.some((check) => check.status === 'fail')) return checks;
    const evidence = await waitForSample(
      hub,
      manager.id,
      access.request,
      dependencies.sampleDeadlineMs ?? 90_000
    );
    return [
      ...checks,
      ...evidence.checks,
      await ensureAlerts(access.request, manager.id),
    ];
  } catch (error) {
    return unavailable(errorCode(error));
  }
}

async function enrollWorker(
  node: FleetNode,
  definition: FleetDefinition,
  context: MonitoringDependencies & { revision: string; run: Runner }
): Promise<Check[]> {
  const { revision, run } = context;
  if (roleOf(definition, node.id) !== 'worker')
    return unavailable('BESZEL_NOT_ENROLLED');
  const hub = hubUrl(definition);
  if (!(await hubReachable(hub, run)))
    return unavailable('BESZEL_HUB_UNREACHABLE');
  const tailnet = await discoverTailnet(run);
  const target = tailnet.computers.find((peer) => peer.id === node.tailscaleId);
  if (!target) return unavailable('BESZEL_NODE_TAILNET_REQUIRED');
  const access = await (context.access ?? hubAccess)(hub);
  const enrollment = await enrollBeszel(
    { node: node.id, host: target.dns, hub, userId: access.userId },
    access.request
  );
  const checks = await installRemoteAgent(node, revision, enrollment, run);
  if (checks.some((check) => check.status === 'fail')) return checks;
  const evidence = await waitForSample(
    hub,
    node.id,
    access.request,
    context.sampleDeadlineMs ?? 90_000
  );
  return [
    ...checks,
    ...evidence.checks,
    await ensureAlerts(access.request, node.id),
  ];
}

const PASSTHROUGH = [
  SECRET_READ_BLOCKED,
  'BESZEL_ACCOUNT_REQUIRED',
  'BESZEL_ACCOUNT_INVALID',
  'BESZEL_AUTH_REQUIRED',
  'BESZEL_API_UNAVAILABLE',
];
function errorCode(error: unknown): string {
  return error instanceof Error && PASSTHROUGH.includes(error.message)
    ? error.message
    : 'BESZEL_ENROLLMENT_INCOMPLETE';
}

async function hubReachable(hub: string, run: Runner): Promise<boolean> {
  const probe = await run(
    [
      'curl',
      '-fsS',
      '--max-time',
      '10',
      '-o',
      '/dev/null',
      `${hub}/api/health`,
    ],
    { timeoutMs: 15_000 }
  );
  return probe.ok;
}

const remedies = (): Record<string, string> => ({
  BESZEL_ACCOUNT_REQUIRED: `The hub rejected the fleet login ${fleetIdentity()}. A new hub creates it on first start from BESZEL_FLEET_AUTH; an older hub needs it once, by its superuser, as a verified users record with that Vault password. Never paste the password on a command line.`,
  BESZEL_HUB_UNREACHABLE:
    fleet.anchor === undefined
      ? 'The hub runs on the manager; keep it awake and Docker Desktop running, then rerun converge from the manager so it converges the hub first.'
      : `The hub runs on the anchor ${fleet.anchor}, which converges it by itself. Read journalctl -u homelab-worker-pull there, then rerun converge.`,
  BESZEL_NODE_TAILNET_REQUIRED:
    'The worker is not visible on the tailnet. Sign it in to Tailscale and record its tailscaleId in the local roster, then rerun converge.',
  BESZEL_NOT_ENROLLED:
    'Only workers declared in fleet.json run the agent over SSH; converge installs the manager’s own agent locally after its hub.',
});
function unavailable(code: string): Check[] {
  // The hub login could not be read: the manager's own login owns that.
  if (code === SECRET_READ_BLOCKED)
    return [blockedBySecretsLogin('beszel:enrollment', 'fail')];
  return [
    {
      id: 'beszel:enrollment',
      status: 'fail',
      summary: code,
      remedy: {
        action:
          remedies()[code] ??
          'Verify the private hub is running and the manager has BESZEL_FLEET_AUTH through existing Vault authorization. The normal hub account must access these systems. Inspect duplicate registration/host conflicts before retry; no token or raw response is printed.',
      },
    },
  ];
}

async function waitForSample(
  hub: string,
  node: string,
  request: Parameters<typeof verifyBeszel>[2],
  deadlineMs: number
) {
  let evidence = await verifyBeszel(hub, node, request);
  if (
    deadlineMs > 0 &&
    evidence.checks.some((check) => check.summary === 'BESZEL_METRICS_STALE')
  ) {
    await pWaitFor(
      async () => {
        evidence = await verifyBeszel(hub, node, request);
        return !evidence.checks.some(
          (check) => check.summary === 'BESZEL_METRICS_STALE'
        );
      },
      { interval: 10_000, timeout: deadlineMs }
    ).catch(() => undefined);
  }
  return evidence;
}
