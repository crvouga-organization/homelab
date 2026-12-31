import { expect } from 'bun:test';
import { resolve } from 'node:path';
import { convergeSingletons } from '../../../src/anchor';
import { parseDefinition, type FleetDefinition } from '../../../src/definition';
import { convergeAnchorHub } from '../../../src/monitoring/anchor-hub';
import { handOver } from '../../../src/monitoring/handover';
import { hostsHub, hubUrl, publicDashboardUrl } from '../../../src/topology';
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

Given('the fleet runs no Beszel', (world) => {
  monitoringService(world, (service) => ({ ...service, beszel: false }));
});

Given('the fleet publishes Grafana at {string}', (world, url: string) => {
  monitoringService(world, (service) => ({
    ...service,
    observabilityPublicUrl: url,
  }));
});

Then('these playbooks were run: {string}', (world, names: string) => {
  expect(world.playbooks.map(({ playbook }) => playbook).join(', ')).toBe(
    names
  );
});

Then('the hub was retired without its connector', (world) => {
  expect(world.playbooks[0]?.variables).toEqual({
    beszel_keep_connector: true,
  });
});

Then('the dashboard people are shown is {string}', (world, url: string) => {
  expect(publicDashboardUrl(world.definition!)).toBe(url);
});

Then('the fleet is refused at {string}', (world, path: string) => {
  expect(() => parseDefinition(world.definition!)).toThrow(path);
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
