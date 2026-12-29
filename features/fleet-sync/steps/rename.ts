import { expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { renameWorker } from '../../../bootstrap/worker-renames';
import {
  fleetNodeRename,
  type NodeRenameServices,
} from '../../../src/cli/fleet-node-rename';
import { installedDefinition } from '../../../src/definition';
import { fleet, reloadFleet } from '../../../src/fleet-config';
import type { HubRequest } from '../../../src/monitoring/enroll';
import {
  publishDeployment,
  pullStore,
  readCurrentPointer,
  readDeploymentManifest,
  readWorkerStatus,
  writeWorkerStatus,
  type PullStore,
} from '../../../src/pull/store';
import { knownHostsPath, readPinsWith } from '../../../src/ssh-connection';
import { databasePath } from '../../../src/state/paths';
import { STATE_ROSTER } from '../../../src/state/roster';
import {
  readDocument,
  readHead,
  writeDocument,
  type StoredName,
} from '../../../src/state/store';
import { readPins, workerStatesText } from '../../../src/state/workers';
import type { Inference } from '../../../src/inference';
import type { SecretsLogin } from '../../../src/secrets';
import type { Check, CommandResult } from '../../../src/types';
import { failed, succeeded } from '../../support/commands';
import { declareFleet, workersOf } from '../../support/fleet';
import type { DataTable } from '../../support/gherkin';
import { fleetSync, temporary, type FleetSyncWorld } from '../support/world';

/** rename, against a fleet state and a bucket on disk, and a Vault, a worker
 * and a hub that answer from memory. */
const { Given, When, Then } = fleetSync;

const REVISION = 'a'.repeat(40);
const HOST_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeKeyOfTheRenamedOne';
const OLD_ACCESSOR = 'accessor-of-worker-one';

interface Renaming {
  root: string;
  config: string;
  store: PullStore;
  /** Whether the configuration is kept in the fleet state only. */
  stored: boolean;
  revision: string;
  /** Vault: each document's token and accessor, by the worker it is of. */
  documents: Map<string, { token: string; accessor: string }>;
  policies: Set<string>;
  revoked: string[];
  issued: number;
  /** The worker: whether it answers SSH, and the token it is logged in with. */
  reachable: boolean;
  session: string;
  /** The token of each worker the scenario must never see in a command. */
  tokens: string[];
  systems: { id: string; name: string; host: string }[];
  secrets: Map<string, string>;
  login: SecretsLogin;
  localHostName: string;
  /** The command words at which the process is killed, once. */
  killAt: string | null;
  before: Record<string, string | null>;
}
const renamings = new WeakMap<FleetSyncWorld, Renaming>();
const at = (world: FleetSyncWorld): Renaming => renamings.get(world)!;

const DOCUMENTS: StoredName[] = [
  'definition',
  'roster',
  'enrollment',
  'workers',
];
const documents = (state: Renaming) =>
  Object.fromEntries(
    DOCUMENTS.map((name) => [
      name,
      readDocument(databasePath(state.root), name),
    ])
  );
const document = (state: Renaming, name: StoredName): unknown =>
  JSON.parse(readDocument(databasePath(state.root), name)!);

const owner = (command: string[]): string =>
  /workers\/([a-z0-9-]+)$/.exec(
    command.find((arg) => /^fleet\/workers\//.test(arg)) ?? ''
  )?.[1] ?? '';

function vault(state: Renaming, command: string[], input = ''): CommandResult {
  const line = command.join(' ');
  const id = owner(command);
  const held = state.documents.get(id);
  if (line.includes('kv get')) {
    if (!held) return failed('no value found');
    return succeeded(
      `${line.includes('-field=token') ? held.token : held.accessor}\n`
    );
  }
  if (line.includes('policy write')) {
    state.policies.add(command.at(-2)!);
    return succeeded();
  }
  if (line.includes('policy delete')) {
    state.policies.delete(command.at(-1)!);
    return succeeded();
  }
  if (line.includes('token create')) {
    state.issued += 1;
    const token = `placeholder-token-${randomUUID()}`;
    state.tokens.push(token);
    return succeeded(
      JSON.stringify({
        auth: { client_token: token, accessor: `accessor-${state.issued}-new` },
      })
    );
  }
  if (line.includes('kv put')) {
    const accessor = command.find((arg) => arg.startsWith('accessor='))!;
    state.documents.set(id, { token: input, accessor: accessor.slice(9) });
    return succeeded();
  }
  if (line.includes('token revoke')) {
    state.revoked.push(command.at(-1)!);
    return succeeded();
  }
  if (line.includes('kv metadata delete')) {
    state.documents.delete(id);
    return succeeded();
  }
  return failed();
}

/** The worker over SSH: it holds one Vault token, and Vault refuses a login
 * with one that was revoked. */
function worker(state: Renaming, command: string[], input = ''): CommandResult {
  if (!state.reachable) return { ...failed(), reason: 'timeout' };
  const line = command.join(' ');
  if (line.includes('lookup-self')) return succeeded(`${state.session}\n`);
  if (line.includes("'login'")) {
    const token = [...state.documents.values()].find(
      (entry) => entry.token === input.trim()
    );
    if (!token || state.revoked.includes(token.accessor)) return failed();
    state.session = token.accessor;
    return succeeded();
  }
  return succeeded();
}

function hub(state: Renaming): HubRequest {
  return async (path, body, method) => {
    const id = /\/systems\/records\/([a-z0-9]{15})$/.exec(path)?.[1];
    if (id && method === 'PATCH')
      return Object.assign(
        state.systems.find((entry) => entry.id === id)!,
        body
      );
    const name = /name="([^"]+)"/.exec(decodeURIComponent(path))?.[1];
    return { items: state.systems.filter((entry) => entry.name === name) };
  };
}

