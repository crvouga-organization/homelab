import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

/** The secrets fleet code needs, by what they are for. Where each one is kept
 * is the fleet's own choice, declared under `secrets` in its configuration.
 */
export const SECRET_NAMES = [
  'monitoring-account-password',
  'monitoring-tunnel-token',
] as const;
/** Secrets a fleet may leave undeclared. A Vault fleet that names no location
 * for the GitHub token keeps it in its shared document (see `vaultLocation`);
 * the others are needed only by a feature the fleet
 * declares, and are otherwise unavailable.
 */
export const OPTIONAL_SECRET_NAMES = [
  'github-token',
  // A token with `actions: write` on this repository, for the anchor alone:
  // it starts catch-up.yml when main has moved past the newest release
  // (src/anchor-jobs/catch-up.ts). Absent, the anchor dispatches nothing.
  'github-actions-token',
  'turbo-cache',
  'inference-token',
  'inference-admin',
  'inference-cloudflare-account',
  'inference-cloudflare-token',
  // What a worker's inference origin and its tunnel authenticate with: one
  // of each per worker, read by that worker (src/inference-origin.ts).
  'inference-origin-token',
  'inference-tunnel-token',
  // The GitHub App private key the manager uses to register actions runners.
  // It stays on the manager: workers never receive it, so a Vault fleet
  // names a location workers are not granted instead of the shared document.
  'github-runners-app-key',
  // The password of the built-in admin account of the native
  // observability hub (ansible/observability). Grafana itself is public
  // (anonymous Viewer, no login form); absent, the admin account keeps
  // its first-run default.
  'monitoring-observability-password',
  // The off-machine storage of the monitoring hub's backups
  // (services.monitoring.backups).
  'monitoring-backup-access-key',
  'monitoring-backup-secret-key',
  // Where notify notifies (notify.targets).
  'notify-webhook-url',
  'notify-ntfy-url',
  // A short-lived, single-use, tagged Tailscale auth key a new worker joins
  // the tailnet with (provision).
  'tailnet-auth-key',
  // An API credential of the tailnet's control plane (tailnet in fleet.json)
  // that creates one single-use key per new worker. It stays on the manager:
  // no worker ever receives it.
  'tailnet-admin',
  // The crypt(3) hash (never the password) every worker gives root and its
  // developer account, so one password opens any worker's console and sudo
  // (src/account-password.ts). Without it root stays locked.
  'account-password-hash',
  // Cloud GPU rental provider API credentials. Strictly manager-only: never
  // granted to workers or serialized into reports or logs (src/cli/rent.ts).
  'rental-tensordock-api-key',
  'rental-runpod-api-key',
  'rental-vast-api-key',
] as const;
export type SecretName =
  (typeof SECRET_NAMES)[number] | (typeof OPTIONAL_SECRET_NAMES)[number];

/** A secret's location in a Vault KV v2 mount. */
export type VaultLocation = { path: string; field: string };
export type SecretsConfig =
  | { provider: 'env' }
  | { provider: 'file'; directory?: string }
  | { provider: 'sops'; file: string }
  | {
      provider: 'vault';
      address: string;
      mount: string;
      /** The document every machine reads (`<project>/<config>`): workers
       * are granted it, and the GitHub token is its field `GITHUB_TOKEN`
       * unless `locations` names another place. */
      document: string;
      locations: VaultLocations;
    };
export type VaultLocations = Record<
  (typeof SECRET_NAMES)[number],
  VaultLocation
> &
  Partial<Record<(typeof OPTIONAL_SECRET_NAMES)[number], VaultLocation>>;

/** Runs a command and returns its stdout, or null when it fails. */
export type SecretCommand = (
  argv: string[],
  env?: Record<string, string>
) => Promise<string | null>;

/** One read of one secret for this node. Null when it is not available; the
 * value is never logged, printed or placed in argv. `node` names a node's own
 * copy of a secret that is kept once per node (`secretVariant`).
 */
export interface SecretsProvider {
  (name: SecretName, node?: string): Promise<string | null>;
  /** Why a read gave nothing (`secretsLogin`). A reader that got no secret
   * answers through `unreadSecret` in src/secrets-blocked.ts, which asks
   * this: the provider it read from is all it needs.
   */
  login: () => Promise<SecretsLogin>;
}

const present = (value: string | null | undefined): string | null =>
  value?.trim() ? value.trim() : null;

/** `github-token` is read from `HOMELAB_SECRET_GITHUB_TOKEN`. */
export const envName = (name: SecretName, node?: string): string =>
  `HOMELAB_SECRET_${secretVariant(name, node).toUpperCase().replaceAll('-', '_')}`;

/** The name of a node's own copy of a secret: `github-token` of `worker-one`
 * is `github-token-worker-one` (`HOMELAB_SECRET_GITHUB_TOKEN_WORKER_ONE`, the
 * file or sops key `github-token-worker-one`, the Vault field `FIELD_WORKER_ONE`).
 */
export const secretVariant = (name: SecretName, node?: string): string =>
  node ? `${name}-${node}` : name;

/** Where a Vault fleet keeps a secret. A fleet that names no location of its
 * own for the GitHub token or the account password hash keeps them in the
 * fields `GITHUB_TOKEN` and `ACCOUNT_PASSWORD_HASH` of its shared document,
 * which every worker reads. `github-runners-app-key` has no such default:
 * the App key that registers runners stays on the manager. A node's own copy
 * is a field named after the node, or, where the declared path says `{node}`,
 * a document of its own, which a policy can grant to that node alone.
 */
