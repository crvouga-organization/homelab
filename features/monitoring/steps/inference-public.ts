import { expect } from 'bun:test';
import {
  appendInferencePublic,
  inferencePublicCheck,
} from '../../../src/inference-public';
import { blocking } from '../../../src/types';
import type { NodeReport } from '../../../src/types';
import { monitoring, type MonitoringWorld } from './world';

const { Given, When, Then } = monitoring;

interface PublicWorld extends MonitoringWorld {
  publicBody?: string;
  publicDown?: boolean;
  reports?: NodeReport[];
}

const fetchPublic = (world: PublicWorld): typeof fetch =>
  (async () => {
    if (world.publicDown) throw new TypeError('fetch failed');
    return new Response(world.publicBody ?? '', {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;

Given(
  'the public inference API answers model discovery with:',
  (world: PublicWorld, body: string) => {
    world.publicBody = body;
    world.publicDown = false;
  }
);

Given('the public inference API does not answer', (world: PublicWorld) => {
  world.publicDown = true;
});

Given(
  'the fleet names the public inference hostname {string}',
  (world: PublicWorld, hostname: string) => {
    const inference = world.definition!.services.inference!;
    world.definition = {
      ...world.definition!,
      services: {
        ...world.definition!.services,
        inference: { ...inference, hostname },
      },
    };
  }
);

When(
  'the public inference API of {string} is checked',
  async (world: PublicWorld, hostname: string) => {
    world.checks = [await inferencePublicCheck(hostname, fetchPublic(world))];
  }
);

When(
  'the manager adds the public inference check to the report of {string}',
  async (world: PublicWorld, node: string) => {
    world.reports = [{ node, checks: [] }];
    await appendInferencePublic(
      world.reports,
      world.definition?.services.inference,
      fetchPublic(world)
    );
    world.checks = world.reports[0]!.checks;
  }
);

Then(
  'the report of {string} holds {string} as {string}',
  (world: PublicWorld, node: string, id: string, status: string) => {
    const report = world.reports!.find((entry) => entry.node === node)!;
    expect(
      report.checks
        .filter((check) => check.id === id)
        .map((check): string => check.status)
    ).toEqual([status]);
  }
);

Then('the check does not block readiness', (world: PublicWorld) => {
  expect(blocking(world.check)).toBe(false);
});
