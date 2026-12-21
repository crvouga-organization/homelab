import { expect } from 'bun:test';
import { driveHealthCheck } from '../../../src/drive-health';
import type { MachineClass } from '../../../src/machine/machine-class';
import { workerPerformanceCheck } from '../../../src/worker-performance';
import { machines } from './world';

const { When, Then } = machines;

When('the performance of the worker is checked', async (world) => {
  world.checks = [await workerPerformanceCheck(world.commands.run, 'physical')];
});

When('the performance of a container worker is checked', async (world) => {
  world.checks = [
    await workerPerformanceCheck(world.commands.run, 'unsupported'),
  ];
});

When('the drives of a {word} worker are checked', async (world, machine) => {
  world.checks = [
    await driveHealthCheck(world.commands.run, machine as MachineClass),
  ];
});

Then('the check is not applicable', (world) => {
  expect(world.check.status).toBe('not-applicable');
});