function services(world: FleetSyncWorld): NodeRenameServices {
  const state = at(world);
  return {
    run: world.commands.run,
    roster: STATE_ROSTER,
    definition: () => fleet,
    reload: () => {
      if (state.stored)
        writeFileSync(
          state.config,
          readDocument(databasePath(state.root), 'definition')!
        );
      reloadFleet();
    },
    stored: () => state.stored,
    vault: () => true,
    secrets: Object.assign(
      async (name: string, node?: string) =>
        state.secrets.get(node ? `${name}-${node}` : name) ?? null,
      { login: async () => state.login }
    ),
    state: () => ({
      root: state.root,
      bucket: null,
      run: world.commands.run,
      holder: null,
    }),
    deployments: () => state.store,
    revision: () => state.revision,
    monitoring: async () => hub(state),
  };
}

const change = (
  state: Renaming,
  edit: (configuration: Record<string, unknown>) => void
) => {
  const configuration = JSON.parse(
    readFileSync(state.config, 'utf8')
  ) as Record<string, unknown>;
  edit(configuration);
  writeFileSync(state.config, `${JSON.stringify(configuration, null, 2)}\n`);
  reloadFleet();
};

/** The project's fleet.json with the rename, as its owner declares it. */
const declare = (state: Renaming, to: string) => {
  writeFileSync(
    state.config,
    JSON.stringify(
      renameWorker(JSON.parse(readFileSync(state.config, 'utf8')) as object, {
        from: 'worker-one',
        to,
      })
    )
  );
  reloadFleet();
};

