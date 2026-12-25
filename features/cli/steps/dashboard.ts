import { declareFleet, workersOf } from '../../support/fleet';
import { expect } from 'bun:test';
import { succeeded } from '../../support/commands';
import type { DataTable } from '../../support/gherkin';
import { machine } from './machine';
import { cli, outcome } from './world';

const { Given, Then } = cli;

Given(
  'the monitoring probe of {string} reports:',
  (world, id: string, output: string) => {
    machine(world).commands.answer(
      (command) =>
        command.includes(id) && command.at(-1) === 'sh -s -- dashboard',
      succeeded(output)
    );
  }
);

Given(
  'the watchdog of {string} reports these decisions:',
  (world, id: string, table: DataTable) => {
    const now = Math.floor(Date.now() / 1000);
    const lines = table.hashes().map((row) =>
      JSON.stringify({
        t: now - Number(row['seconds ago']),
        event: row['event'],
        cause: row['cause'],
        ok: row['ok'] ? JSON.parse(row['ok']) : undefined,
        snapshot: row['snapshot'],
      })
    );
    machine(world).commands.answer(
      (command) =>
        command.includes(id) &&
        (command.at(-1)?.includes('t3-watchdog.ndjson') ?? false),
      succeeded(lines.join('\n'))
    );
  }
);

Then('the HTML dashboard shows:', (world, table: DataTable) => {
  const html = outcome(world).text!;
  expect(html).toStartWith('<!doctype html>');
  const rows = [
    ...html.matchAll(
      /<tr><th scope="row">([^<]*)<\/th>((?:<td>[^<]*<\/td>)+)<\/tr>/g
    ),
  ].map(([, id, cells]) => [
    id,
    ...[...cells!.matchAll(/<td>([^<]*)<\/td>/g)].map(([, value]) => value),
  ]);
  expect(rows).toEqual(table.rows());
});

Then('the dashboard did not contact {string}', (world, id: string) => {
  expect(
    machine(world).commands.ran((command) => command.includes(id))
  ).toEqual([]);
});

Given(
  'inference is configured on these machines:',
  (world, table: DataTable) => {
    declareFleet(world, (fleet) => {
      const nodes = Object.fromEntries(
        table.hashes().map(({ id, model, backend = 'cpu' }) => [
          id,
          {
            backend,
            reserveMiB: 0,
            budgetMiB: 4096,
            models: [
              {
                model,
                device: backend === 'cuda' ? 'CUDA0' : 'cpu',
                slots: 2,
                context: 4096,
                threads: 4,
                memoryMiB: 2048,
                tools: false,
                state: 'serve',
                idleSeconds: 120,
              },
            ],
          },
        ])
      );
      const catalog = Object.fromEntries(
        table.hashes().map(({ model, backend }) => [
          model,
          backend === 'cuda'
            ? {
                huggingface: {
                  repo: 'example/tiny',
                  revision: 'a'.repeat(40),
                  quantization: 'FP8',
                  weightsBytes: 4096,
                },
              }
            : {
                url: `https://huggingface.co/example/tiny/resolve/${'a'.repeat(40)}/quant/tiny.gguf`,
                sha256: 'b'.repeat(64),
                bytes: 4096,
              },
        ])
      );
      for (const { id, hourlyRate, currency, note } of table.hashes()) {
        if (!hourlyRate) continue;
        const worker = workersOf(fleet).find((row) => row['id'] === id)!;
        worker['billing'] = {
          hourlyRate: Number(hourlyRate),
          currency: currency || undefined,
          note: note || undefined,
        };
      }
      Object.assign(fleet['services'] as object, {
        inference: { nodes, catalog },
      });
    });
  }
);

Given(
  'the gateway snapshot from {int} seconds ago reads:',
  (world, age: number, contents: string) => {
    machine(world).inferenceSnapshot = contents.replaceAll(
      '$TIME',
      String(Date.now() / 1000 - age)
    );
  }
);

Then('the HTML dashboard includes:', (world, table: DataTable) => {
  for (const [fragment] of table.raw())
    expect(outcome(world).text).toContain(fragment!);
});

Then('the dashboard did not read gateway metrics', (world) => {
  expect(machine(world).inferenceReads).toBe(0);
});

Given(
  'a Cloudflare worker pool requesting one automatic replica of {string} at {int} USD per hour',
  (world, model: string, hourlyRate: number) => {
    declareFleet(world, (fleet) => {
      const workers = workersOf(fleet);
      for (const worker of workers)
        worker['billing'] = { hourlyRate, currency: 'USD' };
      Object.assign(fleet['services'] as object, {
        inference: {
          gateway: 'cloudflare-worker',
          nodes: Object.fromEntries(
            workers.map((w) => [
              w['id'],
              { backend: 'cuda', reserveMiB: 512, budgetMiB: 4096, models: [] },
            ])
          ),
          catalog: {
            [model]: {
              huggingface: {
                repo: 'example/model',
                revision: 'a'.repeat(40),
                quantization: 'FP8',
                weightsBytes: 4096,
              },
            },
          },
          placements: [
            {
              model,
              backend: 'cuda',
              engine: 'vllm',
              replicas: 1,
              slots: 2,
              tools: true,
              context: 4096,
              threads: 4,
              memoryMiB: 2048,
              idleSeconds: 120,
            },
          ],
        },
      });
    });
  }
);

Given(
  'the origin on {string} reports these measurements:',
  (world, id: string, contents: string) => {
    machine(world).commands.answer(
      (command) =>
        command.includes(id) && command.at(-1) === '/usr/bin/python3 -I -',
      () => {
        const sampledAt = Math.floor(Date.now() / 1000);
        return succeeded(
          JSON.stringify({
            sampledAt,
            capabilities: {
              architecture: 'x86_64',
              cores: 8,
              ramMiB: 8192,
              accelerators: [],
              runtimes: ['vllm'],
            },
            availability: {
              availableMiB: 4096,
              load1: 1,
              freeDiskMiB: 4096,
              devices: [],
              inference: JSON.parse(
                contents.replaceAll('$TIME', String(sampledAt))
              ),
            },
          })
        );
      }
    );
  }
);

Given(
  'one worker permits only inference and the other is draining',
  (world) => {
    declareFleet(world, (fleet) => {
      const [first, second] = workersOf(fleet);
      first!['workloads'] = ['inference'];
      second!['draining'] = true;
    });
  }
);
