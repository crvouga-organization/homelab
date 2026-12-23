import { expect } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadAssumptions } from '../../../src/workload/assumptions';
import { fit } from '../../../src/workload/capacity';
import type { DataTable } from '../../support/gherkin';
import { assumptionsOf } from './facts';
import { workload } from './world';

const { Given, When, Then } = workload;
const GIB = 2 ** 30;

Then('one GPU holds:', (world, expected: DataTable) => {
  const assumptions = assumptionsOf(world);
  for (const row of expected.hashes()) {
    const hardware = assumptions.hardware.find(
      ({ name }) => name === row['hardware']
    )!;
    const model = assumptions.models.find(({ name }) => name === row['model'])!;
    const found = fit(hardware, model, model.variants[0]!, assumptions);
    expect([
      row['hardware'],
      row['model'],
      Number((found.budget / GIB).toFixed(2)),
      found.longest,
    ]).toEqual([
      row['hardware'],
      row['model'],
      Number(row['cache (GiB)']),
      Number(row['longest context']),
    ]);
  }
});

Given('an assumptions file with:', (world, text: string) => {
  writeFileSync(join(world.root, 'assumptions.json'), text);
});
When('the assumptions are read', (world) => {
  try {
    world.assumptions = loadAssumptions(join(world.root, 'assumptions.json'));
  } catch (error) {
    world.failure = (error as Error).message;
  }
});
Then('they are refused with {string}', (world, code: string) => {
  expect(world.failure).toBe(code);
});
Then(
  'the hardware {string} costs {int} and has {float} GiB',
  (world, name: string, price: number, memory: number) => {
    expect(
      world.assumptions!.hardware!.find((entry) => entry.name === name)
    ).toMatchObject({ priceUsd: price, memoryGiB: memory });
  }
);
Then('no price is assumed for any hardware', () => {
  const { hardware, monthlySubscriptionUsd, benchmarks } = loadAssumptions();
  expect(hardware.map(({ priceUsd }) => priceUsd)).toEqual(
    hardware.map(() => null)
  );
  expect(monthlySubscriptionUsd).toBeNull();
  expect(benchmarks).toEqual([]);
});
