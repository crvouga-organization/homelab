import { expect } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { World, steps } from '../support/gherkin';
import { promotion, type Promotion } from '../../src/homelabd/promotion';
import { tick, type TickOutcome } from '../../src/homelabd/tick';
import { reportCanary } from '../../src/homelabd/report';
import {
  pullStore,
  publishDeployment,
  writeWorkerStatus,
  type PublishResult,
  type PullStore,
} from '../../src/pull/store';
import { Commands, succeeded } from '../support/commands';
import { exampleFleet } from '../support/fleet';
import type { WorkerPullStatus } from '../../src/pull/types';
import type { CommandResult } from '../../src/types';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

export class HomelabdWorld extends World {
  commit = '';
  soakMs = 0;
  clock = new Date(0);
  canaries: string[] = [];
  reports = new Map<string, WorkerPullStatus | null>();
  decision?: Promotion;
  // The release fetch.
  repository = '';
  node = '';
  newest: { version: string; commit: string } | null = null;
  attestationFails = false;
  installed = new Map<string, string>();
  root = '';
  outcome?: TickOutcome;
  store?: PullStore;
  deployment?: PublishResult;
  trial?: Awaited<ReturnType<typeof reportCanary>>;
  trialCommands = new Commands();
  trialDirectory?: string;
  replacement?: string;
  verifyDuringLookup = false;
  excluded?: 'parked' | 'non-target';
  before?: Record<string, string>;

  ensureRoot(): string {
    if (!this.root) {
      this.root = mkdtempSync(join(tmpdir(), 'homelabd-'));
      this.defer(() => rmSync(this.root, { recursive: true, force: true }));
    }
    return this.root;
  }
}

export const homelabd = steps<HomelabdWorld>();
const { Given, When, Then } = homelabd;

const report = (
  world: HomelabdWorld,
  status: WorkerPullStatus['status'],
  verifiedAt: string,
  extra: Partial<WorkerPullStatus> = {}
): WorkerPullStatus => ({
  version: 1,
  node: 'worker-a',
  deploymentId: sha('deployment'),
  revision: world.commit,
  configSha256: sha('config'),
  status,
  ok: status !== 'failed',
  verifiedAt,
  durationMs: 1,
  checks: [],
  ...extra,
});

// ── Promotion ────────────────────────────────────────────────────────────

Given('the newest release was built from the commit {string}', (world, c) => {
  world.commit = c;
});
Given('the soak period is {int} minutes', (world, minutes: number) => {
  world.soakMs = minutes * 60_000;
});
Given('the time is {string}', (world, time: string) => {
  world.clock = new Date(time);
});
Given('no worker is a canary', (world) => {
  world.canaries = [];
});
Given('{string} is a canary', (world, node: string) => {
  world.canaries.push(node);
});
Given(
  '{string} last reported the commit {string} converged at {string}',
  (world, node: string, commit: string, at: string) => {
    world.reports.set(
      node,
      report(world, 'converged', at, { node, revision: commit })
    );
  }
);
Given(
  '{string} reported the release converged at {string}, verified at {string}',
  (world, node: string, since: string, verified: string) => {
    world.reports.set(
      node,
      report(world, 'converged', verified, { node, convergedAt: since })
    );
  }
);
Given(
  '{string} reported the release failed at {string}',
  (world, node: string, at: string) => {
    world.reports.set(node, report(world, 'failed', at, { node }));
  }
);
Given(
  '{string} reported the release parked at {string}',
  (world, node: string, at: string) => {
    world.reports.set(node, report(world, 'parked', at, { node }));
  }
);

When('{string} decides about the release', (world, node: string) => {
  world.decision = promotion({
    node,
    revision: world.commit,
    canaries: world.canaries,
    soakMs: world.soakMs,
    reports: world.reports,
    now: world.clock,
  });
});

Then(
  'it applies the release because there are {string}',
  (world, reason: string) => {
    expect(world.decision).toEqual({ action: 'apply', reason } as Promotion);
  }
);
Then(
  /^it applies the release because it is (?:an? )?"([^"]*)"$/,
  (world, reason: string) => {
    expect(world.decision).toEqual({ action: 'apply', reason } as Promotion);
  }
);
Then(
  'it waits because {string} for {string}',
  (world, reason: string, canary: string) => {
    expect(world.decision).toEqual({
      action: 'wait',
      reason,
      canaries: [canary],
    } as Promotion);
  }
);
Then(
  'it waits until {string} because it is {string}',
  (world, until: string, reason: string) => {
    expect(world.decision).toEqual({
      action: 'wait',
      reason,
      until: new Date(until).toISOString(),
    } as Promotion);
  }
);
Then(
  'it is held because {string} for {string}',
  (world, reason: string, canary: string) => {
    expect(world.decision).toEqual({
      action: 'hold',
      reason,
      canaries: [canary],
    } as Promotion);
  }
);

