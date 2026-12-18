import { expect } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ubuntu from '../../../ansible/ubuntu/policy.json';
import { fleet } from '../../../src/fleet-config';
import { DEFAULT_GITHUB } from '../../../src/github/policy';
import {
  applyRunner,
  hostRunner,
  listenRunners,
  type PlacementView,
  type RunnerReport,
} from '../../../src/github/runner-scale';
import type { SecretsProvider } from '../../../src/secrets';
import type { Runner } from '../../../src/types';
import { succeeded } from '../../support/commands';
import { github, type GithubWorld } from './world';

const { Given, When, Then } = github;

interface Runners {
  placement: PlacementView;
  report: RunnerReport;
  stdin: string;
  command: string;
  spawned: boolean;
  secretRead: boolean;
}

const runners = new WeakMap<GithubWorld, Runners>();

function state(world: GithubWorld): Runners {
  let found = runners.get(world);
  if (!found) {
    found = {
      placement: { node: null, candidates: [] },
      report: { ok: false },
      stdin: '',
      command: '',
      spawned: false,
      secretRead: false,
    };
    runners.set(world, found);
  }
  return found;
}

async function statePath(world: GithubWorld): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'runners-'));
  world.defer(() => rm(directory, { recursive: true, force: true }));
  return join(directory, 'actions-runners.json');
}

function definition() {
  return {
    ...fleet,
    github: {
      ...DEFAULT_GITHUB,
      runners: {
        organization: 'example-org',
        name: 'homelab',
        labels: ['homelab'],
        group: 'Default',
        min: 0,
        app: { clientId: 'Iv1.example', installationId: 1 },
      },
    },
  };
}

Given('the fleet declares a runner scale set', (world) => {
  state(world);
});

Given(
  'placement chooses {string} with spare slots {int} and {int}',
  (world, worker: string, first: number, second: number) => {
    state(world).placement = {
      node: worker,
      candidates: [{ slots: first }, { slots: second }],
    };
  }
);

Given(
  'placement chooses {string} with spare slots {int}',
  (world, worker: string, slots: number) => {
    state(world).placement = { node: worker, candidates: [{ slots }] };
  }
);

When('the runner host is asked', async (world) => {
  const kept = state(world);
  kept.report = await hostRunner({
    definition: definition(),
    placement: async () => kept.placement,
    statePath: await statePath(world),
  });
});

When(
  'a runner named {string} is started on {string} with jit config {string}',
  async (world, name: string, worker: string, jitconfig: string) => {
    const kept = state(world);
    const run: Runner = async (command, options) => {
      kept.command = command.join(' ');
      kept.stdin = options?.input ?? '';
      return succeeded(
        JSON.stringify({ ok: true, started: [name], stopped: [] })
      );
    };
    kept.report = await applyRunner(
      { worker, name, jitconfig },
      {
        definition: definition(),
        run,
        statePath: await statePath(world),
      }
    );
  }
);

When('the runner listener is planned', async (world) => {
  const kept = state(world);
  const secret = (async () => {
    kept.secretRead = true;
    return 'KEY';
  }) as SecretsProvider;
  kept.report = await listenRunners({
    dryRun: true,
    definition: definition(),
    placement: async () => kept.placement,
    statePath: await statePath(world),
    secret,
    spawn: async () => {
      kept.spawned = true;
      return 0;
    },
  });
});

Then(
  'the runner host is {string} with capacity {int}',
  (world, worker: string, capacity: number) => {
    expect(state(world).report.worker).toBe(worker);
    expect(state(world).report.capacity).toBe(capacity);
  }
);

Then('the next runner name is {string}', (world, name: string) => {
  expect(state(world).report.name).toBe(name);
});

Then("the helper's stdin contains {string}", (world, secret: string) => {
  expect(state(world).stdin).toContain(secret);
  expect(state(world).command).toContain(ubuntu.actionsRunner.helper);
});

Then('the report does not contain {string}', (world, secret: string) => {
  expect(JSON.stringify(state(world).report)).not.toContain(secret);
});

Then(
  'the helper command does not contain {string}',
  (world, secret: string) => {
    expect(state(world).command).not.toContain(secret);
  }
);

Then(
  'the plan names scale set {string} for {string}',
  (world, name: string, organization: string) => {
    expect(state(world).report.scaleSet).toBe(name);
    expect(state(world).report.organization).toBe(organization);
    expect(state(world).report.dryRun).toBe(true);
  }
);

Then('the listener was not started', (world) => {
  expect(state(world).spawned).toBe(false);
});

Then('the App key was not read', (world) => {
  expect(state(world).secretRead).toBe(false);
});
