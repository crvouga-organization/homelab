import { inferenceNodes, originSecrets } from './inference';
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

/** Where `origins.yml` keeps the credentials of an installed origin. */
const TUNNEL_FILE = '/etc/homelab-inference/tunnel-token';
const originFile = (): string =>
  join(homedir(), '.local/share/homelab/inference-edge/edge-origin-token');

/** The unit every origin has, so it marks a worker that runs one. */
const originUnit = (): string =>
  join(homedir(), '.config/systemd/user', ORIGIN);

interface Credentials {
  origin: string | null;
  /** Undefined for an origin that is to have no tunnel. */
  tunnel: string | null | undefined;
}

/** What an installed origin does now. `held`: it serves, and something on
 * the worker itself keeps its tunnel closed. */
type State = 'serves' | 'held' | 'incomplete';

/** Converges a worker's inference origin and its outbound tunnel, if it is to
 * have one, from the worker itself on every pull, so a release reaches every
 * origin and no manager takes part. The credentials are read with the
 * worker's own login; a worker that may not read them keeps the ones it was
 * installed with.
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
  if (!inference?.gateway || !placement) return retire(root, run);
  const tunnelled = inference.gateway !== 'private';
  const secrets = secretVia(run);
  const credentials: Credentials = {
    origin: await secrets('inference-origin-token', node),
    tunnel: tunnelled
      ? await secrets('inference-tunnel-token', node)
      : undefined,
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
            action: `Declare ${originSecrets(inference).join(' and ')} in the secrets provider for this worker, and let the worker's own login read what it declares, then run converge.`,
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
        edge_tunnel: tunnelled,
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
      // A stopped origin or connector applies the playbook again, and so
      // does a tunnel to an origin that is to stay private.
      verify: async () => (await state(run, tunnelled)) !== 'incomplete',
      ...(receipts ? { directory: receipts } : {}),
    }
  );
  return [
    result.ok
      ? installation(await state(run, tunnelled), tunnelled)
      : INCOMPLETE,
  ];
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

const INCOMPLETE: Check = {
  id: CHECK,
  status: 'fail',
  summary: 'INFERENCE_ORIGIN_INSTALLATION_INCOMPLETE',
  remedy: {
    action: `Inspect ${ORIGIN} (a user service), ${TUNNEL} and free disk on this worker, then run converge. A program put in the origin's place has to refuse a caller without a credential, with 401 or 403.`,
  },
};

/** The closed way in is the safe one: this worker is as good as before, so
 * neither it nor the release it proves for the others fails on it. */
const HELD: Check = {
  id: CHECK,
  status: 'warn',
  required: false,
  summary: 'INFERENCE_TUNNEL_HELD',
  remedy: {
    action: `A start condition on this worker keeps ${TUNNEL} closed, so the public gateway cannot reach its models. To keep them private, declare services.inference.gateway "private" in fleet.json. To open the tunnel again, remove the condition (systemctl cat ${TUNNEL} names its file), then run converge.`,
  },
};

function installation(now: State, tunnelled: boolean): Check {
  if (now === 'incomplete') return INCOMPLETE;
  if (now === 'held') return HELD;
  return {
    id: CHECK,
    status: 'pass',
    summary: tunnelled
      ? 'The inference origin and its tunnel run on this worker.'
      : 'The inference origin runs on this worker, with no tunnel to it.',
  };
}

async function state(run: Runner, tunnelled: boolean): Promise<State> {
  const open = (await run(['systemctl', 'is-active', '--quiet', TUNNEL])).ok;
  if (!(await run(['systemctl', '--user', 'is-active', '--quiet', ORIGIN])).ok)
    return 'incomplete';
  if (open === tunnelled) return 'serves';
  return tunnelled && (await held(run)) ? 'held' : 'incomplete';
}

/** Whether somebody added a start condition to the tunnel that does not hold:
 * systemd's own way to keep a unit from starting, which outlasts a restart.
 * Evaluated anew, as systemd forgets the answer it gave a stopped unit.
 */
async function held(run: Runner): Promise<boolean> {
  const { stdout, stderr } = await run([
    'systemd-analyze',
    'condition',
    `--unit=${TUNNEL}`,
  ]);
  return `${stdout}${stderr}`.includes('Conditions failed.');
}

/** Stops the origin of a worker that no longer has a placement; nothing to
 * report on a worker that never had one. */
async function retire(root: string, run: Runner): Promise<Check[]> {
  if (!(await run(['test', '-e', originUnit()])).ok) return [];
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
