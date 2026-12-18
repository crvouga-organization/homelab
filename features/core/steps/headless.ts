import { expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DataTable } from '../../support/gherkin';
import { headlessCheck } from '../../../src/platform/headless';
import { core, need, root, type CoreWorld } from './world';

/** The headless worker: what ansible/ubuntu/tasks/headless.yml may remove,
 * and what worker:headless measures.
 */
const { When, Then } = core;

interface Policy {
  packages: Record<string, string>;
  browser: { packages: Record<string, string> };
  features: Record<string, { packages?: string[] }>;
  releases: {
    packages?: Record<string, string>;
    browserPackages?: Record<string, string>;
  }[];
  headless: {
    removePackages: string[];
    keepPackages: string[];
    protectedPackages: string;
  };
}

const policies = new WeakMap<CoreWorld, Policy>();
const policy = (world: CoreWorld): Policy =>
  need(world, policies.get(world), 'the headless policy');
const isProtected = (world: CoreWorld, name: string): boolean =>
  new RegExp(policy(world).headless.protectedPackages).test(name);

When('the headless policy of the workers is read', (world) => {
  policies.set(
    world,
    JSON.parse(
      readFileSync(resolve(root, 'ansible/ubuntu/policy.json'), 'utf8')
    ) as Policy
  );
});

Then(
  'no package the headless policy removes is one homelab pins',
  (world) => {
    const read = policy(world);
    const pinned = new Set([
      ...Object.keys(read.packages),
      ...Object.keys(read.browser.packages),
      ...read.releases.flatMap((release) => [
        ...Object.keys(release.packages ?? {}),
        ...Object.keys(release.browserPackages ?? {}),
      ]),
      ...Object.values(read.features).flatMap((part) => part.packages ?? []),
    ]);
    expect(
      read.headless.removePackages.filter((name) => pinned.has(name))
    ).toEqual([]);
  }
);

Then('no package the headless policy removes is protected', (world) => {
  expect(
    policy(world).headless.removePackages.filter((name) =>
      isProtected(world, name)
    )
  ).toEqual([]);
});

Then('no package the headless policy keeps is one it removes', (world) => {
  const { removePackages, keepPackages } = policy(world).headless;
  expect(keepPackages.filter((name) => removePackages.includes(name))).toEqual(
    []
  );
});

Then(
  'these packages are protected from the removal:',
  (world, table: DataTable) => {
    expect(
      table.list().filter((name) => !isProtected(world, name))
    ).toEqual([]);
  }
);

When('the headless state of the worker is measured', async (world) => {
  const check = await headlessCheck(world.commands.run);
  world.checks = [check];
  world.outcome = [check];
});
