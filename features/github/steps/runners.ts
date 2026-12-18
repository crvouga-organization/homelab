import { expect } from 'bun:test';
import ubuntu from '../../../ansible/ubuntu/policy.json';
import { fleet } from '../../../src/fleet-config';
import { DEFAULT_GITHUB } from '../../../src/github/policy';
import {
  ensureRunners,
  planRunners,
  type RunnerReport,
} from '../../../src/github/runners';
import type { CommandResult, Runner } from '../../../src/types';
import { succeeded } from '../../support/commands';
import { standInSecrets } from '../../support/secrets';
import { github, type GithubWorld } from './world';

const { Given, When, Then } = github;

interface Runners {
  count: number;
  report: RunnerReport;
  stdin: string;
  command: string;
  secretRead: boolean;
}

const runners = new WeakMap<GithubWorld, Runners>();

function state(world: GithubWorld): Runners {
  let found = runners.get(world);
  if (!found) {
    found = {
      count: 1,
      report: { ok: false },
      stdin: '',
      command: '',
      secretRead: false,
    };
    runners.set(world, found);
  }
  return found;
}

function definition(count: number) {
  return {
    ...fleet,
    github: {
      ...DEFAULT_GITHUB,
      runners: {
        organization: 'example-org',
        globalNamespace: 'example',
        name: 'homelab',
        labels: ['homelab'],
        group: 'Default',
        count,
        app: { clientId: 'Iv1.example', installationId: 1 },
      },
    },
  };
}

Given(
  'the fleet declares {int} static runner(s) under {string} named {string}',
  (world, count: number, globalNamespace: string, name: string) => {
    const kept = state(world);
    kept.count = count;
    if (globalNamespace !== 'example' || name !== 'homelab')
      throw new Error('this scenario only declares example/homelab');
  }
);

When('the static runners are planned', (world) => {
  const kept = state(world);
  const secret = standInSecrets(() => {
    kept.secretRead = true;
    return 'APPKEYVALUE';
  });
  kept.report = planRunners({
    definition: definition(kept.count),
    secret,
  });
});

function remember(kept: Runners, command: string[], input: string): void {
  kept.command += command.join(' ');
  kept.stdin += input;
}

/** A worker with no token says it still needs configuring. One that is
 * already running, or that receives the registration token, is up.
 */
function helperAnswer(input: string, already: boolean): CommandResult {
  const body = JSON.parse(input) as { token?: string };
  const ready = already || Boolean(body.token);
  return succeeded(
    JSON.stringify(
      ready
        ? { ok: true, started: [], stopped: [] }
        : { ok: false, configure: true, started: [], stopped: [] }
    )
  );
}

When(
  'the static runners are ensured and registration returns {string}',
  async (world, token: string) => {
    const kept = state(world);
    const secret = standInSecrets(() => {
      kept.secretRead = true;
      return 'APPKEYVALUE';
    });
    const run: Runner = async (command, options) => {
      const input = options?.input ?? '';
      remember(kept, command, input);
      return helperAnswer(input, false);
    };
    kept.report = await ensureRunners({
      definition: definition(kept.count),
      secret,
      run,
      mint: async () => ({ token }),
    });
  }
);

When('the static runners are already running', async (world) => {
  const kept = state(world);
  const secret = standInSecrets(() => {
    kept.secretRead = true;
    return 'APPKEYVALUE';
  });
  const run: Runner = async (command, options) => {
    const input = options?.input ?? '';
    remember(kept, command, input);
    return helperAnswer(input, true);
  };
  kept.report = await ensureRunners({
    definition: definition(kept.count),
    secret,
    run,
    mint: async () => {
      throw new Error('an already registered runner mints no token');
    },
  });
});

Then(
  'the plan names {string} on {string}',
  (world, name: string, worker: string) => {
    const names = state(world).report.runners?.find(
      (item) => item.worker === worker
    )?.names;
    expect(names).toContain(name);
    expect(state(world).report.dryRun).toBe(true);
    expect(state(world).report.ok).toBe(true);
  }
);

Then("the helper's stdin contains {string}", (world, secret: string) => {
  expect(state(world).stdin).toContain(secret);
  expect(state(world).command).toContain(ubuntu.actionsRunner.helper);
});

Then(
  "the helper's stdin does not contain {string}",
  (world, secret: string) => {
    expect(state(world).stdin).not.toContain(secret);
  }
);

Then('the report does not contain {string}', (world, secret: string) => {
  expect(JSON.stringify(state(world).report)).not.toContain(secret);
});

Then(
  'the helper command does not contain {string}',
  (world, secret: string) => {
    expect(state(world).command).not.toContain(secret);
  }
);

Then('the App key was not read', (world) => {
  expect(state(world).secretRead).toBe(false);
});

Then('the App key was read', (world) => {
  expect(state(world).secretRead).toBe(true);
});

Then('the helper ran', (world) => {
  expect(state(world).command).toContain(ubuntu.actionsRunner.helper);
  expect(state(world).report.ok).toBe(true);
});
