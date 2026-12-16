import { expect } from 'bun:test';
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

Then('the check is not applicable', (world) => {
  expect(world.check.status).toBe('not-applicable');
});