Given(
  'a fleet of {string} and {string} that pull their deployments',
  async (world, first: string, second: string) => {
    const config = declareFleet(world, (declared) => {
      // Reached from declared data: the host key is pinned by the worker's id.
      for (const entry of workersOf(declared)) delete entry['ssh'];
      declared['canary'] = first;
    });
    const home = temporary(world, 'homelab-rename-');
    const root = join(home, 'state');
    const earlier = process.env['HOMELAB_STATE'];
    process.env['HOMELAB_STATE'] = root;
    readPinsWith(() => readPins());
    world.defer(() => {
      readPinsWith(null);
      process.env['HOMELAB_STATE'] = earlier;
    });
    const store = pullStore({ kind: 'directory', path: join(home, 'bucket') })!;
    const state: Renaming = {
      root,
      config,
      store,
      stored: false,
      revision: REVISION,
      documents: new Map([
        [
          first,
          {
            token: `placeholder-token-${randomUUID()}`,
            accessor: OLD_ACCESSOR,
          },
        ],
      ]),
      policies: new Set([`fleet-worker-${first}`]),
      revoked: [],
      issued: 0,
      reachable: true,
      session: OLD_ACCESSOR,
      tokens: [],
      systems: [{ id: 'a'.repeat(15), name: first, host: 'before' }],
      secrets: new Map(),
      login: 'held',
      localHostName: 'manager-mac',
      killAt: null,
      before: {},
    };
    renamings.set(world, state);
    const file = databasePath(root);
    writeDocument(file, 'definition', readFileSync(config, 'utf8'));
    writeDocument(
      file,
      'roster',
      JSON.stringify({
        version: 1,
        nodes: [first, second].map((id) => ({
          id,
          ssh: `${id}.tail0a1b2c.ts.net`,
          workspace: '/home/dev',
          tailscaleId: `device-of-${id}`,
        })),
      })
    );
    writeDocument(
      file,
      'enrollment',
      JSON.stringify({
        version: 1,
        id: 'manager',
        approvedRevision: REVISION,
        appliedRevision: REVISION,
        workers: { [first]: REVISION, [second]: REVISION },
        retired: { 'worker-new': '2026-10-01T00:00:00.000Z' },
      })
    );
    writeDocument(
      file,
      'workers',
      workerStatesText({
        version: 1,
        workers: { [first]: { hostKey: HOST_KEY } },
      })
    );
    await publishDeployment(store, {
      revision: REVISION,
      sourceRepository: 'https://example.invalid/homelab.git',
      config: installedDefinition(fleet),
      restartBusy: true,
      allowMiseDowngrade: false,
      parkedWorkers: [],
      canary: first,
      bundleBytes: new TextEncoder().encode('bundle'),
    });
    await report(state, first);
    world.commands.answer(
      () => true,
      (command, options) => {
        if (state.killAt && command.join(' ').includes(state.killAt)) {
          state.killAt = null;
          throw new Error('killed');
        }
        if (command[0] === 'vault')
          return vault(state, command, options?.input);
        if (command[0] === 'ssh') return worker(state, command, options?.input);
        if (command[0] === 'scutil')
          return succeeded(`${state.localHostName}\n`);
        return failed();
      }
    );
    state.before = documents(state);
  }
);

/** What the worker's own pull leaves in the bucket. */
async function report(state: Renaming, id: string): Promise<void> {
  const pointer = (await readCurrentPointer(state.store))!;
  const manifest = (await readDeploymentManifest(
    state.store,
    pointer.deploymentId
  ))!;
  await writeWorkerStatus(state.store, {
    version: 1,
    node: id,
    deploymentId: manifest.id,
    revision: manifest.revision,
    configSha256: manifest.configSha256,
    status: 'converged',
    ok: true,
    verifiedAt: new Date().toISOString(),
    durationMs: 1,
    checks: [],
  });
}

const manifest = async (state: Renaming) =>
  (await readDeploymentManifest(
    state.store,
    (await readCurrentPointer(state.store))!.deploymentId
  ))!;

Given(
  "the project's fleet.json declares that {string} was {string}",
  (world, to: string, _from: string) => declare(at(world), to)
);
Given(
  "the project's fleet.json also gives it the tailnet name {string}",
  (world, name: string) =>
    change(at(world), (configuration) => {
      const entry = workersOf(configuration)[0]!;
      (entry['network'] as Record<string, unknown>)['tailscaleName'] = name;
    })
);
Given('both workers run on a UPS plugged into {string}', (world, id: string) =>
  change(at(world), (configuration) => {
    for (const entry of workersOf(configuration)) entry['ups'] = id;
  })
);
Given(
  'the configuration is kept in the fleet state, with {string} as the anchor',
  (world, id: string) => {
    const state = at(world);
    state.stored = true;
    change(state, (configuration) => {
      configuration['anchor'] = id;
    });
    writeDocument(
      databasePath(state.root),
      'definition',
      readFileSync(state.config, 'utf8')
    );
  }
);

/** Models on the first worker, whose origin has its bearer under both ids and
 * the token of a tunnel under the old one alone. */
const serve = (
  state: Renaming,
  gateway: NonNullable<Inference['gateway']>
): void => {
  for (const id of ['worker-one', 'worker-new'])
    state.secrets.set(`inference-origin-token-${id}`, 'placeholder-origin');
  state.secrets.set('inference-tunnel-token-worker-one', 'placeholder-tunnel');
  change(state, (configuration) => {
    const id = String(workersOf(configuration)[0]!['id']);
    (configuration['services'] as Record<string, unknown>)['inference'] = {
      gateway,
      catalog: {},
      nodes: {
        [id]: { backend: 'cpu', reserveMiB: 0, budgetMiB: 1024, models: [] },
      },
    };
  });
};

Given(
  'the models of "worker-one" stay private, and only a tunnel\'s token is missing for "worker-new"',
  (world) => serve(at(world), 'private')
);

