import {
  renames,
  renameWorker,
  type Rename,
} from '../../bootstrap/worker-renames';
import {
  installedDefinition,
  parseDefinition,
  sshTarget,
  type FleetDefinition,
  type MachineDefinition,
} from '../definition';
import { FleetUsageError } from '../errors';
import {
  definitionSource,
  fleet,
  fleetJson,
  reloadFleet,
  secret,
} from '../fleet-config';
import { githubPolicy } from '../github/policy';
import { originSecrets } from '../inference';
import type { HubRequest } from '../monitoring/enroll';
import { hubAccess } from '../monitoring/hub-access';
import { renameSystem } from '../monitoring/systems';
import { releaseIdentity } from '../package-info';
import {
  pullStore,
  readCurrentPointer,
  readDeploymentManifest,
  readWorkerStatus,
  republishConfiguration,
  type PullStore,
} from '../pull/store';
import {
  sha256Hex,
  workerStatusObjectKey,
  type WorkerDeploymentManifest,
} from '../pull/types';
import { runCommand } from '../runner';
import type { SecretName, SecretsProvider } from '../secrets';
import { unreadSecret } from '../secrets-blocked';
import { declaredConnection, renderKnownHosts } from '../ssh-connection';
import { replicaCheck } from '../state/check';
import { connection } from '../state/connection';
import { databasePath } from '../state/paths';
import { renameInState } from '../state/rename';
import { readDocument } from '../state/store';
import { stateContext, type StateContext } from '../state/sync';
import { readParked, readPins } from '../state/workers';
import { hubUrl, runsBeszel } from '../topology';
import type { Check, FleetNode, Runner } from '../types';
import { usesVault } from '../vault-config';
import {
  issuedAccessor,
  issueWorkerToken,
  revokeWorkerToken,
} from '../worker-credentials';
import type { CommandOutcome } from './contracts';
import { onHub, outcome, planned, preview } from './fleet-node-lifecycle';
import { managerIdentity } from './fleet-sync-manager';
import { deliverWorkerToken, sessionAccessor } from './fleet-sync-vault';
import { readRoster } from './roster';

export interface NodeRenameOptions {
  from?: string;
  to?: string;
  apply?: boolean;
  yes?: boolean;
}

export interface NodeRenameServices {
  run: Runner;
  /** The roster: the fleet state's, or a file `--config` names. */
  roster: string;
  definition: () => FleetDefinition;
  /** Reads the configuration again after the fleet state changed. */
  reload: () => void;
  /** Whether the configuration is kept in the fleet state, where this command
   * can change it, and not in a file of the operator's project.
   */
  stored: () => boolean;
  vault: () => boolean;
  secrets: SecretsProvider;
  state: () => StateContext;
  deployments: () => PullStore | null;
  /** The commit this homelab was published from. */
  revision: () => string | null;
  monitoring?: () => Promise<HubRequest>;
}

export function renameServices(roster: string): NodeRenameServices {
  return {
    run: runCommand,
    roster,
    definition: () => fleet,
    reload: reloadFleet,
    stored: () => definitionSource().kind === 'state',
    vault: usesVault,
    secrets: secret,
    state: () => stateContext(runCommand),
    deployments: () => pullStore(connection().bucket),
    revision: () => releaseIdentity().revision,
    ...(runsBeszel(fleet)
      ? { monitoring: async () => (await hubAccess(hubUrl(fleet))).request }
      : {}),
  };
}

const ID = /^[a-z][a-z0-9-]{0,62}$/;

function requested({ from, to }: NodeRenameOptions): Rename {
  if (!from || !to || !ID.test(from) || !ID.test(to) || from === to)
    throw new FleetUsageError(
      'rename needs --from and --to, two different ids of lowercase letters, digits and hyphens.'
    );
  return { from, to };
}

const refused = (summary: string, action: string): Check => ({
  id: 'rename:preflight',
  status: 'fail',
  summary,
  remedy: { action: `Nothing was changed. ${action}` },
});

