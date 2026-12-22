import { expect } from 'bun:test';
import { utimesSync } from 'node:fs';
import { join } from 'node:path';
import { publishedCheck } from '../../src/cli/fleet-sync-remote';
import type { DataTable } from '../support/gherkin';
import {
  pullStore,
  readCurrentPointer,
  readDeploymentManifest,
} from '../../src/pull/store';
import {
  bundleObjectKey,
  CURRENT_DEPLOYMENT_OBJECT,
  parseDeploymentManifest,
  sha256Hex,
  type WorkerDeploymentManifest,
} from '../../src/pull/types';
import { publishHelper, pullSteps, type PullWorld } from './steps';
import { fakeS3, type FakeS3 } from './support/s3';

const { Given, When, Then } = pullSteps;

const DAY_MS = 24 * 60 * 60 * 1000;
const services = new WeakMap<PullWorld, FakeS3>();
/** `a` is the commit of forty a's. */
const commit = (letter: string): string => letter.repeat(40);

/** Makes an object of the bucket look as old as a scenario says. */
function age(world: PullWorld, key: string, days: number): void {
  const at = new Date(Date.now() - days * DAY_MS);
  const service = services.get(world);
  if (service) service.objects.get(`/fleet/homelab/${key}`)!.modifiedAt = at;
  else utimesSync(join(world.bucketDir!, key), at, at);
}

Given(
  'the bucket is on an S3 service that lists {int} objects at a time',
  (world, pageSize: number) => {
    const service = fakeS3(pageSize);
    world.defer(service.stop);
    services.set(world, service);
    world.store = pullStore({
      kind: 's3',
      bucket: 'fleet',
      prefix: 'homelab',
      endpoint: service.origin,
      region: 'auto',
      accessKeyId: 'AKIDEXAMPLE',
      secretAccessKey: 'example',
    })!;
  }
);

Given(
  'these deployments were published, one after the other:',
  async (world, table: DataTable) => {
    for (const row of table.hashes()) {
      await publishHelper(world, commit(row['revision']!), {
        config: row['config']!,
      });
      const { id, bundleKey } = world.published!.manifest;
      const days = Number(row['days ago']);
      age(world, `deployments/${id}.json`, days);
      age(world, bundleKey, days);
    }
  }
);

Given(
  'a bundle of the revision {string} that no manifest names, uploaded {float} days ago',
  async (world, letter: string, days: number) => {
    const key = bundleObjectKey(commit(letter));
    // The bytes a publication of the revision would upload.
    await world
      .ensureBucket()
      .writeText(key, `# v2 git bundle\n${commit(letter)}\n`);
    age(world, key, days);
  }
);

Given('the bucket refuses to list its objects', (world) => {
  world.store = {
    ...world.ensureBucket(),
    list: () => Promise.reject(new Error('AccessDenied')),
  };
});

Given(
  'the pointer goes back to the deployment of {string} while the bucket is listed',
  async (world, letter: string) => {
    const store = world.ensureBucket();
    const manifest = (await manifests(world)).find(
      ({ revision }) => revision === commit(letter)
    )!;
    world.store = {
      ...store,
      list: async (prefix) => {
        const pointer = await readCurrentPointer(store);
        await store.writeText(
          CURRENT_DEPLOYMENT_OBJECT,
          JSON.stringify({
            ...pointer,
            deploymentId: manifest.id,
            revision: manifest.revision,
          })
        );
        return store.list(prefix);
      },
    };
  }
);

When(
  'the revision {string} is published with the config {string}',
  (world, letter: string, config: string) =>
    publishHelper(world, commit(letter), { config })
);

async function manifests(
  world: PullWorld
): Promise<WorkerDeploymentManifest[]> {
  const store = world.ensureBucket();
  const objects = await store.list('deployments/');
  const read = await Promise.all(
    objects
      .filter(({ key }) => /^deployments\/[a-f0-9]{64}\.json$/.test(key))
      .map(async ({ key }) =>
        parseDeploymentManifest(await store.readText(key))
      )
  );
  return read.map((manifest) => manifest!);
}

Then(
  'the bucket holds the bundles of the revisions {string}',
  async (world, letters: string) => {
    const objects = await world.ensureBucket().list('deployments/bundles/');
    expect(objects.map(({ key }) => key).sort()).toEqual(
      letters.split(', ').map((letter) => bundleObjectKey(commit(letter)))
    );
  }
);
Then(
  'the bucket holds {int} deployment manifests',
  async (world, count: number) => {
    expect(await manifests(world)).toHaveLength(count);
  }
);
Then(
  /^the bucket holds a deployment of "([^"]+)"(?: with the config "([^"]+)")?$/,
  async (world, letter: string, config?: string | null) => {
    const found = (await manifests(world)).filter(
      (manifest) =>
        manifest.revision === commit(letter) &&
        (!config || manifest.config === config)
    );
    expect(found).toHaveLength(1);
  }
);
Then(
  'the pointer names a deployment of {string} that is whole',
  async (world, letter: string) => {
    const store = world.ensureBucket();
    const pointer = await readCurrentPointer(store);
    expect(pointer?.revision).toBe(commit(letter));
    const manifest = await readDeploymentManifest(store, pointer!.deploymentId);
    const bundle = await store.readBytes(manifest!.bundleKey);
    expect(sha256Hex(bundle!)).toBe(manifest!.bundleSha256);
  }
);
Then('converge warns with {string}', (world, code: string) => {
  expect(publishedCheck(world.published!)).toMatchObject({
    id: 'deployment:publish',
    status: 'warn',
    summary: code,
  });
});
Then(
  'the bundle of the revision {string} was uploaded within the last day',
  async (world, letter: string) => {
    const key = bundleObjectKey(commit(letter));
    const objects = await world.ensureBucket().list('deployments/bundles/');
    const object = objects.find((entry) => entry.key === key)!;
    expect(Date.now() - object.modifiedAt.getTime()).toBeLessThan(DAY_MS);
  }
);
