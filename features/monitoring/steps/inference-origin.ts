import { expect } from 'bun:test';
import { resolve } from 'node:path';
import { convergeInferenceOrigin } from '../../../src/inference-origin';
import { fleet } from '../../../src/fleet-config';
import type { Inference } from '../../../src/inference';
import { workerVaultPolicy } from '../../../src/worker-credentials';
import { deploymentBlocking } from '../../../src/types';
import { commandLine } from '../../support/answers';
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

// What systemd-analyze writes, to its error stream, about a unit with and
// without a condition that does not hold.
const CONDITIONS = {
  somebody: `homelab-inference-tunnel.service: ConditionPathExists=/etc/open failed.
Conditions failed.`,
  nobody: 'Conditions succeeded.',
};

Given(
  /^(somebody|nobody) holds the tunnel closed on that worker$/,
  (world, who: string) => {
    world.commands.answer(
      commandLine(
        'systemd-analyze condition --unit=homelab-inference-tunnel.service'
      ),
      {
        ok: who === 'nobody',
        stdout: '',
        stderr: CONDITIONS[who as keyof typeof CONDITIONS],
      }
    );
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