/** Gives a machine another id. For a worker: the fleet state in one change,
 * then a deployment the worker still takes under its old id and that rewrites
 * it to the new one, a Vault token under the new id, and only once the worker
 * is seen to use that token the revocation of the old one. Every step looks
 * before it acts, so the command is run again after an interruption, and to
 * finish once the worker has reported under its new id. Preview until --apply
 * --yes.
 */
export async function fleetNodeRename(
  options: NodeRenameOptions,
  services: NodeRenameServices
): Promise<CommandOutcome> {
  const rename = requested(options);
  const definition = services.definition();
  if (namesManager(rename, definition))
    return renameManager(rename, options, services);
  const plan = await planRename(rename, services);
  if ('status' in plan) return outcome('rename', rename.to, [plan], false);
  if (preview(options))
    return outcome('rename', rename.to, steps(rename, services), false);
  return outcome('rename', rename.to, await carryOut(plan, services), true);
}

/** The manager under its old id, or under its new one when fleet.json has it. */
const namesManager = ({ from, to }: Rename, definition: FleetDefinition) =>
  definition.manager.id === from ||
  (definition.manager.id === to &&
    !definition.workers.some((entry) => entry.id === from));

interface Plan {
  rename: Rename;
  worker: MachineDefinition;
  /** The configuration with the rename, and its text for the fleet state. */
  definition: FleetDefinition;
  text: string;
  node: FleetNode;
  store: PullStore | null;
  /** The fleet state still has the worker under its old id. */
  first: boolean;
}

/** The configuration after the rename, and the text the state keeps of it. */
function renamedDefinition(
  change: (configuration: unknown) => unknown,
  services: NodeRenameServices
): { definition: FleetDefinition; text: string } {
  const kept = services.stored()
    ? readDocument(databasePath(services.state().root), 'definition')
    : null;
  const next = change(kept ? JSON.parse(kept) : services.definition());
  return {
    definition: parseDefinition(next),
    text: JSON.stringify(next, null, 2) + '\n',
  };
}

const declares = (configuration: unknown, { from, to }: Rename): boolean =>
  renames(configuration).some(
    (entry) => entry.from === from && entry.to === to
  );

/** Whether the configuration has the rename, or this command may write it. */
function undeclared(
  rename: Rename,
  services: NodeRenameServices
): Check | null {
  const { from, to } = rename;
  const current = services.definition();
  if (!current.workers.some((entry) => entry.id === from)) {
    if (declares(current, rename)) return null;
    throw new FleetUsageError(
      '--from must name a worker fleet.json declares, or the id a declared worker says it was renamedFrom.'
    );
  }
  if ([current.manager, ...current.workers].some((entry) => entry.id === to))
    return refused(
      'RENAME_ID_IN_USE',
      `fleet.json declares ${to} already. Choose an id no machine has.`
    );
  return services.stored()
    ? null
    : refused(
        'RENAME_NOT_DECLARED',
        `Declare the rename first, in ${fleetJson()} (or in the record the worker comes from): on the worker ${from} set "id": "${to}" and "renamedFrom": "${from}", and write ${to} wherever else the file names ${from} (canary, anchor, manager.placement, the ups of workers, services.inference.nodes). Then run the command again.`
      );
}

async function planRename(
  rename: Rename,
  services: NodeRenameServices
): Promise<Plan | Check> {
  const { from, to } = rename;
  const refusal = undeclared(rename, services);
  if (refusal) return refusal;
  const { definition, text } = renamedDefinition(
    (configuration) => renameWorker(configuration, rename),
    services
  );
  const worker = definition.workers.find((entry) => entry.id === to);
  if (!worker)
    return refused(
      'RENAME_NOT_DECLARED',
      `The configuration does not list ${from} itself. Set "id": "${to}" and "renamedFrom": "${from}" where the worker is described, then run the command again.`
    );
  const roster = await readRoster(services.roster);
  const old = roster?.nodes.find((node) => node.id === from);
  const entry = old ?? roster?.nodes.find((node) => node.id === to);
  if (!entry)
    return refused(
      'RENAME_NOT_ENROLLED',
      `Neither ${from} nor ${to} is in the roster. A worker the fleet does not have yet needs no rename: remove renamedFrom and run homelab converge.`
    );
  const plan: Plan = {
    rename,
    worker,
    definition,
    text,
    node: { ...entry, id: to, ssh: sshTarget(worker) },
    store: services.deployments(),
    first: old !== undefined,
  };
  return (
    (old && (await occupied(plan, roster!.nodes, services))) ??
    (await unready(plan, services)) ??
    plan
  );
}

