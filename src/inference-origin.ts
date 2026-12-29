import { inferenceNodes } from './inference';
import { inferenceAdmission } from './workload-policy';
import { homedir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import type { FleetDefinition } from './definition';
import { secretVia } from './fleet-config';
import { runAnsible } from './platform/ansible';
import { runAnsibleWithReceipt } from './platform/ansible-receipt';
import { WORKER_SECRETS_LOGIN, unreadSecret } from './secrets-blocked';
import type { Check, Runner } from './types';

const CHECK = 'inference:origin';
const ORIGIN = 'homelab-inference-origin.service';
const TUNNEL = 'homelab-inference-tunnel.service';

/** Where `origins.yml` keeps the two credentials of an installed origin. */
const TUNNEL_FILE = '/etc/homelab-inference/tunnel-token';
const originFile = (): string =>
  join(homedir(), '.local/share/homelab/inference-edge/edge-origin-token');

interface Credentials {
  origin: string | null;
  tunnel: string | null;
}

/** Converges a worker's inference origin and its outbound tunnel, from the
 * worker itself on every pull, so a release reaches every origin and no
 * manager takes part. The credentials are read with the worker's own login;
 * a worker that may not read them keeps the ones it was installed with.
 */
export async function convergeInferenceOrigin(
  root: string,
  node: string,
  definition: Pick<FleetDefinition, 'services'> &
    Partial<Pick<FleetDefinition, 'workers'>>,
  { run, receipts }: { run: Runner; receipts?: string }
): Promise<Check[]> {
  const { inference } = definition.services;
  const placement = inference && inferenceNodes(inference)[node];
  if (inference?.gateway !== 'cloudflare-worker' || !placement)
    return retire(root, run);
  const secrets = secretVia(run);
  const credentials: Credentials = {
    origin: await secrets('inference-origin-token', node),
    tunnel: await secrets('inference-tunnel-token', node),
  };
  if (!(await complete(credentials, run)))
    return [
      await unreadSecret(
        secrets,
        {
          id: CHECK,
          status: 'fail',
          summary: 'INFERENCE_ORIGIN_CREDENTIALS_REQUIRED',
          remedy: {
            action:
              "Declare inference-origin-token and inference-tunnel-token in the secrets provider for this worker, and let the worker's own login read them, then run converge.",
          },
        },
        WORKER_SECRETS_LOGIN
      ),
    ];
  const sources = resolve(root, 'ansible/inference');
  const result = await runAnsibleWithReceipt(
    run,
    'origins.yml',
    {
      cwd: join(sources, 'edge'),
      input: JSON.stringify({
        edge_id: node,
        edge_user: userInfo().username,
        edge_node: {
          ...placement,
          ...inferenceAdmission(
            definition.workers?.find((worker) => worker.id === node)
          ),
        },
        edge_catalog: inference.catalog,
        ...variables(credentials),
      }),
      timeoutMs: 900_000,
    },
    {
      name: 'inference-origin',
      sources: [
        sources,
        ...(placement.managedNvidiaDriver
          ? [
              'policy.json',
              'tasks/release.yml',
              'tasks/install.yml',
              'tasks/snapshot.yml',
            ].map((file) => resolve(root, 'ansible/ubuntu', file))
          : []),
      ],
      // A stopped origin or connector applies the playbook again.
      verify: () => running(run),
      ...(receipts ? { directory: receipts } : {}),
    }
  );
  return [installation(result.ok && (await running(run)))];
}

/** Whether each credential was read, or is installed already. */
async function complete(
  { origin, tunnel }: Credentials,
  run: Runner
): Promise<boolean> {
  return (
    (origin !== null || (await run(['test', '-s', originFile()])).ok) &&
    (tunnel !== null ||
      (await run(['sudo', '-n', 'test', '-s', TUNNEL_FILE])).ok)
  );
}

/** Only what was read: the playbook leaves the other file as it is. */
const variables = ({ origin, tunnel }: Credentials): object => ({
  ...(origin ? { edge_origin_token: origin } : {}),
  ...(tunnel ? { edge_tunnel_token: tunnel } : {}),
});

const installation = (ok: boolean): Check =>
  ok
    ? {
        id: CHECK,
        status: 'pass',
        summary: 'The inference origin and its tunnel run on this worker.',
      }
    : {
        id: CHECK,
        status: 'fail',
        summary: 'INFERENCE_ORIGIN_INSTALLATION_INCOMPLETE',
        remedy: {
          action: `Inspect ${ORIGIN} (a user service), ${TUNNEL} and free disk on this worker, then run converge.`,
        },
      };

async function running(run: Runner): Promise<boolean> {
  return (
    (await run(['systemctl', 'is-active', '--quiet', TUNNEL])).ok &&
    (await run(['systemctl', '--user', 'is-active', '--quiet', ORIGIN])).ok
  );
}

/** Stops the origin of a worker that no longer has a placement; nothing to
 * report on a worker that never had one. */
async function retire(root: string, run: Runner): Promise<Check[]> {
  const installed = await run(['test', '-e', `/etc/systemd/system/${TUNNEL}`]);
  if (!installed.ok) return [];
  const result = await runAnsible(run, 'origins-retire.yml', {
    cwd: resolve(root, 'ansible/inference/edge'),
    input: JSON.stringify({ edge_user: userInfo().username }),
    timeoutMs: 180_000,
  });
  return [
    result.ok
      ? {
          id: CHECK,
          status: 'pass',
          summary:
            'This worker has no inference placement: its origin and tunnel are stopped and its models kept.',
        }
      : {
          id: CHECK,
          status: 'fail',
          summary: 'INFERENCE_ORIGIN_RETIREMENT_FAILED',
          remedy: {
            action: `This worker has no inference placement but still serves. Stop ${TUNNEL} and the user service ${ORIGIN} on it, then run converge.`,
          },
        },
  ];
}
