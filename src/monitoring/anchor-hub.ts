import { resolve } from 'node:path';
import type { FleetDefinition } from '../definition';
import { secretVia } from '../fleet-config';
import { runAnsible } from '../platform/ansible';
import { runAnsibleWithReceipt } from '../platform/ansible-receipt';
import { WORKER_SECRETS_LOGIN } from '../secrets-blocked';
import { hubUrl } from '../topology';
import type { Check, CommandResult, Runner } from '../types';
import { privateHub, publicHubUrl } from './beszel';
import { failure, inspectRoute, tunnelToken } from './hub';
import { fleetCredentials } from './hub-access';
import type { HubLogin } from './hub-viewer';
import {
  HUB_ROUTE,
  autoLogin,
  backupVariables,
  credentialChecks,
  verifyHealth,
  type ManagerHubOptions,
} from './manager-hub';

/** Where `hub-anchor.yml` keeps the connector's token, readable by root. */
const TOKEN_FILE = '/var/lib/homelab/anchor/beszel-tunnel/token';
const HUB_CONTAINER = 'personal-beszel-hub-1';

export type AnchorHubOptions = Pick<
  ManagerHubOptions,
  'receipts' | 'viewer' | 'backups' | 'pause'
>;

/** Converges the Beszel hub on the anchor, from the anchor itself: the pinned
 * Compose hub, its public connector and its private route, with secrets read
 * by the anchor's own login. No manager takes part, so the hub is converged
 * and healed while the manager sleeps. A hub without data restores the newest
 * off-machine backup.
 */
export async function convergeAnchorHub(
  root: string,
  definition: FleetDefinition,
  run: Runner,
  options: AnchorHubOptions = {}
): Promise<Check[]> {
  const hub = privateHub(hubUrl(definition));
  if (Array.isArray(await route(hub, run)))
    return failure(
      'BESZEL_PRIVATE_ROUTE_CONFLICT',
      'Port 8443 of the anchor is owned by another Tailscale Serve handler, or its Serve status is unreadable. Review that route; do not reset Serve.'
    );
  const tunnel = await tunnelToken(run);
  const account = await fleetLogin(run);
  const monitoring = resolve(root, 'ansible/monitoring');
  const result = await runAnsibleWithReceipt(
    run,
    'hub-anchor.yml',
    {
      cwd: monitoring,
      input: JSON.stringify({
        beszel_hub_url: hub,
        beszel_public_url: publicHubUrl(),
        beszel_auto_login: autoLogin(),
        ...(tunnel ? { beszel_tunnel_token: tunnel } : {}),
        ...(account
          ? {
              beszel_fleet_identity: account.identity,
              beszel_fleet_password: account.password,
            }
          : {}),
        ...(await backupVariables(definition, run)),
      }),
      timeoutMs: 900_000,
    },
    {
      name: 'beszel-anchor-hub',
      sources: [monitoring, resolve(monitoring, '../macos/policy.json')],
      // A stopped hub or a lost route applies the playbook again.
      verify: async () =>
        (await verifyHealth(hub, run)) === null &&
        (await route(hub, run)) === true,
      ...(options.receipts ? { directory: options.receipts } : {}),
    }
  );
  if (!result.ok) return incomplete(result);
  if ((await route(hub, run)) !== true)
    return failure(
      'BESZEL_PRIVATE_ROUTE_UNVERIFIED',
      'The requested route was not observed after application. Allow Tailscale Serve (HTTPS certificates) for this tailnet, then run converge.'
    );
  const unhealthy = await verifyHealth(hub, run);
  if (unhealthy) return unhealthy;
  return [
    {
      id: 'beszel:hub',
      status: 'pass',
      summary: `The pinned hub on the anchor is healthy locally and at ${hub}.`,
    },
    ...(await credentialChecks(
      definition,
      run,
      { ...options, scheduled: true, loginOwner: WORKER_SECRETS_LOGIN },
      {
        tunnel,
        account,
        connector:
          tunnel !== null ||
          (await run(['sudo', '-n', 'test', '-s', TOKEN_FILE])).ok,
      }
    )),
  ];
}

/** Stops the hub a worker still runs although it is no longer the anchor;
 * nothing to report on a worker that never was. */
