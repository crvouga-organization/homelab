import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect } from 'bun:test';
import ubuntu from '../../../ansible/ubuntu/policy.json';
import type { Workload } from '../../../bootstrap/worker-workloads';
import { DEFAULT_GITHUB, workerRunners } from '../../../src/github/policy';
import {
  checkWorkerRunners,
  ensureRunners,
  planRunners,
  type RunnerReport,
} from '../../../src/github/runners';
import type { Check, CommandResult, Runner } from '../../../src/types';
import { failed, succeeded } from '../../support/commands';
import { standInSecrets } from '../../support/secrets';
import { github, type GithubWorld } from './world';

const { Given, When, Then } = github;

const UNIT_PATH = resolve(
  import.meta.dir,
  '../../../ansible/ubuntu/homelab-actions-runner@.service'
);

const TEST_APP_KEY = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();

function groupFetch(): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/access_tokens'))
      return Response.json({ token: 'INSTALLTOKEN' });
    if (url.endsWith('/actions/runner-groups'))
      return Response.json({
        runner_groups: [{ id: 7, name: 'homelab', visibility: 'selected' }],
      });
    if (url.includes('/repos/example-org/homelab'))
      return Response.json({ id: 99, full_name: 'example-org/homelab' });
    if (url.includes('/runner-groups/7/repositories'))
      return Response.json({
        repositories: [{ full_name: 'example-org/homelab' }],
      });
    return Response.json({});
  }) as typeof fetch;
}

interface Runners {
  report: RunnerReport;
  workerCheck: Check | null;
  stdin: string;
  command: string;
  secretRead: boolean;
}

const runners = new WeakMap<GithubWorld, Runners>();

function state(world: GithubWorld): Runners {
  let found = runners.get(world);
  if (!found) {
    found = {
      report: { ok: false },
      workerCheck: null,
      stdin: '',
      command: '',
      secretRead: false,
    };
    runners.set(world, found);
  }
  return found;
}

function declareRunners(world: GithubWorld, count: number) {
  world.definition = {
    ...world.definition,
    github: {
      ...DEFAULT_GITHUB,
      runners: {
        organization: 'example-org',
        globalNamespace: 'example',
        name: 'homelab',
        labels: ['homelab'],
        group: 'homelab',
        count,
        workflows: ['example-org/homelab/.github/workflows/runners.yml@refs/heads/main'],
        app: { clientId: 'Iv1.example', installationId: 1 },
      },
    },
  };
}

Given(
  'the fleet declares {int} static runner(s) under {string} named {string}',
  (world, count: number, globalNamespace: string, name: string) => {
    declareRunners(world, count);
    if (globalNamespace !== 'example' || name !== 'homelab')
      throw new Error('this scenario only declares example/homelab');
  }
);

Given(
  'the only workload of {string} is {string}',
  (world, id: string, workload: Workload) => {
    world.definition = {
      ...world.definition,
      workers: world.definition.workers.map((worker) =>
        worker.id === id ? { ...worker, workloads: [workload] } : worker
      ),
    };
  }
);

When('the static runners are planned', (world) => {
  const kept = state(world);
  const secret = standInSecrets(() => {
    kept.secretRead = true;
    return TEST_APP_KEY;
  });
  kept.report = planRunners({
    definition: world.definition,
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
      return TEST_APP_KEY;
    });
    const run: Runner = async (command, options) => {
      const input = options?.input ?? '';
      remember(kept, command, input);
      return helperAnswer(input, false);
    };
    kept.report = await ensureRunners({
      definition: world.definition,
      secret,
      run,
      mint: async () => ({ token }),
      fetch: groupFetch(),
    });
  }
);

When('the static runners are already running', async (world) => {
  const kept = state(world);
  const secret = standInSecrets(() => {
    kept.secretRead = true;
    return TEST_APP_KEY;
  });
  const run: Runner = async (command, options) => {
    const input = options?.input ?? '';
    remember(kept, command, input);
    return helperAnswer(input, true);
  };
  kept.report = await ensureRunners({
    definition: world.definition,
    secret,
    run,
    mint: async () => {
      throw new Error('an already registered runner mints no token');
    },
    fetch: groupFetch(),
  });
});

When(
  'the static runners are ensured with {string} unreachable and registration returns {string}',
  async (world, offlineWorker: string, token: string) => {
    const kept = state(world);
    const secret = standInSecrets(() => {
      kept.secretRead = true;
      return TEST_APP_KEY;
    });
    const run: Runner = async (command, options) => {
      const input = options?.input ?? '';
      remember(kept, command, input);
      if (command.some((arg) => arg.includes(offlineWorker)))
        return failed('ssh: connect timed out');
      return helperAnswer(input, false);
    };
    kept.report = await ensureRunners({
      definition: world.definition,
      secret,
      run,
      mint: async () => ({ token }),
      fetch: groupFetch(),
    });
  }
);

When(
  'the worker runner health check runs with all units active, enabled and restarting in {string}',
  async (world, slice: string) => {
    const kept = state(world);
    const run: Runner = async () =>
      succeeded(
        `UnitFileState=enabled\nActiveState=active\nRestart=always\nSlice=${slice}\n`
      );
    kept.workerCheck = await checkWorkerRunners(
      run,
      world.definition.github?.runners
    );
  }
);

When(
  'the worker runner health check runs with unit {int} active but not enabled',
  async (world, _unit: number) => {
    const kept = state(world);
    const run: Runner = async () =>
      succeeded(
        'UnitFileState=static\nActiveState=active\nRestart=always\nSlice=homelabci.slice\n'
      );
    kept.workerCheck = await checkWorkerRunners(
      run,
      world.definition.github?.runners
    );
  }
);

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

Then('no runner is assigned to {string}', (world, worker: string) => {
  const { report } = state(world);
  expect(report.ok).toBe(true);
  expect(report.runners?.map((item) => item.worker)).not.toContain(worker);
});

Then('the runner helper was not called', (world) => {
  expect(state(world).command).toBe('');
});

When('the runner health check runs on {string}', async (world, id: string) => {
  state(world).workerCheck = await checkWorkerRunners(
    world.commands.run,
    workerRunners(world.definition, id)
  );
});

Then('there is no runner health check', (world) => {
  expect(state(world).workerCheck).toBeNull();
});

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

Then('the report records {string} as ensured', (world, worker: string) => {
  expect(
    state(world).report.runners?.some((item) => item.worker === worker)
  ).toBe(true);
});

Then(
  'the report records {string} as failed with {string}',
  (world, worker: string, code: string) => {
    expect(state(world).report.ok).toBe(false);
    expect(state(world).report.failed).toContainEqual({ worker, code });
  }
);

Then('the worker runner health check passes', (world) => {
  expect(state(world).workerCheck?.id).toBe('github:runners');
  expect(state(world).workerCheck?.status).toBe('pass');
});

Then(
  'the worker runner health check fails with {string}',
  (world, code: string) => {
    expect(state(world).workerCheck?.id).toBe('github:runners');
    expect(state(world).workerCheck?.status).toBe('fail');
    expect(state(world).workerCheck?.summary).toContain(code);
  }
);

Then('the shared CI slice declares {string}', (_world, line: string) => {
  const slice = readFileSync(
    resolve(import.meta.dir, '../../../ansible/ubuntu/homelabci.slice'),
    'utf8'
  );
  expect(slice.split('\n')).toContain(line);
});

Then('the runner systemd unit declares {string}', (_world, line: string) => {
  const unit = readFileSync(UNIT_PATH, 'utf8');
  expect(unit).toContain(line);
});
