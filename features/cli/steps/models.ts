import { expect } from 'bun:test';
import { Command } from 'commander';
import { registerModels, type ModelsServices } from '../../../src/cli/models';
import type { CommandOutcome } from '../../../src/cli/contracts';
import { fleet } from '../../../src/fleet-config';
import { Commands, failed, succeeded } from '../../support/commands';
import { declareFleet } from '../../support/fleet';
import type { DataTable } from '../../support/gherkin';
import { cli, part, type CliWorld } from './world';

/** `models`, against origins that answer from the scenario. */
const { Given, Then } = cli;

const origins = part(() => ({
  commands: new Commands(),
  asked: [] as { worker: string; request: unknown }[],
}));

const placement = {
  backend: 'cpu',
  reserveMiB: 512,
  budgetMiB: 4096,
  models: [],
};

const answer = (worker: string, rows: Record<string, string>[]): string =>
  JSON.stringify({
    ok: true,
    node: worker,
    budgetMiB: 4096,
    availableMiB: 9000,
    devices: [],
    models: rows.map((row) => ({
      model: row['model'],
      declared: row['declared'] === 'yes',
      state: 'serve',
      device: 'cpu',
      context: 4096,
      slots: 1,
      memoryMiB: 2048,
      idleSeconds: 60,
      cached: row['cached'] === 'yes',
      loaded: row['loaded'] === 'yes',
      active: Number(row['active']),
      failed: false,
      bytes: 1000,
      downloadedBytes: Number(row['downloaded']) * 10,
      tokensPerSecond: 0,
    })),
  });

Given(
  /^these (private )?inference workers of a fleet, seen from "([^"]+)":$/,
  (world, own: string | undefined, local: string, table: DataTable) => {
    const rows = table.hashes();
    const workers = [...new Set(rows.map((row) => row['worker']!))];
    declareFleet(world, (declared) => {
      (declared['services'] as Record<string, unknown>)['inference'] = {
        gateway: own ? 'private' : 'cloudflare-worker',
        catalog: {},
        nodes: Object.fromEntries(workers.map((id) => [id, placement])),
      };
    });
    const { commands, asked } = origins(world);
    for (const worker of workers)
      commands.answer(
        (argv) =>
          argv[0] === (worker === local ? '/bin/sh' : 'ssh') &&
          (worker === local || argv.includes(worker)),
        (_argv, options) => {
          asked.push({ worker, request: JSON.parse(options!.input!) });
          return succeeded(
            answer(
              worker,
              rows.filter((row) => row['worker'] === worker)
            )
          );
        }
      );
    world.standIn = (args) =>
      run(args, { run: commands.run, definition: fleet, local });
  }
);

async function run(
  args: string[],
  services: ModelsServices
): Promise<CommandOutcome> {
  let outcome: CommandOutcome | undefined;
  const program = new Command().exitOverride();
  registerModels(
    program,
    (result) => (outcome = result),
    () => services
  );
  await program.parseAsync(args, { from: 'user' });
  return outcome!;
}

const over = (worker: string) => (argv: string[]) =>
  argv[0] === 'ssh' && argv.includes(worker);

Given('{string} cannot be reached', (world, worker: string) => {
  origins(world).commands.answer(
    over(worker),
    failed('ssh: connect to host: No route to host')
  );
});

Given(
  '{string} runs a release without runtime control',
  (world, worker: string) => {
    origins(world).commands.answer(
      over(worker),
      failed("python3: can't open file 'control.py': [Errno 2] No such file")
    );
  }
);

Given(
  '{string} refuses a change with {string}',
  (world, worker: string, code: string) => {
    origins(world).commands.answer(
      over(worker),
      succeeded(JSON.stringify({ ok: false, code }))
    );
  }
);

Then(
  'only {string} was asked, for:',
  (world: CliWorld, worker: string, request: string) => {
    expect(origins(world).asked).toEqual([
      { worker, request: JSON.parse(request) },
    ]);
  }
);

Then('no worker was asked', (world) => {
  expect(origins(world).commands.calls).toEqual([]);
});