export async function retireAnchorHub(
  root: string,
  run: Runner,
  { keepConnector = false }: { keepConnector?: boolean } = {}
): Promise<Check[]> {
  const found = await run([
    'docker',
    'ps',
    '--all',
    '--filter',
    // Without Beszel a former anchor may hold the connector alone.
    keepConnector
      ? `name=^${HUB_CONTAINER}$`
      : 'name=^personal-beszel-(hub|cloudflared)-1$',
    '--format',
    '{{.Names}}',
  ]);
  if (!found.ok || !found.stdout.includes('personal-beszel-')) return [];
  const result = await runAnsible(run, 'hub-retire.yml', {
    cwd: resolve(root, 'ansible/monitoring'),
    input: JSON.stringify(keepConnector ? { beszel_keep_connector: true } : {}),
    timeoutMs: 180_000,
  });
  return result.ok
    ? [
        {
          id: 'beszel:hub',
          status: 'pass',
          summary: keepConnector
            ? 'This fleet no longer runs Beszel: its hub is stopped and its data kept.'
            : 'This worker is no longer the anchor: its hub is stopped and its data kept.',
        },
      ]
    : failure(
        'BESZEL_HUB_RETIREMENT_FAILED',
        `Two hubs split the public tunnel between them. On this worker run docker rm -f personal-beszel-cloudflared-1 ${HUB_CONTAINER}, then converge.`
      );
}

/** Keeps an enrolled agent on the hub's current address. */
export async function followHub(
  root: string,
  definition: FleetDefinition,
  run: Runner
): Promise<Check[]> {
  const enrolled = await run([
    'sudo',
    '-n',
    'cat',
    '/etc/personal-beszel/agent.env',
  ]);
  if (!enrolled.ok) return [];
  const hub = privateHub(hubUrl(definition));
  if (enrolled.stdout.split('\n').includes(`HUB_URL=${hub}`)) return [];
  const result = await runAnsible(run, 'agent-hub.yml', {
    cwd: resolve(root, 'ansible/monitoring'),
    input: JSON.stringify({ beszel_hub_url: hub }),
    timeoutMs: 120_000,
  });
  return [
    result.ok
      ? {
          id: 'beszel:service',
          status: 'pass',
          summary: `The agent now reports to the hub at ${hub}.`,
        }
      : {
          id: 'beszel:service',
          status: 'fail',
          summary: 'BESZEL_AGENT_HUB_UNCHANGED',
          remedy: {
            action: `The agent still reports to an earlier hub. Inspect beszel-agent.service and /etc/personal-beszel/agent.env on this worker, then run converge.`,
          },
        },
  ];
}

function incomplete(result: CommandResult): Check[] {
  const output = result.stdout + result.stderr;
  if (output.includes('BESZEL_HUB_UPGRADE_PENDING'))
    return failure(
      'BESZEL_HUB_UPGRADE_PENDING',
      'The anchor upgrades its hub only after an off-machine backup: declare services.monitoring.backups and make the fleet login readable on the anchor, then run converge.'
    );
  if (output.includes('BESZEL_ACCOUNT_REQUIRED'))
    return failure(
      'BESZEL_ACCOUNT_REQUIRED',
      'A new hub needs the fleet login (the secret monitoring-account-password) on the anchor. Run converge from the manager so it grants the anchor its secrets.'
    );
  if (output.includes('BESZEL_RESTORE_INCOMPLETE'))
    return failure(
      'BESZEL_RESTORE_INCOMPLETE',
      'The newest off-machine backup was not restored, so the public dashboard was not started. The next converge tries again; read docker logs personal-beszel-hub-1 on the anchor.'
    );
  return failure(
    'BESZEL_HUB_INSTALLATION_INCOMPLETE',
    'Inspect Docker, free disk and /var/lib/homelab/anchor on the anchor. Existing data is never deleted.'
  );
}

async function route(hub: string, run: Runner): Promise<boolean | Check[]> {
  const status = await run(['tailscale', 'serve', 'status', '--json']);
  return inspectRoute(status.ok ? status.stdout : '', hub, HUB_ROUTE);
}

async function fleetLogin(run: Runner): Promise<HubLogin | null> {
  const password = await secretVia(run)('monitoring-account-password');
  try {
    return password ? fleetCredentials(password) : null;
  } catch {
    return null;
  }
}