/** Something of another worker is still kept under the new id. */
async function occupied(
  { rename: { from, to } }: Plan,
  nodes: FleetNode[],
  services: NodeRenameServices
): Promise<Check | null> {
  const taken =
    nodes.some((node) => node.id === to) ||
    (services.vault() && (await issuedAccessor(to, services.run)) !== '');
  return taken
    ? refused(
        'RENAME_ID_IN_USE',
        `The roster or Vault still knows another worker as ${to}. Retire that one first, or choose another id for ${from}.`
      )
    : null;
}

/** What would leave the worker without something it needs under its new id. */
async function unready(
  { rename, definition, store }: Plan,
  services: NodeRenameServices
): Promise<Check | null> {
  const { from, to } = rename;
  const parked = readParked();
  if (parked[from] ?? parked[to])
    return refused(
      'RENAME_WORKER_PARKED',
      `${from} is parked and could not be told its new id. Run homelab resume --id ${parked[from] ? from : to} first.`
    );
  const secret = await missingSecretRefusal(definition, rename, services);
  if (secret) return secret;
  let manifest: WorkerDeploymentManifest | null;
  try {
    manifest = store && (await currentManifest(store));
  } catch {
    return refused(
      'RENAME_BUCKET_UNREADABLE',
      'The deployment the workers pull could not be read. Restore access to the bucket (homelab state), then run the command again.'
    );
  }
  if (
    manifest &&
    !declares(manifest.config, rename) &&
    manifest.revision !== services.revision()
  )
    return refused(
      'RENAME_RELEASE_NOT_DEPLOYED',
      'The workers are deployed another release than this homelab, and it may not know how to rename one. Run homelab converge with this release (or take the one the fleet runs), then run the command again.'
    );
  return null;
}

/** The secret kept once per machine that has no copy under the new id. */
async function missingSecret(
  definition: FleetDefinition,
  { from, to }: Rename,
  secrets: SecretsProvider
): Promise<SecretName | null> {
  const { inference } = definition.services;
  const own: SecretName[] = [
    ...(githubPolicy(definition).credential === 'per-node'
      ? (['github-token'] as const)
      : []),
    ...(inference?.nodes[to] ? originSecrets(inference) : []),
  ];
  for (const name of own) {
    if (await secrets(name, to)) continue;
    // One neither id has was missing before. That says nothing on a machine
    // that cannot read its secrets.
    if ((await secrets(name, from)) || (await secrets.login()) !== 'held')
      return name;
  }
  return null;
}

async function missingSecretRefusal(
  definition: FleetDefinition,
  rename: Rename,
  { secrets }: NodeRenameServices
): Promise<Check | null> {
  const missing = await missingSecret(definition, rename, secrets);
  return missing
    ? unreadSecret(secrets, {
        ...refused(
          'RENAME_SECRET_MISSING',
          `Each machine has its own copy of the secret ${missing}, and there is none for ${rename.to}. Store the one of ${rename.from} for ${rename.to} as well (docs/authentication.md), then run the command again.`
        ),
        status: 'fail',
      })
    : null;
}

async function currentManifest(
  store: PullStore
): Promise<WorkerDeploymentManifest | null> {
  const pointer = await readCurrentPointer(store);
  return pointer && readDeploymentManifest(store, pointer.deploymentId);
}

