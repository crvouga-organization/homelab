import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { FleetUsageError } from './errors';
import { atomicWriteFile } from './pull/atomic-write';
import {
  secretsProvider,
  vaultLocation,
  type SecretName,
  type SecretsConfig,
} from './secrets';
import type { Runner } from './types';

/** One session in which secrets are written and read back. */
export interface SecretStore {
  /** Whether the provider took the value. */
  write: (name: SecretName, value: string) => Promise<boolean>;
  read: (name: SecretName) => Promise<string | null>;
  /** Ends the session. False when it could not be ended. */
  close: () => Promise<boolean>;
}

/** Runs a sign-in on the operator's terminal and returns what it printed to
 * its standard output, or null when it failed. The password is typed into
 * the command itself and never passes through this process.
 */
export type SignIn = (argv: string[]) => string | null;

export const terminalSignIn: SignIn = (argv) => {
  const result = spawnSync(argv[0]!, argv.slice(1), {
    stdio: ['inherit', 'pipe', 'inherit'],
    encoding: 'utf8',
  });
  return result.status === 0 ? result.stdout : null;
};

const TIMEOUT = { timeoutMs: 20_000 };
const VAULT_TOKEN = /^[\x21-\x7e]{16,4096}$/;

/** Refuses, before anyone is asked for a value, a secret homelab has nowhere
 * to write: `env` is whatever starts the command, and `sops` takes a value
 * only as an argument.
 */
export function requireWritable(config: SecretsConfig, name: SecretName): void {
  if (config.provider === 'env' || config.provider === 'sops')
    throw new FleetUsageError(
      `homelab cannot write to the "${config.provider}" secrets provider without exposing the value. Store ${name} there yourself (docs/github.md says where), then run homelab converge.`
    );
  if (config.provider === 'vault' && !vaultLocation(config, name))
    throw new FleetUsageError(
      `fleet.json keeps ${name} in a document of each node (secrets.locations["${name}"].path names {node}), so there is no shared place to store it.`
    );
}

/** Opens the fleet's secrets provider for writing; null when the operator's
 * sign-in to it was refused. A value reaches a file or a command's standard
 * input, never an argument.
 */
export async function openSecretStore(
  config: SecretsConfig,
  user: string | undefined,
  services: { run: Runner; home: string; signIn: SignIn }
): Promise<SecretStore | null> {
  if (config.provider === 'file') {
    const directory =
      config.directory ?? join(services.home, '.config/homelab/secrets');
    return {
      write: (name, value) =>
        atomicWriteFile(join(directory, name), `${value}\n`).then(
          () => true,
          () => false
        ),
      read: secretsProvider({ provider: 'file', directory }),
      close: () => Promise.resolve(true),
    };
  }
  if (config.provider !== 'vault') return null;
  return vaultStore(config, user, services);
}

/** A Vault session of its own, for this one write: the token file the
 * manager's own session lives in is not touched, and the session is revoked
 * when it is closed or the command is interrupted. Its token is handed to
 * vault in the environment.
 */
function vaultStore(
  config: Extract<SecretsConfig, { provider: 'vault' }>,
  user: string | undefined,
  { run, signIn }: { run: Runner; signIn: SignIn }
): SecretStore | null {
  const address = `-address=${config.address}`;
  const token = signIn([
    'vault',
    'login',
    address,
    '-method=userpass',
    '-no-store',
    '-token-only',
    `username=${user ?? ''}`,
  ])?.trim();
  if (!token || !VAULT_TOKEN.test(token)) return null;
  const env = { VAULT_TOKEN: token };
  const revoke = async (): Promise<boolean> =>
    (
      await run(['vault', 'token', 'revoke', address, '-self'], {
        ...TIMEOUT,
        env,
      })
    ).ok;
  const interrupted = (): void => {
    void revoke().finally(() => process.exit(130));
  };
  process.once('SIGINT', interrupted).once('SIGTERM', interrupted);
  return {
    write: async (name, value) => {
      const location = vaultLocation(config, name);
      if (!location) return false;
      const put = (command: string[]) =>
        run(
          [
            'vault',
            'kv',
            ...command,
            address,
            `-mount=${config.mount}`,
            location.path,
            `${location.field}=-`,
          ],
          { ...TIMEOUT, env, input: value }
        );
      // The document holds other secrets: only this field changes. One that
      // does not exist yet cannot be patched; -cas=0 creates it, and never
      // replaces one that does.
      return (await put(['patch'])).ok || (await put(['put', '-cas=0'])).ok;
    },
    read: secretsProvider(config, {
      run: async (argv) => {
        const result = await run(argv, { ...TIMEOUT, env });
        return result.ok ? result.stdout : null;
      },
    }),
    close: () => {
      process.off('SIGINT', interrupted).off('SIGTERM', interrupted);
      return revoke();
    },
  };
}
