import { expect } from 'bun:test';
import { resolve } from 'node:path';
import { convergeInferenceOrigin } from '../../../src/inference-origin';
import { fleet } from '../../../src/fleet-config';
import { workerVaultPolicy } from '../../../src/worker-credentials';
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
          gateway: gateway as 'cloudflare-worker',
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