// ── Fetching a release ───────────────────────────────────────────────────

Given('the source repository is {string}', (world, repository: string) => {
  world.repository = repository;
});
Given('{string} is a worker', (world, node: string) => {
  world.node = node;
});
Given('the repository has no release', (world) => {
  world.newest = null;
});
Given(
  'the newest release is {string}, built from the commit {string}',
  (world, version: string, commit: string) => {
    world.newest = { version, commit };
    world.commit = commit;
  }
);
Given(
  'the release {string} is already on disk as the revision {string}',
  (world, version: string, commit: string) => {
    const directory = join(world.ensureRoot(), 'revisions', commit);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'package.json'), '{}');
    world.installed.set(version, commit);
  }
);
Given("the release's attestation does not verify", (world) => {
  world.attestationFails = true;
});

/** What `gh`, `tar` and Bun do for one release, without a network. */
function fakeSync(world: HomelabdWorld) {
  return (command: string[], cwd: string): boolean => {
    const newest = world.newest!;
    if (command[0] === 'gh' && command[1] === 'release') {
      const directory = command[command.indexOf('--dir') + 1]!;
      const tarball = `homelab-${newest.version}.tar.gz`;
      writeFileSync(join(directory, tarball), newest.commit);
      writeFileSync(join(directory, `${tarball}.sigstore.json`), '{}');
      writeFileSync(
        join(directory, 'SHA256SUMS'),
        `${sha(newest.commit)}  ${tarball}\n`
      );
      return true;
    }
    if (command[0] === 'gh' && command[1] === 'attestation')
      return !world.attestationFails;
    if (command[0] === 'tar') {
      const root = join(cwd, `homelab-${newest.version}`);
      mkdirSync(root, { recursive: true });
      if (world.trialDirectory) writeFileSync(join(root, 'bun.lock'), '{}');
      writeFileSync(
        join(root, 'package.json'),
        JSON.stringify({ version: newest.version, gitHead: newest.commit })
      );
      return true;
    }
    return false;
  };
}

When('homelabd runs one pass', async (world) => {
  world.outcome = await tick({
    node: world.node,
    repository: world.repository,
    root: world.ensureRoot(),
    canaries: world.canaries,
    soakMs: world.soakMs,
    now: () => world.clock,
    installed: world.installed,
    readReport: async (node) => world.reports.get(node) ?? null,
    run: async (): Promise<CommandResult> =>
      world.newest
        ? {
            ok: true,
            reason: 'exit',
            stdout: `v${world.newest.version}\n`,
            stderr: '',
          }
        : { ok: false, reason: 'exit', stdout: '', stderr: 'no releases' },
    runSync: world.newest ? fakeSync(world) : () => false,
  });
});

Then('it finds no release', (world) => {
  expect(world.outcome).toEqual({ action: 'no-release' });
});
Then(
  'the release is ready as the revision {string}',
  (world, revision: string) => {
    expect(world.outcome).toMatchObject({ action: 'ready', revision });
  }
);
Then('the release was downloaded', (world) => {
  expect(world.outcome).toMatchObject({ downloaded: true });
});
Then('the release was not downloaded', (world) => {
  expect(world.outcome).toMatchObject({ downloaded: false });
});
Then('the revision {string} is on disk', (world, revision: string) => {
  expect(existsSync(join(world.root, 'revisions', revision))).toBe(true);
});
Then('no revision is on disk', (world) => {
  const directory = join(world.root, 'revisions');
  expect(existsSync(directory) ? readdirSync(directory) : []).toEqual([]);
});
Then('the pass fails with {string}', (world, code: string) => {
  expect(world.outcome).toMatchObject({ action: 'failed', code });
});
Then('the pass waits for the canary {string}', (world, canary: string) => {
  expect(world.outcome).toMatchObject({
    action: 'waiting',
    promotion: { reason: 'canary-pending', canaries: [canary] },
  });
});

Given(
  /^the deployment has a (parked|non-target) canary$/,
  (world, scope: 'parked' | 'non-target') => {
    world.excluded = scope;
  }
);

