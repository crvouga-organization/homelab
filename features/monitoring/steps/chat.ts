import { expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { parse } from 'yaml';
import { convergeChat } from '../../../src/chat';
import { parseDefinition, type FleetDefinition } from '../../../src/definition';
import type { Inference } from '../../../src/inference';
import { deploymentBlocking } from '../../../src/types';
import type { DataTable } from '../../support/gherkin';
import { monitoring, type MonitoringWorld } from './world';

/** The private chat, as the worker that hosts it converges it. */
const { Given, When, Then } = monitoring;

const root = resolve(import.meta.dir, '../../..');

const declare = (
  world: MonitoringWorld,
  services: Partial<FleetDefinition['services']>
): void => {
  const definition = world.definition!;
  world.definition = {
    ...definition,
    services: { ...definition.services, ...services },
  };
};

Given(
  '{string} serves these models behind the gateway {string}:',
  (world, worker: string, gateway: string, table: DataTable) => {
    const rows = table.hashes();
    declare(world, {
      inference: {
        gateway: gateway as Inference['gateway'],
        catalog: Object.fromEntries(
          rows.map(({ model }) => [
            model!,
            {
              url: `https://huggingface.co/example/${model}/resolve/${'b'.repeat(40)}/${model}.gguf`,
              sha256: 'a'.repeat(64),
              bytes: 1024,
            },
          ])
        ),
        nodes: {
          [worker]: {
            backend: 'cpu',
            reserveMiB: 512,
            budgetMiB: 4096,
            models: rows.map(({ model, tools }) => ({
              model: model!,
              device: 'cpu',
              state: 'serve',
              context: 1024,
              slots: 1,
              threads: 2,
              memoryMiB: 1024,
              tools: tools === 'yes',
              idleSeconds: 120,
            })),
          },
        },
      } as Inference,
    });
  }
);

Given('the fleet runs its chat on {string}', (world, node: string) => {
  declare(world, { chat: { node } });
});

Given(
  'the chat calls the API on port {int} with the key file {string}',
  (world, port: number, keyFile: string) => {
    const { node } = world.definition!.services.chat!;
    declare(world, { chat: { node, api: { port, keyFile } } });
  }
);

When(
  'the worker {string} converges the chat',
  async (world, worker: string) => {
    world.checks = await convergeChat(
      root,
      worker,
      world.definition!,
      world.run
    );
  }
);

Then('the chat was given the models {string}', (world, models: string) => {
  const variables = world.playbooks[0]?.variables as Record<string, unknown>;
  expect(variables['chat_models']).toEqual(models.split(', '));
});

Then(
  'the chat calls port {int} with the key in {string}',
  (world, port: number, file: string) => {
    const variables = world.playbooks[0]?.variables as Record<string, unknown>;
    expect(variables['chat_origin_port']).toBe(port);
    expect(variables['chat_origin_token_file']).toBe(
      file.replace('~', homedir())
    );
  }
);

Then('the checks hold back no deployment', (world) => {
  expect(world.checks.some(deploymentBlocking)).toBe(false);
});

Then("the fleet's services are accepted", (world) => {
  expect(parseDefinition(world.definition!).services.chat).toEqual(
    world.definition!.services.chat!
  );
});

Then("the fleet's services are refused at {string}", (world, path: string) => {
  expect(() => parseDefinition(world.definition!)).toThrow(path);
});

interface ChatService {
  image: string;
  command?: string[];
  environment?: Record<string, string>;
  ports?: unknown;
}
const source = (file: string): string =>
  readFileSync(resolve(root, 'ansible/chat', file), 'utf8');
const services = (): Record<string, ChatService> =>
  (parse(source('compose.yml')) as { services: Record<string, ChatService> })
    .services;

Then('every service of the chat listens on loopback only', () => {
  const { metrics, chat } = services();
  expect(metrics!.command!.join(' ')).toContain('--address 127.0.0.1:');
  expect(source('chat.env.j2').split('\n')).toContain('HOST=127.0.0.1');
  expect([metrics!.ports, chat!.ports]).toEqual([undefined, undefined]);
});

Then(
  "the chat's metrics tools are started with {string}",
  (_, flag: string) => {
    expect(services()['metrics']!.command).toContain(flag);
  }
);

Then("the chat's metrics tools send no usage statistics", () => {
  expect(services()['metrics']!.environment!['GRAFANA_USAGE_STATS']).toBe(
    'disabled'
  );
});

Then('the images of the chat are pinned by digest', () => {
  for (const { image } of Object.values(services()))
    expect(image).toMatch(/:[^:@]+@sha256:[0-9a-f]{64}$/);
});
