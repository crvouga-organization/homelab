import { expect } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  baselineServicesActive,
  ubuntuBaseline,
} from '../../../src/platform/ubuntu-baseline';
import { DEFAULT_FEATURES } from '../../../src/worker-features';
import { failed, succeeded } from '../../support/commands';
import { machines, temporary } from './world';

const { Given, When, Then } = machines;
Given('a fresh Ubuntu baseline fixture', async (world) => {
  world.directory = await temporary(world, 'ubuntu-baseline-');
  world.playbook = join(world.directory, 'baseline.yml');
  await writeFile(world.playbook, '- hosts: localhost\n');
});
When('the Ubuntu baseline is applied', async (world) => {
  const result = await ubuntuBaseline(
    world.run,
    world.playbook,
    { cwd: world.directory, input: '{}' },
    {
      name: 'ubuntu-baseline',
      sources: [world.playbook],
      directory: join(world.directory, 'receipts'),
      scratch: join(world.directory, 'scratch'),
      force: true,
      verify: async () => true,
    }
  );
  world.checks = result.checks;
});
Then(
  'the baseline command has a deadline of {int} milliseconds',
  (world, budget: number) => {
    expect(world.commands.calls).toHaveLength(1);
    expect(world.commands.calls[0]!.options?.timeoutMs).toBe(budget);
  }
);
Then('the baseline report contains no {string}', (world, text: string) => {
  expect(JSON.stringify(world.checks)).not.toContain(text);
});

Given(
  'a worker with containers, a UPS and development, whose services all run',
  (world) => {
    world.commands.answer('docker image inspect', succeeded());
    // It has no actions runner.
    world.commands.answer('test -x', failed());
    // As systemctl does it: yes when one of those it is asked about is active.
    world.commands.answer('is-active', (command) =>
      command
        .filter((word) => /\.(?:service|timer)$/.test(word))
        .some((unit) => !world.stopped.has(unit))
        ? succeeded()
        : failed()
    );
  }
);
Given('the service {string} stopped', (world, unit: string) => {
  world.stopped.add(unit);
});
Given(
  /^the worker has no (containers|UPS|development)$/,
  (world, part: string) => {
    world.lacks.add(part);
  }
);
When('the worker looks whether its baseline still holds', async (world) => {
  world.holds = await baselineServicesActive(world.run, {
    features: {
      ...DEFAULT_FEATURES,
      containers: !world.lacks.has('containers'),
    },
    runners: false,
    development: !world.lacks.has('development'),
    ups: !world.lacks.has('UPS'),
  });
});
Then(/^it does( not)?$/, (world, not?: string) => {
  expect(world.holds).toBe(!not);
});