const IN_SHARED_DOCUMENT: Partial<Record<SecretName, string>> = {
  'github-token': 'GITHUB_TOKEN',
  'account-password-hash': 'ACCOUNT_PASSWORD_HASH',
};
export function vaultLocation(
  config: Extract<SecretsConfig, { provider: 'vault' }>,
  name: SecretName,
  node?: string
): VaultLocation | null {
  const location =
    config.locations[name as keyof typeof config.locations] ??
    (IN_SHARED_DOCUMENT[name]
      ? {
          path: config.document,
          field: IN_SHARED_DOCUMENT[name],
        }
      : null);
  if (!location) return null;
  if (location.path.includes('{node}'))
    return node
      ? { ...location, path: location.path.replaceAll('{node}', node) }
      : null;
  return node
    ? {
        path: location.path,
        field: `${location.field}_${node.toUpperCase().replaceAll('-', '_')}`,
      }
    : location;
}

export function secretsProvider(
  config: SecretsConfig,
  options: {
    env?: NodeJS.ProcessEnv;
    run?: SecretCommand;
    home?: string;
  } = {}
): SecretsProvider {
  const run = options.run ?? execute;
  return Object.assign(reader(config, { ...options, run }), {
    login: secretsLogin(config, { run }),
  });
}

function reader(
  config: SecretsConfig,
  options: { env?: NodeJS.ProcessEnv; run: SecretCommand; home?: string }
): (name: SecretName, node?: string) => Promise<string | null> {
  const env = options.env ?? process.env;
  const run = options.run;
  if (config.provider === 'env')
    return async (name, node) => present(env[envName(name, node)]);
  if (config.provider === 'file') {
    // One private file per secret, named after it.
    const directory =
      config.directory ??
      join(options.home ?? homedir(), '.config/homelab/secrets');
    return async (name, node) =>
      present(
        await readFile(
          join(directory, secretVariant(name, node)),
          'utf8'
        ).catch(() => null)
      );
  }
  if (config.provider === 'sops')
    // An age- (or KMS-) encrypted document with one top-level key per secret.
    return async (name, node) =>
      present(
        await run([
          'sops',
          '--decrypt',
          '--extract',
          `["${secretVariant(name, node)}"]`,
          config.file,
        ])
      );
  return async (name, node) => {
    const location = vaultLocation(config, name, node);
    if (!location) return null;
    return present(
      await run([
        'vault',
        'kv',
        'get',
        `-address=${config.address}`,
        `-mount=${config.mount}`,
        `-field=${location.field}`,
        location.path,
      ])
    );
  };
}

/** Why this node's provider gave no secret: `held` when it can be read, so
 * the secret itself is not there; `required` when the provider answers but
 * this node holds no login to it; `unreachable` when the provider does not
 * answer at all, which no login repairs.
 */
export type SecretsLogin = 'held' | 'required' | 'unreachable';

/** Tells a provider that cannot be read from a secret it does not hold, for
 * a check that got no secret: asked only then, never before a read. Only
 * Vault has a login (the node's own session); a secret the environment, a
 * file or a sops document does not hold is absent. The session is measured
 * the way the check that owns it does, by looking the token up, and nothing
 * the lookup prints is kept: it holds the token. A lookup that fails says
 * nothing about why, so Vault is then asked for its status, which needs no
 * login: an unsealed Vault that answers leaves the login, and one that is
 * sealed, absent or out of reach is unreachable.
 */
export function secretsLogin(
  config: SecretsConfig,
  options: { run?: SecretCommand } = {}
): () => Promise<SecretsLogin> {
  if (config.provider !== 'vault') return () => Promise.resolve('held');
  const run = options.run ?? execute;
  return async () => {
    if ((await run(vaultTokenLookup(config.address))) !== null) return 'held';
    return (await run(vaultStatus(config.address))) === null
      ? 'unreachable'
      : 'required';
  };
}

/** Whether this machine's Vault session answers. Prints the token. */
export const vaultTokenLookup = (address: string): string[] => [
  'vault',
  'token',
  'lookup',
  `-address=${address}`,
  '-format=json',
];

/** Whether Vault answers and is unsealed; needs no login. It exits 0 only
 * then: 2 when sealed, 1 when it cannot be reached.
 */
export const vaultStatus = (address: string): string[] => [
  'vault',
  'status',
  `-address=${address}`,
  '-format=json',
];
const execute: SecretCommand = (argv) =>
  new Promise((resolve) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 20_000,
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => {
      if (output.length < 65_536) output += chunk.toString('utf8');
    });
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code === 0 ? output : null));
  });

const secretText = z.string().min(1).max(512);
const VaultLocationSchema = z.strictObject({
  path: secretText,
  field: secretText,
});
const VaultLocationsSchema = z.strictObject({
  ...Object.fromEntries(
    SECRET_NAMES.map((name) => [name, VaultLocationSchema])
  ),
  ...Object.fromEntries(
    OPTIONAL_SECRET_NAMES.map((name) => [name, VaultLocationSchema.optional()])
  ),
});

const SecretsConfigSchema = z.discriminatedUnion('provider', [
  z.strictObject({ provider: z.literal('env') }),
  z.strictObject({
    provider: z.literal('file'),
    directory: secretText.optional(),
  }),
  z.strictObject({ provider: z.literal('sops'), file: secretText }),
  z.strictObject({
    provider: z.literal('vault'),
    address: secretText.regex(/^https:\/\/[A-Za-z0-9.-]{1,253}$/),
    mount: secretText,
    document: secretText.regex(/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)+$/),
    locations: VaultLocationsSchema,
  }),
]);

/** The `secrets` block of a fleet configuration, or null when it is invalid. */
export function parseSecretsConfig(value: unknown): SecretsConfig | null {
  const parsed = SecretsConfigSchema.safeParse(value);
  return parsed.success ? (parsed.data as SecretsConfig) : null;
}
