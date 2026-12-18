import { resolve } from 'node:path';
import { runAnsible } from './platform/ansible';
import type { SecretsProvider } from './secrets';
import { unreadSecret, WORKER_SECRETS_LOGIN } from './secrets-blocked';
import type { Check, Runner } from './types';

const ID = 'worker:account-password';

/** A crypt(3) hash: SHA-512 (`$6$`) or yescrypt (`$y$`, `$gy$`, `$7$`).
 * Anything else, a password above all, is refused before it reaches a
 * machine. The same pattern as `ansible/ubuntu/account-password.yml`.
 */
export const CRYPT_HASH = /^\$(6|y|gy|7)\$[./A-Za-z0-9$=,]{16,255}$/;

/** The accounts the password is given to: root and the developer account. */
export const passwordAccounts = (user: string): string[] => ['root', user];

/** The accounts whose shadow entry is not the hash. The entries are compared
 * here and never printed: a shadow line holds the hash.
 */
async function differing(
  run: Runner,
  accounts: string[],
  hash: string
): Promise<string[] | null> {
  const shadow = await run(['sudo', '-n', 'getent', 'shadow', ...accounts], {
    timeoutMs: 10_000,
  });
  if (!shadow.ok) return null;
  const held = new Map(
    shadow.stdout
      .split('\n')
      .map((line) => line.split(':'))
      .filter((fields) => fields.length > 1)
      .map(([name, value]) => [name!, value!] as const)
  );
  return accounts.filter((account) => held.get(account) !== hash);
}

/** Every worker gives root and its developer account the fleet's one
 * password, read by purpose (`account-password-hash`) as a crypt hash. It
 * opens the console and sudo; SSH never takes a password (tasks/ssh.yml).
 * Converge applies it each run when an account differs, so a new hash in the
 * store reaches every worker without a release. A fleet that stores none
 * keeps root locked.
 */
export async function convergeAccountPassword(
  root: string,
  user: string,
  secret: SecretsProvider,
  run: Runner
): Promise<Check> {
  const hash = (await secret('account-password-hash'))?.trim().split('\n')[0];
  // No hash stored keeps root locked; one this worker could not read names
  // the owner of its login instead (src/secrets-blocked.ts).
  if (!hash)
    return unreadSecret(
      secret,
      {
        id: ID,
        status: 'skip',
        summary:
          'The fleet stores no account password hash: root stays locked and each account keeps its own password.',
      },
      WORKER_SECRETS_LOGIN
    );
  if (!CRYPT_HASH.test(hash))
    return {
      id: ID,
      status: 'fail',
      summary:
        'ACCOUNT_PASSWORD_HASH_INVALID: the stored value is not a crypt(3) hash.',
      remedy: {
        action:
          'Store a hash, never the password: openssl passwd -6 reads the password from standard input. Then run homelab converge.',
      },
    };
  const accounts = passwordAccounts(user);
  if ((await differing(run, accounts, hash))?.length === 0)
    return pass(accounts);
  const applied = await runAnsible(
    run,
    resolve(root, 'ansible/ubuntu/account-password.yml'),
    {
      cwd: resolve(root, 'ansible/ubuntu'),
      input: JSON.stringify({
        account_password_hash: hash,
        account_users: accounts,
      }),
      timeoutMs: 120_000,
    }
  );
  const left = await differing(run, accounts, hash);
  if (applied.ok && left?.length === 0) return pass(accounts);
  return {
    id: ID,
    status: 'fail',
    summary: `ACCOUNT_PASSWORD_DIFFERS: ${left === null ? 'the accounts could not be read' : left.join(', ')}.`,
    remedy: {
      action:
        'Run homelab converge for the worker; the ubuntu account-password playbook output names what refused. The hash is never printed.',
      command: 'homelab converge --node <worker>',
    },
  };
}

const pass = (accounts: string[]): Check => ({
  id: ID,
  status: 'pass',
  summary: `${accounts.join(' and ')} have the fleet's password; SSH still accepts keys only.`,
});
