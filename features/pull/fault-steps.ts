import { expect } from 'bun:test';
import { rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import policy from '../../ansible/ubuntu/policy.json';
import { bundleObjectKey } from '../../src/pull/types';
import { reconcileWorker } from '../../src/pull/reconcile';
import type { Check } from '../../src/types';
import { FLEET, pullSteps, type PullWorld } from './steps';

const { Given, When, Then } = pullSteps;

const reader = resolve(
  import.meta.dir,
  '../../ansible/ubuntu/fault-verdict.py'
);
/** One service each, as `ansible/ubuntu/tasks/pull-agent.yml` enables them. */
const KINDS = [...Object.keys(policy.faultUnits.codes), 'converge'];

const recordOf = (world: PullWorld, id: string): string =>
  join(world.ensureWorker(id), FLEET, 'faults.json');

const services = new WeakMap<PullWorld, Promise<Record<string, string[]>>>();

/** What the service of each kind says when it fails, as its unit runs it: once
 * for a scenario, after its last pull. */
function failedServices(world: PullWorld): Promise<Record<string, string[]>> {
  const known = services.get(world) ?? runServices(world);
  services.set(world, known);
  return known;
}

async function runServices(
  world: PullWorld
): Promise<Record<string, string[]>> {
  const failed: Record<string, string[]> = {};
  await Promise.all(
    KINDS.map(async (kind) => {
      const service = Bun.spawn(
        [
          'python3',
          '-I',
          '-B',
          reader,
          recordOf(world, world.workerId!),
          String(policy.faultUnits.silentMinutes),
          kind,
        ],
        { stdout: 'pipe', stderr: 'pipe' }
      );
      const [exitCode, said, error] = await Promise.all([
        service.exited,
        new Response(service.stdout).text(),
        new Response(service.stderr).text(),
      ]);
      expect(error).toBe('');
      expect(exitCode).toBe(said ? 1 : 0);
      if (said) failed[kind] = said.trimEnd().split('\n');
    })
  );
  return failed;
}

const attempt = (world: PullWorld, id: string) =>
  reconcileWorker({
    node: id,
    home: world.ensureWorker(id),
    store: world.ensureBucket(),
    run: world.fakeRunner(),
    // Whatever the attempt before it says about waiting.
    force: true,
  });

Given(
  /^the check "([^"]+)" of the worker (warns|fails|passes) with "(.+)"$/,
  (world, id: string, verdict: 'warns' | 'fails' | 'passes', summary) => {
    const status = { warns: 'warn', fails: 'fail', passes: 'pass' } as const;
    const check: Check = { id, status: status[verdict], summary };
    world.found = [...world.found.filter((other) => other.id !== id), check];
  }
);

Given('the worker no longer has the check {string}', (world, id: string) => {
  world.found = world.found.filter((check) => check.id !== id);
});

Given(
  'the bucket lost the bundle of the revision {string}',
  (world, revision: string) => {
    rmSync(join(world.bucketDir!, bundleObjectKey(revision)));
  }
);

Given('worker {string} converged with that', async (world, id: string) => {
  expect(await attempt(world, id)).toMatchObject({
    status: { status: 'converged' },
  });
});

Given(
  'worker {string} failed to converge {int} time(s) in a row',
  async (world, id: string, failures: number) => {
    for (let failure = 0; failure < failures; failure += 1)
      expect(await attempt(world, id)).toMatchObject({
        status: { status: 'failed' },
      });
  }
);

When('worker {string} is forced to reconcile', async (world, id: string) => {
  world.outcome = await attempt(world, id);
});

Then(
  /^the service of a fault in the (\w+) fails with "([^"]+)"$/,
  async (world, kind: string, fault: string) => {
    const failed = await failedServices(world);
    // The unit logs what is a warning and worse.
    expect(failed[kind]).toEqual([`<4>${fault}`]);
    world.faultSeen = kind;
  }
);

Then('no other service of a fault fails', async (world) => {
  expect(Object.keys(await failedServices(world))).toEqual([world.faultSeen!]);
});

Then('no service of a fault fails', async (world) => {
  expect(await failedServices(world)).toEqual({});
});

Then(
  'the last pull of worker {string} is said to have ended at {string}',
  (world, id: string, iso: string) => {
    expect(statSync(recordOf(world, id)).mtime.toISOString()).toBe(iso);
  }
);
