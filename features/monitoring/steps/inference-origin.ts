import { expect } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';
import { convergeInferenceOrigin } from '../../../src/inference-origin';
import { fleet } from '../../../src/fleet-config';
import type { Inference } from '../../../src/inference';
import { workerVaultPolicy } from '../../../src/worker-credentials';
import { deploymentBlocking } from '../../../src/types';
import { playTasks, type Task } from '../../support/ansible';
import type { DataTable } from '../../support/gherkin';
import { monitoring, type MonitoringWorld } from './world';

/** A worker's inference origin, as the worker converges it. */
const { Given, When, Then } = monitoring;

const root = resolve(import.meta.dir, '../../..');

Given(
  'the fleet places inference on {string} behind the gateway {string}',
  (world, worker: string, gateway: string) => {
    const definition = world.definition!;
    world.definition = {
      ...definition,
      services: {
        ...definition.services,
        inference: {
          gateway: gateway as Inference['gateway'],
          catalog: {},
          nodes: {
            [worker]: {
              backend: 'cpu',
              reserveMiB: 512,
              budgetMiB: 2048,
              models: [],
            },
          },
        },
      },
    };
  }
);

Given(
  "the fleet keeps each worker's inference credentials in a document of its own",
  (world) => {
    // Secrets are read through the configuration in force for the whole run.
    const { secrets } = fleet;
    if (secrets.provider !== 'vault') throw new Error('The example uses Vault');
    const { locations } = secrets;
    const before = { ...locations };
    Object.assign(locations, {
      'inference-origin-token': {
        path: 'inference/origins/{node}',
        field: 'ORIGIN_TOKEN',
      },
      'inference-tunnel-token': {
        path: 'inference/tunnels/{node}',
        field: 'TUNNEL_TOKEN',
      },
    });
    world.defer(() => {
      delete locations['inference-origin-token'];
      delete locations['inference-tunnel-token'];
      Object.assign(locations, before);
    });
    world.definition = { ...world.definition!, secrets };
  }
);

When(
  'the worker {string} converges its inference origin',
  async (world, worker: string) => {
    world.checks = await convergeInferenceOrigin(
      root,
      worker,
      world.definition!,
      { run: world.run, receipts: world.receipts! }
    );
  }
);

Then(
  /^that playbook was to (open|close) the tunnel$/,
  (world, what: string) => {
    const variables = world.playbooks[0]?.variables as Record<string, unknown>;
    expect(variables['edge_tunnel']).toBe(what === 'open');
  }
);

/** Every task that asks the origin something before the tunnel opens, against
 * a server that gives everyone the same answer. */
Then(
  'the origin playbook goes on to the tunnel as this says:',
  async (world, table: DataTable) => {
    const playbook = join(root, 'ansible/inference/edge/origins.yml');
    const [{ tasks }] = parse(await readFile(playbook, 'utf8')) as [
      { tasks: Task[] },
    ];
    const tunnel = tasks.findIndex(({ name }) =>
      name.startsWith('Open the independent tunnel')
    );
    const asks = tasks
      .slice(0, tunnel)
      .filter((task) => 'ansible.builtin.uri' in task);
    expect(asks).toHaveLength(1);
    const scratch = await mkdtemp(join(tmpdir(), 'fleet-origin-'));
    world.defer(() => rm(scratch, { recursive: true, force: true }));
    await playTasks(
      scratch,
      table.rows().map(([answer, goesOn]) => {
        const origin = Bun.serve({
          hostname: '127.0.0.1',
          port: 0,
          fetch: () =>
            new Response(null, {
              status: Number(answer),
              headers: { Location: '/' },
            }),
        });
        world.defer(() => origin.stop(true));
        return {
          vars: { edge_origin_port: origin.port },
          tasks: [
            { ...asks[0]!, retries: 1, delay: 0, ignore_errors: true },
            {
              name: `An origin that answers ${answer}`,
              'ansible.builtin.assert': {
                that: [
                  `edge_health is ${goesOn === 'yes' ? 'succeeded' : 'failed'}`,
                ],
              },
            },
          ],
        };
      })
    );
  }
);