const OBSTACLES: Record<string, (state: Renaming) => void> = {
  'worker-one serves models through a tunnel whose token worker-new lacks': (
    state
  ) => serve(state, 'cloudflare-worker'),
  'the worker is parked': (state) =>
    writeDocument(
      databasePath(state.root),
      'workers',
      workerStatesText({
        version: 1,
        workers: { 'worker-one': { parkedAt: '2026-11-01T00:00:00.000Z' } },
      })
    ),
  'Vault holds a token of another worker-new': (state) =>
    void state.documents.set('worker-new', {
      token: 'placeholder-token-of-another',
      accessor: 'accessor-of-another',
    }),
  'each worker has its own GitHub token and worker-new has none': (state) => {
    state.secrets.set('github-token-worker-one', 'placeholder-github');
    change(state, (configuration) => {
      configuration['github'] = { credential: 'per-node' };
    });
  },
  'each worker has its own GitHub token and the provider does not answer': (
    state
  ) => {
    state.login = 'unreachable';
    change(state, (configuration) => {
      configuration['github'] = { credential: 'per-node' };
    });
  },
  'the workers are deployed another release': (state) => {
    state.revision = 'b'.repeat(40);
  },
  'the roster has neither id': (state) =>
    writeDocument(
      databasePath(state.root),
      'roster',
      JSON.stringify({
        version: 1,
        nodes: [
          {
            id: 'worker-two',
            ssh: 'worker-two.tail0a1b2c.ts.net',
            workspace: '/home/dev',
          },
        ],
      })
    ),
};
Given(/^this stands in the way: (.+)$/, (world, obstacle: string) => {
  const state = at(world);
  OBSTACLES[obstacle]!(state);
  state.before = documents(state);
});

Given('the worker does not answer', (world) => {
  at(world).reachable = false;
});
Given('the worker answers again', (world) => {
  at(world).reachable = true;
});
Given('the command is killed at {string}', (world, words: string) => {
  at(world).killAt = words;
});
Given('the worker has reported as {string}', (world, id: string) =>
  report(at(world), id)
);
Given(
  'the manager calls itself {string}, and fleet.json has it as {string}',
  (world, name: string, id: string) => {
    at(world).localHostName = name;
    change(at(world), (configuration) => {
      (configuration['manager'] as Record<string, unknown>)['id'] = id;
    });
  }
);

