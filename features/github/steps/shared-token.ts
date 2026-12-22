import { expect } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storeSharedToken } from '../../../src/github/shared-token';
import type { SecretsConfig } from '../../../src/secrets';
import type { NodeReport, Runner } from '../../../src/types';
import { failed, succeeded } from '../../support/commands';
import { NODE } from '../../support/fixtures';
import { github, type GithubWorld } from './world';

const { Given, When, Then } = github;

/** The terminal, Vault and the workers around one `state --github-token`. */
class Setting {
  session: string | null = null;
  signIn: string[] = [];
  asked = 0;
  shownFirst = '';
  shown: string[] = [];
  nodes: string[] = [];
  down = new Set<string>();
  job = new Map<string, string>();
  readBack: string | undefined;
  refusesWrites = false;
  documentExists = true;
  /** Vault commands, each with the session it ran in. */
  vault: { line: string; session: string | undefined }[] = [];
  contacted: string[] = [];
  directory = '';
  reports: NodeReport[] = [];
  remedy = '';
}
const settings = new WeakMap<GithubWorld, Setting>();
const setting = (world: GithubWorld): Setting => {
  const found = settings.get(world) ?? new Setting();
  settings.set(world, found);
  return found;
};

Given(
  'the operator logs in to Vault with the session {string}',
  (world, id) => {
    setting(world).session = String(id);
  }
);
Given("the operator's Vault login is refused", (world) => {
  setting(world).session = null;
});
Given(
  'the enrolled workers are {string} and {string}',
  (world, first: string, second: string) => {
    setting(world).nodes = [first, second];
  }
);
Given('GitHub names no scopes in its answers', (world) => {
  world.github.headers = {};
});
Given('Vault returns {string} whatever was written', (world, value) => {
  setting(world).readBack = String(value);
});
Given('Vault refuses every write', (world) => {
  setting(world).refusesWrites = true;
});
Given('the Vault document of the token does not exist yet', (world) => {
  setting(world).documentExists = false;
});
Given('{string} cannot be reached over SSH', (world, node: string) => {
  setting(world).down.add(node);
});
Given(
  'the sign-in job of {string} ends with {string}',
  (world, node: string, code: string) => {
    setting(world).job.set(node, code);
  }
);

/** The manager's commands: gh and Vault's reads are the stand-ins every
 * scenario of this area shares; Vault's writes and SSH are answered here.
 */
function manager(world: GithubWorld): Runner {
  const at = setting(world);
  const run = world.runner('manager');
  world.commands
    .answer(/^vault kv (patch|put) /, (command, options) => {
      const fresh = command[2] === 'put';
      if (at.refusesWrites || fresh === at.documentExists)
        return failed('PRIVATE raw output');
      world.stored.set('github-token', at.readBack ?? options?.input ?? '');
      return succeeded();
    })
    .answer(/^vault token revoke /, succeeded())
    .answer(/^ssh /, (command) => {
      const node = /--node '([^']+)'/.exec(command.join(' '))![1]!;
      at.contacted.push(node);
      return at.down.has(node)
        ? failed('ssh: connect to host PRIVATE port 22: timed out')
        : succeeded(
            `${JSON.stringify({ name: 'homelab-github', code: at.job.get(node) ?? 'GITHUB_OK' })}\n`
          );
    });
  return (command, options) => {
    if (command[0] === 'vault')
      at.vault.push({
        line: command.join(' '),
        session: options?.env?.['VAULT_TOKEN'],
      });
    return run(command, options);
  };
}

function secrets(world: GithubWorld): SecretsConfig {
  if (world.provider === 'env') return { provider: 'env' };
  if (world.provider === 'sops')
    return { provider: 'sops', file: '/x/secrets.yaml' };
  if (world.provider === 'vault') return world.definition.secrets;
  const directory = mkdtempSync(join(tmpdir(), 'fleet-shared-token-'));
  world.defer(() => rmSync(directory, { recursive: true, force: true }));
  setting(world).directory = join(directory, 'secrets');
  return { provider: 'file', directory: setting(world).directory };
}

const store = (world: GithubWorld, token: string | null): Promise<void> =>
  world.attempt(async () => {
    const at = setting(world);
    at.reports = await storeSharedToken(
      { ...world.definition, secrets: secrets(world) },
      {
        run: manager(world),
        home: '/no-home',
        ask:
          token === null
            ? null
            : (question) => {
                at.asked++;
                at.shownFirst = at.shown.join('\n');
                at.shown.push(question);
                return Promise.resolve(token);
              },
        say: (text) => {
          at.shown.push(text);
        },
        signIn: (argv) => {
          at.signIn = argv;
          return at.session === null ? null : `${at.session}\n`;
        },
        now: () => world.now,
        nodes: at.nodes.map((id) => ({ ...NODE, id, ssh: id })),
      }
    );
    world.checks = at.reports.flatMap((report) => report.checks);
  });

When('the operator stores the token {string} at the terminal', store);
When('the operator stores a token without a terminal', (world) =>
  store(world, null)
);

Then('the store then holds {string} as {string}', (world, token, name) => {
  expect(world.stored.get(String(name))).toBe(String(token));
});
Then(
  'the secret file {string} holds {string} and is readable by its owner only',
  (world, name: string, token: string) => {
    const path = join(setting(world).directory, name);
    expect(readFileSync(path, 'utf8').trim()).toBe(token);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  }
);

const synced = (world: GithubWorld, node: string) => {
  const check = setting(world)
    .reports.find((report) => report.node === node)
    ?.checks.find((entry) => entry.id === 'worker:github-sync');
  setting(world).remedy = check?.remedy?.action ?? '';
  return check?.status === 'pass' ? 'pass' : check?.summary;
};
Then(
  '{string} and {string} each report "worker:github-sync" as {string}',
  (world, first: string, second: string, said: string) => {
    expect([synced(world, first), synced(world, second)]).toEqual([said, said]);
  }
);
Then(
  '{string} reports "worker:github-sync" as {string}',
  (world, node: string, said: string) => {
    expect(synced(world, node)).toBe(said);
  }
);
Then('its remedy mentions {string}', (world, text: string) => {
  expect(setting(world).remedy).toContain(text);
});

Then('the operator was asked once for hidden input', (world) => {
  expect(setting(world).asked).toBe(1);
});
Then('the operator was asked for nothing', (world) => {
  expect(setting(world).asked).toBe(0);
});
Then('before that the operator was shown {string}', (world, text: string) => {
  expect(setting(world).shownFirst).toContain(text);
});
Then('nothing shown to the operator contains {string}', (world, text) => {
  expect(setting(world).shown.length).toBeGreaterThan(0);
  expect(setting(world).shown.join('\n')).not.toContain(String(text));
});
Then(
  'the Vault login was given {string} and {string}',
  (world, first: string, second: string) => {
    expect(setting(world).signIn).toContain(first);
    expect(setting(world).signIn).toContain(second);
  }
);
Then('every Vault command ran in the session {string}', (world, id) => {
  const { vault } = setting(world);
  expect(vault.length).toBeGreaterThan(0);
  for (const { session } of vault) expect(session).toBe(String(id));
});
Then('the last Vault command was {string}', (world, line: string) => {
  expect(setting(world).vault.at(-1)?.line).toBe(line);
});
Then('this command ran: {string}', (world, line: string) => {
  expect(world.lines).toContain(line);
});
Then('no worker was contacted', (world) => {
  expect(setting(world).contacted).toEqual([]);
});
Then('{int} command lines ran on any machine', (world, count: number) => {
  expect(world.lines).toHaveLength(count);
});