Then(
  /^the check (holds|does not hold) the release back$/,
  (world, holds: string) => {
    expect(deploymentBlocking(world.check)).toBe(holds === 'holds');
  }
);

const policy = (world: MonitoringWorld, worker: string): string =>
  workerVaultPolicy(worker, undefined, 'fleet/prd', world.definition!);

Then(
  /^the Vault policy of "([^"]+)" (grants|does not grant) "([^"]+)"$/,
  (world, worker: string, grants: string, path: string) => {
    expect(policy(world, worker).includes(`/data/${path}"`)).toBe(
      grants === 'grants'
    );
  }
);

Given(
  '{string} is a draining rental at {int} {word} per hour',
  (world, id: string, hourlyRate: number, currency: string) => {
    const definition = world.definition!;
    world.definition = {
      ...definition,
      workers: definition.workers.map((worker) =>
        worker.id === id
          ? {
              ...worker,
              labels: { role: 'ephemeral-gpu' },
              draining: true,
              workloads: ['inference'],
              billing: { hourlyRate, currency },
            }
          : worker
      ),
    };
  }
);

Given(
  'the manager approved {string} on {string} device {string}',
  (world, model: string, id: string, device: string) => {
    const settings = world.definition!.services.inference!;
    settings.nodes[id]!.backend = 'cuda';
    settings.catalog[model] = {
      huggingface: {
        repo: 'example/tiny',
        revision: 'a'.repeat(40),
        quantization: 'FP8',
        weightsBytes: 1024,
      },
    };
    settings.placements = [
      {
        model,
        backend: 'cuda',
        engine: 'vllm',
        replicas: 1,
        assigned: { [id]: device },
        context: 1024,
        slots: 1,
        threads: 2,
        memoryMiB: 1024,
        tools: true,
        idleSeconds: 120,
      },
    ];
  }
);

Then(
  'the origin playbook receives this node configuration:',
  (world, config: string) => {
    const [play] = world.playbooks;
    expect(play?.playbook).toBe('origins.yml');
    expect((play?.variables as Record<string, unknown>)['edge_node']).toEqual(
      JSON.parse(config)
    );
  }
);

Then(
  'an update leaves the inference origin in these states:',
  async (world, table: DataTable) => {
    const [play] = parse(
      await readFile(join(root, 'ansible/inference/edge/origins.yml'), 'utf8')
    ) as [{ tasks: Task[] }];
    const start = play.tasks.find(
      (task) => task.name === 'Start or update the inference origin'
    )!;
    const { state } = start['ansible.builtin.systemd_service'] as {
      state: string;
    };
    const scratch = await mkdtemp(join(tmpdir(), 'fleet-origin-state-'));
    world.defer(() => rm(scratch, { recursive: true, force: true }));
    await playTasks(
      scratch,
      table.hashes().map(({ changed, backend, state: expected }) => ({
        vars: {
          edge_node: { backend },
          edge_muse_removed: { changed: false },
          edge_runtime: { changed: changed === 'the runtime' },
          edge_engines: { changed: false },
          edge_origin_credential: { changed: changed === 'the credential' },
          edge_origin_unit: { changed: changed === 'the unit' },
          edge_config: {
            changed: ['the placement', 'only its price'].includes(changed!),
          },
          edge_replacement: {
            stdout: changed === 'the placement' ? 'replace' : 'keep',
          },
          ...(start['vars'] as object),
          chosen: state,
        },
        tasks: [
          {
            name: `After a change of ${changed} on ${backend}`,
            'ansible.builtin.assert': {
              that: [`chosen | trim == '${expected}'`],
            },
          },
        ],
      }))
    );
  }
);