const rename = async (
  world: FleetSyncWorld,
  from: string,
  to: string,
  apply: boolean
) => {
  world.failure = undefined;
  try {
    world.outcome = await fleetNodeRename(
      { from, to, ...(apply ? { apply, yes: true } : {}) },
      services(world)
    );
  } catch (error) {
    world.failure = error as Error;
  }
};
When(
  /^the operator (?:renames|has renamed) "([^"]+)" to "([^"]+)"( without --apply --yes)?$/,
  (world, from: string, to: string, previewed: string | undefined) =>
    rename(world, from, to, !previewed)
);

const checks = (world: FleetSyncWorld): Check[] => {
  if (world.failure) throw world.failure;
  return (world.outcome!.data as { nodes: { checks: Check[] }[] }).nodes[0]!
    .checks;
};

Then('the rename reports:', (world, table: DataTable) => {
  const reported = checks(world);
  for (const [id, status, summary] of table.rows())
    expect(reported).toContainEqual(
      expect.objectContaining({
        id: id!,
        status: status!,
        ...(summary ? { summary: expect.stringContaining(summary) } : {}),
      })
    );
});
Then('the rename only plans', (world) => {
  expect(checks(world).every((check) => check.status === 'skip')).toBe(true);
});
Then('the process was killed', (world) => {
  expect(world.failure?.message).toBe('killed');
});
Then('nothing of the fleet was changed', async (world) => {
  const state = at(world);
  expect(documents(state)).toEqual(state.before);
  expect(state.revoked).toEqual([]);
  expect(state.issued).toBe(0);
  expect((await manifest(state)).config).not.toContain('renamedFrom');
  expect(state.systems[0]!.name).toBe('worker-one');
});
Then(
  'the fleet state knows {string} in every record and {string} in none',
  (world, to: string, from: string) => {
    const state = at(world);
    const roster = document(state, 'roster') as {
      nodes: { id: string; tailscaleId: string }[];
    };
    expect(roster.nodes.map((node) => node.id)).toEqual([to, 'worker-two']);
    expect(roster.nodes[0]!.tailscaleId).toBe(`device-of-${from}`);
    const enrollment = document(state, 'enrollment') as {
      workers: object;
      retired: object;
    };
    expect(enrollment.workers).toEqual({
      [to]: REVISION,
      'worker-two': REVISION,
    });
    expect(enrollment.retired).toEqual({});
    expect(document(state, 'workers')).toMatchObject({
      workers: { [to]: { hostKey: HOST_KEY } },
    });
    const definition = document(state, 'definition') as {
      canary: string;
      workers: object[];
    };
    expect(definition.canary).toBe(to);
    expect(definition.workers[0]).toMatchObject({ id: to, renamedFrom: from });
  }
);
Then('all of it was one change of the fleet state', (world) => {
  const { root } = at(world);
  // The fixture wrote four documents, one at a time.
  expect(readHead(databasePath(root))?.sequence).toBe(5);
});
Then('the roster reaches {string} at {string}', (world, id: string, ssh) => {
  const roster = document(at(world), 'roster') as {
    nodes: { id: string; ssh: string }[];
  };
  expect(roster.nodes.find((node) => node.id === id)?.ssh).toBe(ssh as string);
});
Then('the anchor in the fleet state is {string}', (world, id: string) => {
  expect(document(at(world), 'definition')).toMatchObject({ anchor: id });
});
Then(
  'both workers in the fleet state run on a UPS plugged into {string}',
  (world, id: string) => {
    expect(document(at(world), 'definition')).toMatchObject({
      workers: [{ ups: id }, { ups: id }],
    });
  }
);
Then(
  'the worker is trusted by the same host key as {string}, and not as {string}',
  (_world, to: string, from: string) => {
    const text = readFileSync(knownHostsPath(), 'utf8');
    expect(text).toContain(`homelab-${to} ${HOST_KEY}\n`);
    expect(text).not.toContain(`homelab-${from} `);
  }
);
Then(
  'the deployment names the canary {string} and has {string} in its configuration',
  async (world, canary: string, id: string) => {
    const published = await manifest(at(world));
    expect(published.canary).toBe(canary);
    expect(published.config).toContain(`"id": "${id}"`);
    expect(published.revision).toBe(REVISION);
    // A turn that is running is not cut off by a rename.
    expect(published.restartBusy).toBe(false);
  }
);
Then(
  'the worker uses the token of {string} and only the old one is revoked',
  (world, id: string) => {
    const state = at(world);
    expect(state.session).toBe(state.documents.get(id)!.accessor);
    // Vault takes a second revocation of a token that is gone.
    expect(new Set(state.revoked)).toEqual(new Set([OLD_ACCESSOR]));
    expect([...state.documents.keys()]).toEqual([id]);
    expect([...state.policies]).toEqual([`fleet-worker-${id}`]);
  }
);
Then('the token the worker uses is not revoked', (world) => {
  const state = at(world);
  expect(state.revoked).not.toContain(state.session);
});
Then('the old token is not revoked', (world) => {
  expect(at(world).revoked).toEqual([]);
});
Then('no command line and no report contains a token', (world) => {
  const { tokens } = at(world);
  expect(tokens.length).toBeGreaterThan(0);
  const seen =
    JSON.stringify(world.commands.calls.map((call) => call.command)) +
    JSON.stringify(world.outcome);
  for (const token of tokens) expect(seen).not.toContain(token);
});
Then(
  'the hub still has one system for it, named {string}',
  (world, name: string) => {
    expect(at(world).systems).toEqual([
      expect.objectContaining({ id: 'a'.repeat(15), name }),
    ]);
  }
);
Then(
  'the bucket holds a report of {string} and none of {string}',
  async (world, to: string, from: string) => {
    const { store } = at(world);
    expect(await readWorkerStatus(store, to)).not.toBeNull();
    expect(await readWorkerStatus(store, from)).toBeNull();
  }
);
Then('running it again changes nothing', async (world) => {
  const state = at(world);
  const before = [
    documents(state),
    (await manifest(state)).id,
    state.issued,
    [...state.revoked],
  ];
  await rename(world, 'worker-one', 'worker-new', true);
  expect(checks(world).some((check) => check.status === 'fail')).toBe(false);
  expect([
    documents(state),
    (await manifest(state)).id,
    state.issued,
    state.revoked,
  ]).toEqual(before);
});
Then('the fleet state names the manager {string}', (world, id: string) => {
  expect(document(at(world), 'definition')).toMatchObject({ manager: { id } });
  expect(existsSync(at(world).config)).toBe(true);
});
