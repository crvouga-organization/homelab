import { allowsWorkload } from '../bootstrap/worker-workloads';
import { fleet } from './fleet-config';
import type { FleetDefinition } from './definition';
import { isEphemeralGpuWorker } from './rental/types';
import { vaultLocation, type SecretName } from './secrets';
import { resolveVaultConfig, type VaultConfig } from './vault-config';
import type { Check, Runner } from './types';

/** Each worker's own Vault token is kept in a document of its own, beside
 * the fleet's shared one: `<project>/workers/<id>`, field `token`, with the
 * token's `accessor` so the manager can revoke it without holding it. A
 * policy that grants one worker its document grants it nothing of another's.
 */
export interface WorkerTokenLocation {
  mount: string;
  path: string;
  field: 'token';
}

export function workerTokenLocation(
  node: string,
  vault: VaultConfig = resolveVaultConfig()
): WorkerTokenLocation {
  return {
    mount: vault.mount,
    path: `${vault.project}/workers/${node}`,
    field: 'token',
  };
}

/** The Vault policy each worker token is issued with. */
export const workerPolicyName = (node: string): string =>
  `fleet-worker-${node}`;

/** What the anchor reads beyond any other worker: the secrets of the
 * singleton services it hosts (src/anchor.ts). */
const ANCHOR_SECRETS: SecretName[] = [
  'monitoring-account-password',
  'monitoring-tunnel-token',
  'monitoring-backup-access-key',
  'monitoring-backup-secret-key',
  'notify-webhook-url',
  'notify-ntfy-url',
];

function anchorDocuments(
  node: string,
  definition: Pick<FleetDefinition, 'anchor' | 'secrets'>
): string[] {
  const { anchor, secrets } = definition;
  if (anchor !== node || secrets.provider !== 'vault') return [];
  return ANCHOR_SECRETS.flatMap(
    (name) => vaultLocation(secrets, name)?.path ?? []
  );
}

/** The documents of a worker's own inference origin (src/inference-origin.ts).
 * Only a location with a document per worker is granted: a shared one would
 * give this worker the credentials of the others. */
function inferenceDocuments(
  node: string,
  { secrets, services }: Pick<FleetDefinition, 'secrets' | 'services'>
): string[] {
  const { inference } = services;
  if (
    secrets.provider !== 'vault' ||
    inference?.gateway !== 'cloudflare-worker' ||
    !inference.nodes[node]
  )
    return [];
  return (['inference-origin-token', 'inference-tunnel-token'] as const)
    .filter((name) => secrets.locations[name]?.path.includes('{node}'))
    .flatMap((name) => vaultLocation(secrets, name, node)?.path ?? []);
}

const marker = (node: string): string =>
  `# homelab: the policy of the worker ${node}. Written by homelab; do not edit.`;

/** The least a worker needs: the fleet's shared document (the GitHub token
 * unless the fleet keeps it elsewhere), its own token document, those
 * of its own inference origin and, on the anchor, the documents of the
 * services it hosts. Nothing grants a
 * worker the documents of the others, so one worker's token cannot read
 * another's. Token renewal and lookup come from Vault's default policy.
 */
export function workerVaultPolicy(
  node: string,
  vault: VaultConfig = resolveVaultConfig(),
  shared: string = sharedDocument(),
  definition: Pick<FleetDefinition, 'anchor' | 'secrets' | 'services'> &
    Partial<Pick<FleetDefinition, 'workers'>> = fleet
): string {
  const own = workerTokenLocation(node, vault);
  const worker = definition.workers?.find((entry) => entry.id === node);
  const ephemeral = isEphemeralGpuWorker(worker);
  // Ephemeral rented GPU nodes never receive the fleet's shared secret
  // document (GitHub token, account passwords) or anchor secrets.
  const documents = new Set([
    ...(!ephemeral && allowsWorkload(definition, node, 'development')
      ? [shared]
      : []),
    own.path,
    ...(ephemeral ? [] : anchorDocuments(node, definition)),
    ...inferenceDocuments(node, definition),
  ]);
  return [
    marker(node),
    ...[...documents].flatMap((path) => [
      `path "${vault.mount}/data/${path}" {`,
      '  capabilities = ["read"]',
      '}',
    ]),
    '',
  ].join('\n');
}

/** Brings the policy of every worker homelab issued a token to what the
 * worker's role reads now: naming an anchor grants it the secrets of its
 * services, and naming another takes them back. A policy takes effect on a
 * token already issued. One homelab did not write is never replaced: an
 * anchor with such a policy is refused until its owner grants the documents.
 */
export async function grantWorkerSecrets(
  definition: FleetDefinition,
  run: Runner,
  vault?: VaultConfig
): Promise<Check[]> {
  if (definition.secrets.provider !== 'vault') return [];
  const config = vault ?? resolveVaultConfig();
  const shared = definition.secrets.document;
  const found = await Promise.all(
    definition.workers.map((worker) =>
      grant(
        worker.id,
        workerVaultPolicy(worker.id, config, shared, definition),
        {
          run,
          address: `-address=${config.addr}`,
          anchor: definition.anchor === worker.id,
        }
      )
    )
  );
  return found.flatMap((check) => check ?? []);
}