const steps = ({ from, to }: Rename, services: NodeRenameServices): Check[] => [
  planned(
    'state:renamed',
    `rename ${from} to ${to} in the configuration, the roster and the enrollment, as one change of the fleet state`
  ),
  planned('ssh:host-key', `trust the host key of ${from} under ${to}`),
  planned(
    'deployment:publish',
    `publish a deployment ${from} takes under its old id and that makes it ${to}`
  ),
  ...(services.vault()
    ? [
        planned(
          'auth:worker-token',
          `issue a Vault token to ${to}, deliver it, and revoke the one of ${from} once the worker uses the new one`
        ),
      ]
    : []),
  planned('beszel:system', `name the monitoring system ${from} ${to}`),
  planned('worker:renamed', `wait for the worker to report as ${to}`),
];

async function carryOut(
  plan: Plan,
  services: NodeRenameServices
): Promise<Check[]> {
  const { rename, worker, store, node } = plan;
  // Left by a worker that had the id before; this one has not reported yet.
  if (plan.first && store) await store.delete(workerStatusObjectKey(rename.to));
  const standing = await renameInState(services.state(), rename, {
    definition: plan.text,
    roster: services.roster,
    ssh: node.ssh,
  });
  // From here on every session and every secret is looked up by the new id.
  services.reload();
  renderKnownHosts(plan.definition, process.env, readPins());
  const reported =
    store !== null &&
    (await readWorkerStatus(store, rename.to).catch(() => null)) !== null;
  const published = await deploy(plan, reported);
  return [
    {
      id: 'state:renamed',
      status: 'pass',
      summary: `The fleet state knows ${rename.from} as ${rename.to}.`,
    },
    replicaCheck(standing, { advisory: true }),
    {
      id: 'ssh:host-key',
      status: 'pass',
      summary: declaredConnection(worker)
        ? `The pinned host key of ${rename.from} is trusted under ${rename.to}.`
        : `${rename.to} is reached through the operator's own SSH configuration, where its host key is pinned by host name.`,
    },
    published,
    ...(services.vault() ? [await reissue(node, rename, services)] : []),
    await onHub(services, (request) =>
      renameSystem(
        request,
        rename,
        worker.network?.tailscaleName ?? sshTarget(worker)
      )
    ),
    await finished(plan, reported && published.status === 'pass'),
  ];
}

/** Publishes the configuration with the rename to the workers, unless they
 * have it. The canary is named by its old id until it reported under the new
 * one, so it is published once more then.
 */
async function deploy(
  { definition, store, rename }: Plan,
  reported: boolean
): Promise<Check> {
  const id = 'deployment:publish';
  const failure: Check = {
    id,
    status: 'fail',
    summary: 'DEPLOYMENT_PUBLISH_FAILED',
    remedy: {
      action:
        'Check the bucket credentials and connectivity (homelab state), then run the command again. The worker keeps working under its old id until then.',
    },
  };
  try {
    const manifest = store && (await currentManifest(store));
    if (!manifest)
      return {
        id,
        status: 'skip',
        summary: `No deployment is published for workers to pull; homelab converge --node ${rename.to} renames the worker over SSH.`,
      };
    const config = installedDefinition(definition);
    if (
      manifest.configSha256 === sha256Hex(config) &&
      !(reported && manifest.canary === rename.from)
    )
      return {
        id,
        status: 'pass',
        summary: `The published deployment ${manifest.id.slice(0, 12)} has the rename.`,
      };
    const published = await republishConfiguration(store, config);
    return published
      ? {
          id,
          status: 'pass',
          summary: `Published deployment ${published.manifest.id.slice(0, 12)} with the rename, at the revision the workers have.`,
        }
      : failure;
  } catch {
    return failure;
  }
}

/** A Vault token under the new id takes the place of the old one. The old one
 * is revoked last, after the worker itself said it is logged in with the new
 * one: a worker that is off, or refuses the token, keeps what it has.
 */
