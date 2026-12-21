import { expect } from 'bun:test';
import { resolve } from 'node:path';
import { convergeSingletons } from '../../../src/anchor';
import type { FleetDefinition } from '../../../src/definition';
import { convergeAnchorHub } from '../../../src/monitoring/anchor-hub';
import { handOver } from '../../../src/monitoring/handover';
import { hostsHub, hubUrl } from '../../../src/topology';
import {
  workerPolicyName,
  workerVaultPolicy,
} from '../../../src/worker-credentials';
import { succeeded } from '../../support/commands';
import { monitoring, type MonitoringWorld } from './world';

/** The singleton services on the anchor, and what the other machines do. */
const { Given, When, Then } = monitoring;

const root = resolve(import.meta.dir, '../../..');

const change = (
  world: MonitoringWorld,
  edit: (definition: FleetDefinition) => FleetDefinition
): void => {
  world.definition = edit(world.definition!);
};

const monitoringService = (
  world: MonitoringWorld,
  edit: (
    service: FleetDefinition['services']['monitoring']
  ) => FleetDefinition['services']['monitoring']
): void =>
  change(world, (definition) => ({
    ...definition,
    services: {
      ...definition.services,
      monitoring: edit(definition.services.monitoring),
    },
  }));

Given('the fleet names the anchor {string}', (world, anchor: string) => {
  change(world, (definition) => ({ ...definition, anchor }));
});

Given('the fleet names no anchor', (world) => {
  change(world, ({ anchor: _, ...definition }) => definition);
});

Given('the fleet declares that the dashboard signs nobody in', (world) => {
  monitoringService(world, (service) => ({ ...service, autoLogin: false }));
});

Given('the fleet declares no hub backups', (world) => {
  monitoringService(world, ({ backups: _, ...service }) => service);
});

Given(
  'the anchor {string} holds the policy homelab writes for it',
  (world, anchor: string) => {
    const { secrets } = world.definition!;
    if (secrets.provider !== 'vault') throw new Error('The example uses Vault');
    world.commands.answer(
      (command) =>
        command[2] === 'read' && command.at(-1) === workerPolicyName(anchor),
      succeeded(
        workerVaultPolicy(
          anchor,
          undefined,
          secrets.document,
          world.definition!
        )
      )
    );
  }
);

Then("the hub's private address is {string}", (world, address: string) => {
  expect(hubUrl(world.definition!)).toBe(address);
});

Then(
  /^"([^"]+)" (hosts|does not host) the hub$/,
  (world, machine: string, hosts: string) => {
    expect(hostsHub(world.definition!, machine)).toBe(hosts === 'hosts');
  }
);

When('the hub is converged on the anchor', async (world) => {
  world.checks = await convergeAnchorHub(root, world.definition!, world.run, {
    viewer: async () => world.viewer!,
    backups: async () => world.backups!,
    pause: async () => {},
    receipts: world.receipts!,
  });
});

When(
  'the worker {string} converges the singleton services',
  async (world, worker: string) => {
    world.checks = await convergeSingletons(
      root,
      worker,
      world.definition!,
      world.run
    );
  }
);

When('the manager hands its hub over', async (world) => {
  world.checks = await handOver(root, world.definition!, world.run, {
    account: async () => world.account,
    tailscale: world.tailscale,
  });
});

Then('there are no checks', (world) => {
  expect(world.checks).toEqual([]);
});
