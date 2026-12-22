import { expect } from 'bun:test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { runCommand } from '../../../src/runner';
import type { CommandResult, Runner } from '../../../src/types';
import type { VaultConfig } from '../../../src/vault-config';
import { fleet } from '../../../src/fleet-config';
import type { SecretsConfig } from '../../../src/secrets';
import { sessionAccessor } from '../../../src/cli/fleet-sync-vault';
import { openSecretStore } from '../../../src/secrets-store';
import type { Check } from '../../../src/types';
import {
  grantWorkerSecrets,
  issuedAccessor,
  issueWorkerToken,
  revokeWorkerToken,
  workerTokenLocation,
} from '../../../src/worker-credentials';
import { fleetSync, temporary, type FleetSyncWorld } from '../support/world';

/** A real Vault development server: the policies homelab writes are
 * checked by Vault itself.
 */
const { Given, When, Then } = fleetSync;

interface DevVault {
  config: VaultConfig;
  home: string;
  root: string;
  tokens: Map<string, string>;
  answer?: CommandResult;
  granted?: Check[];
  asked?: { expected: string; answered: string | null };
  /** Where the fleet keeps its GitHub token, when not the shared document. */
  githubDocument?: string;
  session?: string;
  readBack?: string | null;
}
const servers = new WeakMap<FleetSyncWorld, DevVault>();

const server = (world: FleetSyncWorld): DevVault => {
  const found = servers.get(world);
  if (!found) throw new Error('The scenario has no Vault server.');
  return found;
};

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() =>
        typeof address === 'object' && address
          ? resolve(address.port)
          : reject(new Error('No port'))
      );
    });
  });
}

/** Runs vault as `token`. */
const as =
  (vault: DevVault, token: string): Runner =>
  (command, options = {}) =>
    runCommand(command, {
      ...options,
      env: {
        ...options.env,
        HOME: vault.home,
        VAULT_ADDR: vault.config.addr,
        VAULT_TOKEN: token,
      },
    });

Given(
  "a Vault development server holding the fleet's shared document",
  async (world) => {
    const home = temporary(world, 'fleet-vault-home-');
    const port = await freePort();
    const root = `root-${randomUUID()}`;
    const child: ChildProcess = spawn(
      'vault',
      [
        'server',
        '-dev',
        '-dev-no-store-token',
        `-dev-listen-address=127.0.0.1:${port}`,
      ],
      {
        stdio: 'ignore',
        env: { ...process.env, HOME: home, VAULT_DEV_ROOT_TOKEN_ID: root },
      }
    );
    world.defer(() => {
      child.kill('SIGKILL');
    });
    const vault: DevVault = {
      home,
      config: {
        addr: `http://127.0.0.1:${port}`,
        mount: 'secret',
        project: 'fleet',
        config: 'prd',
      },
      root,
      tokens: new Map(),
    };
    servers.set(world, vault);
    const run = as(vault, root);
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((await run(['vault', 'status'])).ok) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const shared = await run([
      'vault',
      'kv',
      'put',
      '-mount=secret',
      'fleet/prd',
      'SHARED_VALUE=shared-value',
    ]);
    expect(shared.ok).toBe(true);
  }
);

Given(
  'the manager has issued {string} and {string} their tokens',
  async (world, first: string, second: string) => {
    const vault = server(world);
    const run = as(vault, vault.root);
    for (const id of [first, second]) {
      expect((await issueWorkerToken(id, run, vault.config)).status).toBe(
        'pass'
      );
      const location = workerTokenLocation(id, vault.config);
      const token = await run([
        'vault',
        'kv',
        'get',
        `-mount=${location.mount}`,
        '-field=token',
        location.path,
      ]);
      vault.tokens.set(id, token.stdout.trim());
    }
  }
);

When(
  '{string} reads the token document of {string} with its own token',
  async (world, reader: string, owner: string) => {
    const vault = server(world);
    const location = workerTokenLocation(owner, vault.config);
    vault.answer = await as(
      vault,
      vault.tokens.get(reader)!
    )([
      'vault',
      'kv',
      'get',
      `-mount=${location.mount}`,
      '-field=accessor',
      location.path,
    ]);
  }
);

