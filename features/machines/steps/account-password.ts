import { expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { convergeAccountPassword } from '../../../src/account-password';
import { succeeded } from '../../support/commands';
import { machines, type MachinesWorld } from './world';

const { Given, When, Then } = machines;

/** What the fleet stores as `account-password-hash`, the developer account,
 * and what the account-password playbook was given in its variables file.
 */
interface Accounts {
  user: string;
  hash: string | null;
  variables: { account_password_hash?: string; account_users?: string[] }[];
}

const accounts = new WeakMap<MachinesWorld, Accounts>();
const of = (world: MachinesWorld): Accounts => {
  const found = accounts.get(world) ?? { user: '', hash: null, variables: [] };
  accounts.set(world, found);
  return found;
};

Given('the developer account is {string}', (world, user: string) => {
  of(world).user = user;
});

Given('the fleet stores no account password hash', (world) => {
  of(world).hash = null;
});

Given(
  'the fleet stores the account password hash {string}',
  (world, hash: string) => {
    of(world).hash = hash;
  }
);

Given('Ansible applies the account password playbook', (world) => {
  world.commands.answer(
    (command) =>
      // The manager runs Ansible through uv, so the word is not always first.
      command.includes('ansible-playbook') &&
      command.some((word) => word.endsWith('/account-password.yml')),
    (command) => {
      const file = command[command.indexOf('--extra-vars') + 1]!.slice(1);
      of(world).variables.push(JSON.parse(readFileSync(file, 'utf8')));
      return succeeded();
    }
  );
});

When('the account password of the worker is converged', async (world) => {
  const { user, hash } = of(world);
  world.checks = [
    await convergeAccountPassword(
      '/homelab',
      user,
      Object.assign(
        async (name: string) =>
          name === 'account-password-hash' ? hash : null,
        { login: async () => 'held' as const }
      ),
      world.run
    ),
  ];
});

Then('the account password check is skipped', (world) => {
  expect(world.check.id).toBe('worker:account-password');
  expect(world.check.status).toBe('skip');
});

Then(
  'Ansible was given the hash for the accounts {string} in its variables file',
  (world, names: string) => {
    expect(of(world).variables).toEqual([
      {
        account_password_hash: of(world).hash!,
        account_users: names.split(', '),
      },
    ]);
  }
);