async function reissue(
  node: FleetNode,
  { from, to }: Rename,
  { run }: NodeRenameServices
): Promise<Check> {
  if (!(await issuedAccessor(to, run))) {
    const issued = await issueWorkerToken(to, run);
    if (issued.status !== 'pass') return issued;
  }
  const accessor = await issuedAccessor(to, run);
  const uses = async () =>
    accessor !== '' && (await sessionAccessor(node, run)) === accessor;
  if (!(await uses())) {
    await deliverWorkerToken(node, run);
    if (!(await uses()))
      return {
        id: 'auth:worker-token',
        status: 'fail',
        summary: 'RENAME_TOKEN_NOT_DELIVERED',
        remedy: {
          action: `${to} is not seen to use its new Vault token, so the token of ${from} was not revoked and the worker keeps it. Check that ${to} is on and answers SSH (homelab check --node ${to}), then run the command again.`,
        },
      };
  }
  const revoked = await revokeWorkerToken(from, run);
  return revoked.status === 'pass'
    ? {
        ...revoked,
        summary: `${to} uses a Vault token of its own, and the one of ${from} is revoked.`,
      }
    : revoked;
}

/** Whether the worker has taken its new id. The report it left under the old
 * one is removed then, and nothing before.
 */
async function finished(
  { rename: { from, to }, store }: Plan,
  reported: boolean
): Promise<Check> {
  if (store && reported) {
    await store.delete(workerStatusObjectKey(from));
    return {
      id: 'worker:renamed',
      status: 'pass',
      summary: `The worker reports as ${to}. Leave renamedFrom in fleet.json unless another machine is to get that id.`,
    };
  }
  return {
    id: 'worker:renamed',
    status: 'warn',
    summary: 'RENAME_PENDING',
    remedy: {
      action: store
        ? `The worker has not reported as ${to} yet. Its pull takes the new id within minutes while it is on (journalctl -u homelab-worker-pull there). Then run the command again to finish.`
        : `Run homelab converge --node ${to}: this fleet has no bucket to pull the new id from.`,
    },
  };
}

/** The manager is no roster node, pulls nothing and has no worker token: its
 * id is the name the machine gives itself, so that comes first, then the
 * configuration and the monitoring system that is named after it.
 */
async function renameManager(
  { from, to }: Rename,
  options: NodeRenameOptions,
  services: NodeRenameServices
): Promise<CommandOutcome> {
  const { definition, text } = renamedDefinition((configuration) => {
    const next = renameWorker(configuration, { from, to });
    if (services.stored()) (next as FleetDefinition).manager.id = to;
    return next;
  }, services);
  const refusal = await managerRefusal({ from, to }, definition, services);
  if (refusal) return outcome('rename', to, [refusal], false);
  if (preview(options))
    return outcome(
      'rename',
      to,
      [
        planned('state:renamed', `name the manager ${to} in the configuration`),
        planned('beszel:system', `name the monitoring system ${from} ${to}`),
      ],
      false
    );
  await renameInState(
    services.state(),
    { from, to },
    { definition: text, roster: services.roster, ssh: to }
  );
  services.reload();
  return outcome(
    'rename',
    to,
    [
      {
        id: 'state:renamed',
        status: 'pass',
        summary: `The fleet state knows the manager as ${to}. Run homelab converge, which brings the manager's own services and every worker to it.`,
      },
      await onHub(services, (request) =>
        renameSystem(
          request,
          { from, to },
          definition.manager.network.tailscaleName
        )
      ),
    ],
    true
  );
}

async function managerRefusal(
  { from, to }: Rename,
  definition: FleetDefinition,
  services: NodeRenameServices
): Promise<Check | null> {
  if (definition.manager.id !== to)
    return refused(
      'RENAME_NOT_DECLARED',
      `Declare it first: set manager.id to "${to}" in ${fleetJson()}, and write ${to} wherever else the file names ${from}. Then run the command again.`
    );
  if ((await managerIdentity(to, services.run)).status !== 'pass')
    return refused(
      'RENAME_MANAGER_HOST_NAME',
      `The manager is known by the name the machine gives itself, and that is not ${to}. On the manager run sudo scutil --set LocalHostName ${to}, then run the command there again.`
    );
  return missingSecretRefusal(definition, { from, to }, services);
}