When('the manager revokes the token of {string}', async (world, id: string) => {
  const vault = server(world);
  const check = await revokeWorkerToken(
    id,
    as(vault, vault.root),
    vault.config
  );
  expect(check.status).toBe('pass');
});

Given(
  'the token of {string} was revoked and its document is still there',
  async (world, id: string) => {
    const vault = server(world);
    const run = as(vault, vault.root);
    const accessor = await issuedAccessor(id, run, vault.config);
    const command = ['vault', 'token', 'revoke', '-accessor', accessor];
    expect((await run(command)).ok).toBe(true);
    expect(await issuedAccessor(id, run, vault.config)).toBe(accessor);
  }
);

When(
  '{string} is asked which token it is logged in with',
  async (world, id: string) => {
    const vault = server(world);
    vault.asked = {
      expected: await issuedAccessor(id, as(vault, vault.root), vault.config),
      // The command the manager sends over SSH, run here as the worker.
      answered: await sessionAccessor(
        { id, ssh: id, workspace: '/home/dev', required: [] },
        (command, options) => {
          const words = [...command.at(-1)!.matchAll(/'([^']*)'/g)].map(
            (word) => word[1]!
          );
          return as(vault, vault.tokens.get(id)!)(
            words
              .slice(words.indexOf('vault'))
              .map((word) =>
                word.startsWith('-address=')
                  ? `-address=${vault.config.addr}`
                  : word
              ),
            options
          );
        }
      ),
    };
  }
);

Then('it answers with the accessor in its own document', (world) => {
  const { expected, answered } = server(world).asked!;
  expect(expected).not.toBe('');
  expect(answered).toBe(expected);
});

Then('Vault refuses it', (world) => {
  const answer = server(world).answer!;
  expect(answer.ok).toBe(false);
  expect(answer.stderr).toContain('permission denied');
});

Then('Vault answers it', (world) => {
  expect(server(world).answer!.ok).toBe(true);
});

Then(
  "{string} can read the fleet's shared document",
  async (world, id: string) => {
    const vault = server(world);
    const read = await as(
      vault,
      vault.tokens.get(id)!
    )([
      'vault',
      'kv',
      'get',
      '-mount=secret',
      '-field=SHARED_VALUE',
      'fleet/prd',
    ]);
    expect(read.stdout.trim()).toBe('shared-value');
  }
);

// ── The anchor's secrets ─────────────────────────────────────────────────

const HAND_WRITTEN = 'path "secret/data/fleet/prd" { capabilities = ["read"] }';

const TUNNEL = ['-mount=secret', 'beszel/tunnel'];

async function nameAnchor(
  world: FleetSyncWorld,
  anchor: string
): Promise<void> {
  const vault = server(world);
  const run = as(vault, vault.root);
  const put = await run([
    'vault',
    'kv',
    'put',
    ...TUNNEL,
    'TUNNEL_TOKEN=tunnel-value',
  ]);
  expect(put.ok).toBe(true);
  vault.granted = await grantWorkerSecrets(
    { ...fleet, anchor },
    run,
    vault.config
  );
}

const readTunnel = (world: FleetSyncWorld, id: string) => {
  const vault = server(world);
  return as(vault, vault.tokens.get(id)!)(['vault', 'kv', 'get', ...TUNNEL]);
};

Given(
  "the anchor was {string}, which can read the tunnel's document",
  async (world, anchor: string) => {
    await nameAnchor(world, anchor);
    expect((await readTunnel(world, anchor)).ok).toBe(true);
  }
);

When(
  'the fleet names the anchor {string} and the manager grants its secrets',
  nameAnchor
);

Then(
  /^"([^"]+)" (can|cannot) read the tunnel's document$/,
  async (world, id: string, may: string) => {
    const read = await readTunnel(world, id);
    expect(read.ok).toBe(may === 'can');
    if (may === 'cannot') expect(read.stderr).toContain('permission denied');
  }
);

