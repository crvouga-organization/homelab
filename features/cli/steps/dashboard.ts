import { declareFleet } from '../../support/fleet';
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
        table.hashes().map(({ id, model }) => [
          id,
          {
            backend: 'cpu',
            reserveMiB: 0,
            budgetMiB: 4096,
            models: [
              {
                model,
                device: 'cpu',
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
        table.hashes().map(({ model }) => [
          model,
          {
            url: `https://huggingface.co/example/tiny/resolve/${'a'.repeat(40)}/quant/tiny.gguf`,
            sha256: 'b'.repeat(64),
            bytes: 4096,
          },
        ])
      );
      Object.assign(fleet['services'] as object, {
        inference: { nodes, catalog },
      });
    });
  }
);

Given(
  'the gateway snapshot from {int} seconds ago reads:',
  (world, age: number, contents: string) => {
    machine(world).inferenceSnapshot = contents.replace(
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
