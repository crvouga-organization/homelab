import { expect } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { World, steps } from '../support/gherkin';
import { promotion, type Promotion } from '../../src/homelabd/promotion';
import { tick, type TickOutcome } from '../../src/homelabd/tick';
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