Given('the policy of {string} was replaced by hand', async (world, id) => {
  const vault = server(world);
  const written = await as(vault, vault.root)(
    ['vault', 'policy', 'write', `fleet-worker-${String(id)}`, '-'],
    { input: HAND_WRITTEN }
  );
  expect(written.ok).toBe(true);
});

Then('granting fails with {string}', (world, code: string) => {
  const failed = server(world).granted!.filter(
    (check) => check.status === 'fail'
  );
  expect(failed.map((check) => check.summary)).toEqual([code]);
});

Then(
  'the policy of {string} is still the one written by hand',
  async (world, id: string) => {
    const vault = server(world);
    const read = await as(
      vault,
      vault.root
    )(['vault', 'policy', 'read', `fleet-worker-${id}`]);
    expect(read.stdout.trim()).toBe(HAND_WRITTEN);
  }
);

const lookup = (vault: DevVault, id: string) =>
  as(vault, vault.tokens.get(id)!)(['vault', 'token', 'lookup']);

Then(
  'the earlier token of {string} no longer authenticates',
  async (world, id: string) => {
    expect((await lookup(server(world), id)).ok).toBe(false);
  }
);

Then('the token of {string} still authenticates', async (world, id: string) => {
  expect((await lookup(server(world), id)).ok).toBe(true);
});

Then('the development server has not stored a Vault login', (world) => {
  expect(existsSync(join(server(world).home, '.vault-token'))).toBe(false);
});

// ── The shared GitHub token ──────────────────────────────────────────────

const PASSWORD = 'password-of-the-stand-in';

Given(
  'Vault has the user {string}, who may write the fleet mount',
  async (world, user: string) => {
    const vault = server(world);
    const run = as(vault, vault.root);
    const steps: [string[], string?][] = [
      [['vault', 'auth', 'enable', 'userpass']],
      [
        ['vault', 'policy', 'write', 'fleet-operator', '-'],
        'path "secret/data/fleet/*" { capabilities = ["create", "read", "update", "patch"] }',
      ],
      [
        [
          'vault',
          'write',
          `auth/userpass/users/${user}`,
          'policies=fleet-operator',
          `password=${PASSWORD}`,
        ],
      ],
    ];
    for (const [command, input] of steps)
      expect((await run(command, input ? { input } : {})).ok).toBe(true);
  }
);

Given(
  'the fleet keeps the GitHub token in the document {string}',
  (world, path: string) => {
    server(world).githubDocument = path;
  }
);

When(
  '{string} stores the GitHub token {string} through Vault',
  async (world, user: string, token: string) => {
    const vault = server(world);
    const secrets = fleet.secrets as Extract<
      SecretsConfig,
      { provider: 'vault' }
    >;
    const store = await openSecretStore(
      {
        ...secrets,
        address: vault.config.addr,
        locations: {
          ...secrets.locations,
          ...(vault.githubDocument
            ? { 'github-token': { path: vault.githubDocument, field: 'token' } }
            : {}),
        },
      },
      user,
      {
        // Nobody is at a terminal: the password is given on standard input.
        run: (command, options = {}) =>
          runCommand(command, {
            ...options,
            env: { ...options.env, HOME: vault.home },
          }),
        home: vault.home,
        signIn: (argv) => {
          const login = spawnSync(argv[0]!, [...argv.slice(1), 'password=-'], {
            input: PASSWORD,
            encoding: 'utf8',
            env: { ...process.env, HOME: vault.home },
          });
          vault.session = login.stdout.trim();
          return login.status === 0 ? login.stdout : null;
        },
      }
    );
    expect(store).not.toBeNull();
    expect(await store!.write('github-token', token)).toBe(true);
    vault.readBack = await store!.read('github-token');
    expect(await store!.close()).toBe(true);
  }
);

Then('the token read back is {string}', (world, token: string) => {
  expect(server(world).readBack).toBe(token);
});
Then('the session it was stored in no longer authenticates', async (world) => {
  const vault = server(world);
  const answer = await as(vault, vault.session!)(['vault', 'token', 'lookup']);
  expect(answer.ok).toBe(false);
});