Given(
  'the deployment at {string} names {string} as canary',
  async (world, revision: string, canary: string) => {
    const root = world.ensureRoot();
    const checkout = join(root, 'revisions', revision);
    mkdirSync(checkout, { recursive: true });
    writeFileSync(join(checkout, 'package.json'), '{}');
    world.store = pullStore({ kind: 'directory', path: join(root, 'bucket') })!;
    world.deployment = await publishDeployment(
      world.store,
      {
        revision,
        canary,
        config: JSON.stringify(exampleFleet()),
        sourceRepository: world.repository,
        parkedWorkers: world.excluded === 'parked' ? [canary] : [],
        ...(world.excluded === 'non-target'
          ? { targetWorkers: ['worker-a'] }
          : {}),
        bundleBytes: new TextEncoder().encode(revision),
        allowMiseDowngrade: false,
        restartBusy: false,
      },
      world.clock
    );
  }
);

async function verifyCanary(world: HomelabdWorld, verifiedAt: string) {
  const manifest = world.deployment!.manifest;
  await writeWorkerStatus(
    world.store!,
    report(world, 'converged', verifiedAt, {
      node: manifest.canary!,
      deploymentId: manifest.id,
      revision: manifest.revision,
      configSha256: manifest.configSha256,
    })
  );
}

Given('the canary verified this deployment at {string}', verifyCanary);
Given(
  'the canary will verify this deployment during release lookup',
  (world) => {
    world.verifyDuringLookup = true;
  }
);

async function snapshot(world: HomelabdWorld) {
  const store = world.store!;
  const files = await store.list('');
  const objects = await Promise.all(
    files.map(async ({ key }) => [key, await store.readText(key)])
  );
  const checkout = join(
    world.root,
    'revisions',
    world.deployment!.manifest.revision,
    'package.json'
  );
  return {
    ...Object.fromEntries(objects),
    checkout: readFileSync(checkout, 'utf8'),
  };
}

Given(
  'the anchor will publish revision {string} during release lookup',
  (world, revision: string) => {
    world.replacement = revision;
  }
);

Then('the comparison is discarded as superseded', (world) => {
  expect(world.trial).toEqual({ action: 'superseded' });
});

When('homelabd runs in report-only mode', async (world) => {
  world.before = await snapshot(world);
  world.trialCommands.answer('gh release view', async () => {
    if (world.verifyDuringLookup)
      await verifyCanary(world, world.clock.toISOString());
    if (world.replacement) {
      const { manifest } = world.deployment!;
      await publishDeployment(
        world.store!,
        {
          revision: world.replacement,
          sourceRepository: world.repository,
          config: manifest.config,
          canary: manifest.canary,
          parkedWorkers: [],
          restartBusy: false,
          allowMiseDowngrade: false,
          bundleBytes: new TextEncoder().encode(world.replacement),
        },
        world.clock
      );
    }
    return succeeded('v' + world.newest!.version);
  });
  const fake = fakeSync(world);
  world.trial = await reportCanary({
    node: world.node,
    repository: world.repository,
    store: world.store!,
    now: () => world.clock,
    run: world.trialCommands.run,
    runSync: (command, cwd) => {
      if (command[1] === 'release') world.trialDirectory = join(cwd, '..');
      return fake(command, cwd);
    },
  });
});

Then('the release matches the deployment', (world) => {
  expect(world.trial).toMatchObject({
    action: 'compared',
    matchesDeployment: true,
    revision: world.newest!.commit,
  });
});
Then('the release differs from the deployment', (world) => {
  expect(world.trial).toMatchObject({
    action: 'compared',
    matchesDeployment: false,
    revision: world.newest!.commit,
    publishedRevision: world.deployment!.manifest.revision,
  });
});
Then('the report confirms the pull agent verified the deployment', (world) => {
  expect(world.trial).toMatchObject({ deploymentVerified: true });
});
Then('the report leaves the deployment unverified', (world) => {
  expect(world.trial).toMatchObject({ deploymentVerified: false });
});
Then('the trial is skipped without a release lookup', (world) => {
  expect(world.trial).toEqual({ action: 'skipped' });
  expect(world.trialCommands.calls).toHaveLength(0);
});
Then('the trial fails with {string}', (world, code: string) => {
  expect(world.trial).toEqual({
    action: 'failed',
    release: world.newest!.version,
    code,
  });
});
Then('the worker checkout and the bucket are unchanged', async (world) => {
  expect(await snapshot(world)).toEqual(world.before!);
});
Then('the temporary release is gone', (world) => {
  expect(world.trialDirectory).toBeDefined();
  expect(existsSync(world.trialDirectory!)).toBe(false);
});