async function grant(
  node: string,
  policy: string,
  context: { run: Runner; address: string; anchor: boolean }
): Promise<Check | null> {
  const { run, address, anchor } = context;
  const name = workerPolicyName(node);
  const read = await run(['vault', 'policy', 'read', address, name], TIMEOUT);
  const held = read.ok ? read.stdout.trim() : '';
  if (held !== policy.trim()) {
    if (!held.startsWith(marker(node))) return anchor ? ungranted(node) : null;
    const written = await run(
      ['vault', 'policy', 'write', address, name, '-'],
      { ...TIMEOUT, input: policy }
    );
    if (!written.ok) return credentialFailure('VAULT_WORKER_POLICY_FAILED');
  }
  return anchor
    ? {
        id: 'auth:worker-token',
        status: 'pass',
        summary: `The anchor ${node} may read the secrets of the services it hosts.`,
      }
    : null;
}

const ungranted = (node: string): Check => ({
  id: 'auth:worker-token',
  status: 'fail',
  summary: 'ANCHOR_SECRETS_NOT_GRANTED',
  remedy: {
    action: `The Vault policy ${workerPolicyName(node)} is missing, unreadable or not written by homelab, so it was not changed. Enroll ${node} with a token homelab issues, or have the owner of that policy grant it the documents of the monitoring secrets, then run converge.`,
  },
});

function sharedDocument(): string {
  const secrets = fleet.secrets;
  return secrets.provider === 'vault' ? secrets.document : '';
}

const TIMEOUT = { timeoutMs: 20_000 };

/** Issues a worker its own periodic, orphan token under its own policy and
 * keeps it in its own document. The token reaches `vault kv put` on standard
 * input, never as an argument. Run on the manager, logged in to Vault.
 */
export async function issueWorkerToken(
  node: string,
  run: Runner,
  vault: VaultConfig = resolveVaultConfig()
): Promise<Check> {
  const address = `-address=${vault.addr}`;
  const policy = await run(
    ['vault', 'policy', 'write', address, workerPolicyName(node), '-'],
    { ...TIMEOUT, input: workerVaultPolicy(node, vault) }
  );
  if (!policy.ok) return credentialFailure('VAULT_WORKER_POLICY_FAILED');
  const created = await run(
    [
      'vault',
      'token',
      'create',
      address,
      `-policy=${workerPolicyName(node)}`,
      '-orphan',
      '-period=768h',
      `-display-name=${workerPolicyName(node)}`,
      '-format=json',
    ],
    TIMEOUT
  );
  const issued = created.ok ? parseIssued(created.stdout) : null;
  if (!issued) return credentialFailure('VAULT_WORKER_TOKEN_NOT_ISSUED');
  const location = workerTokenLocation(node, vault);
  const stored = await run(
    [
      'vault',
      'kv',
      'put',
      address,
      `-mount=${location.mount}`,
      location.path,
      'token=-',
      `accessor=${issued.accessor}`,
    ],
    { ...TIMEOUT, input: issued.token }
  );
  if (!stored.ok) return credentialFailure('VAULT_WORKER_TOKEN_NOT_STORED');
  return {
    id: 'auth:worker-token',
    status: 'pass',
    summary: `${node} has a token of its own, readable by nothing but itself and the manager.`,
  };
}

function parseIssued(
  stdout: string
): { token: string; accessor: string } | null {
  try {
    const auth = (JSON.parse(stdout) as { auth?: Record<string, unknown> })
      .auth;
    const token = auth?.['client_token'];
    const accessor = auth?.['accessor'];
    return typeof token === 'string' &&
      typeof accessor === 'string' &&
      /^[\x21-\x7e]{16,4096}$/.test(token) &&
      /^[A-Za-z0-9._-]{8,256}$/.test(accessor)
      ? { token, accessor }
      : null;
  } catch {
    return null;
  }
}

/** The accessor of the token homelab issued to a worker, from the worker's own
 * document; empty when it holds none.
 */
export async function issuedAccessor(
  node: string,
  run: Runner,
  vault: VaultConfig = resolveVaultConfig()
): Promise<string> {
  const location = workerTokenLocation(node, vault);
  const read = await run(
    [
      'vault',
      'kv',
      'get',
      `-address=${vault.addr}`,
      `-mount=${location.mount}`,
      '-field=accessor',
      location.path,
    ],
    TIMEOUT
  );
  return read.ok ? read.stdout.trim() : '';
}

/** Revokes a worker's token by its accessor (the manager never holds the
 * token to do so), then removes its document and its policy. A worker that
 * has none already is revoked: running it twice changes nothing.
 */
export async function revokeWorkerToken(
  node: string,
  run: Runner,
  vault: VaultConfig = resolveVaultConfig()
): Promise<Check> {
  const address = `-address=${vault.addr}`;
  const location = workerTokenLocation(node, vault);
  const accessor = await issuedAccessor(node, run, vault);
  if (accessor) {
    if (!/^[A-Za-z0-9._-]{8,256}$/.test(accessor))
      return credentialFailure('VAULT_WORKER_TOKEN_NOT_REVOKED');
    const revoked = await run(
      ['vault', 'token', 'revoke', address, '-accessor', accessor],
      TIMEOUT
    );
    if (!revoked.ok) return credentialFailure('VAULT_WORKER_TOKEN_NOT_REVOKED');
  }
  await run(
    [
      'vault',
      'kv',
      'metadata',
      'delete',
      address,
      `-mount=${location.mount}`,
      location.path,
    ],
    TIMEOUT
  );
  await run(
    ['vault', 'policy', 'delete', address, workerPolicyName(node)],
    TIMEOUT
  );
  return {
    id: 'auth:worker-token',
    status: 'pass',
    summary: `${node}'s token is revoked and its document and policy removed.`,
  };
}

function credentialFailure(summary: string): Check {
  return {
    id: 'auth:worker-token',
    status: 'fail',
    summary,
    remedy: {
      action:
        'Log the manager in to Vault with a token that may write policies, issue tokens and write the fleet mount, then run the command again.',
    },
  };
}
