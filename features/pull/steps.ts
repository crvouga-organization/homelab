import { waitForPulledWorker } from '../../src/cli/fleet-sync-remote';
import { authoriseManager } from '../../src/cli/fleet-sync-worker';
import { syncProgress } from '../../src/cli/fleet-sync-progress';
import type { WorkerDeployment } from '../../src/manager-sync';
import { followRelease } from '../../src/scheduled-release';
import { INSTALL_TIMEOUT_MS } from '../../src/release-install';
import { expect } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { World, steps, type DataTable } from '../support/gherkin';
import { declareFleet, workersOf } from '../support/fleet';
import { requested } from '../../src/node-converge';
import { receiptDirectory } from '../../src/platform/ansible-receipt';
import { stableWorkspace } from '../../src/platform/t3-policy';
import { BASELINE_RECEIPT } from '../../src/platform/ubuntu-baseline';
import {
  publishDeployment,
  pullStore,
  readCurrentPointer,
  readDeploymentManifest,
  readWorkerStatus,
  writeWorkerStatus,
  type PublishResult,
  type PullStore,
} from '../../src/pull/store';
import {
  reconcileWorker,
  type ReconcileOutcome,
} from '../../src/pull/reconcile';
import {
  bundleObjectKey,
  manifestObjectKey,
  sha256Hex,
  workerStatusObjectKey,
  type WorkerPullState,
} from '../../src/pull/types';
import { inspectPullFleet, type FleetPullOverview } from '../../src/pull/watch';
import {
  serializeWorkerBucket,
  WORKER_ACCESS_KEY_ID_ENV,
  WORKER_SECRET_KEY_ENV,
} from '../../src/pull/worker-bucket';
import type { Check, CommandResult, Runner } from '../../src/types';
import { succeeded } from '../support/commands';

export const FLEET = '.local/share/personal/fleet';

export class PullWorld extends World {
  bucketDir?: string;
  store?: PullStore;
  workerHome?: string;
  workerId?: string;
  workerHomes = new Map<string, string>();
  releaseFailure: string | null = null;
  published?: PublishResult;
  previousDeploymentId?: string | undefined;
  outcome?: ReconcileOutcome;
  commands: string[][] = [];
  overview?: FleetPullOverview | null;
  pullReport?: WorkerDeployment | null;
  statusReads = 0;
  replacement?: { revision: string; during: 'enrollment' | 'poll' };
  hubChecks: Check[] = [];
  /** The playbooks the manager applied, each with the worker it went to. */
  applied: { name: string; target: unknown }[] = [];
  serializedWorkerBucket?: string;
  cleanRevisions = new Set<string>();
  installFails = false;
  packagesDamaged = false;
  /** Which drives were asked to hold what was written during the last pull,
   * and which revisions were current and verified at that moment. */
  held: { files: string[]; current: string; verified: string }[] = [];
  convergeFails = false;
  /** What the checks of a converge say, beside the baseline that passes. */
  found: Check[] = [];
  /** The kind of fault whose service the scenario looked at last. */
  faultSeen?: string;
  schedule?: { kept: string; own: string };
  tick?: { installed: string[]; converged: string[] };
  hung?: { port: number; deadlineMs: number };
  requestFailure?: unknown;
  process?: { exited: boolean; output: string };
  convergedNode?: string;

  ensureBucket(): PullStore {
    if (!this.store) {
      this.bucketDir = mkdtempSync(join(tmpdir(), 'homelab-pull-bucket-'));
      this.defer(() =>
        rmSync(this.bucketDir!, { recursive: true, force: true })
      );
      this.store = pullStore({ kind: 'directory', path: this.bucketDir })!;
    }
    return this.store;
  }

  ensureWorker(id: string): string {
    this.workerId = id;
    let home = this.workerHomes.get(id);
    if (!home) {
      const created = mkdtempSync(join(tmpdir(), 'homelab-pull-worker-'));
      this.defer(() => rmSync(created, { recursive: true, force: true }));
      this.workerHomes.set(id, created);
      home = created;
    }
    this.workerHome = home;
    return home;
  }

  fakeRunner(): Runner {
    return async (command, options) => {
      this.commands.push(command);
      const ok = (stdout = ''): CommandResult => ({
        ok: true,
        reason: 'exit',
        stdout,
        stderr: '',
      });
      if (command[0] === 'git' && command[1] === '-C') {
        const dir = command[2]!;
        const sub = command[3];
        const base = dir.split('/').at(-1)!;
        const unpackMatch = /^\.unpack-([a-f0-9]{40})-/.exec(base);
        const rev = unpackMatch ? unpackMatch[1]! : base;
        if (sub === 'init') {
          mkdirSync(join(dir, '.git'), { recursive: true });
          return ok();
        }
        if (sub === 'fetch') return ok();
        if (sub === 'checkout') {
          this.cleanRevisions.add(rev);
          return ok();
        }
        if (sub === 'rev-parse' && command[4] === 'HEAD') {
          return this.cleanRevisions.has(rev)
            ? ok(`${rev}\n`)
            : {
                ok: false,
                reason: 'exit',
                stdout: '',
                stderr: '',
              };
        }
        if (sub === 'rev-parse') return ok('tree-sha\n');
        if (sub === 'status') return ok('');
      }
      if (command[0] === 'bash' && command[1] === 'bootstrap/bootstrap.sh') {
        this.packagesDamaged = false;
        return ok();
      }
      if (command[0] === 'sync') {
        const at = join(this.workerHome!, FLEET);
        const state = join(at, 'pull-state.json');
        this.held.push({
          files: command.slice(1),
          current: existsSync(join(at, 'current'))
            ? readlinkSync(join(at, 'current'))
            : '',
          verified: existsSync(state)
            ? JSON.parse(readFileSync(state, 'utf8')).revision
            : '',
        });
        return ok();
      }
      const modules = join(options?.cwd ?? '', 'node_modules');
      if (command[0] === 'mise' && command.includes('install')) {
        mkdirSync(modules, { recursive: true });
        if (this.installFails) {
          this.installFails = false;
          return { ...ok(), ok: false };
        }
        writeFileSync(join(modules, 'installed'), '');
        return ok();
      }
      if (command[0] === 'mise' && command.includes('src/node-converge.ts')) {
        if (this.convergeFails || this.packagesDamaged)
          return { ...ok(), ok: false };
        // Without its dependencies the revision cannot start.
        if (existsSync(modules) && !existsSync(join(modules, 'installed')))
          return { ...ok(), ok: false };
        // As the baseline does before its tasks.
        await stableWorkspace(options!.cwd!);
        return ok(
          JSON.stringify({
            version: 1,
            checks: [
              {
                id: 'ubuntu:baseline',
                status: 'pass',
                summary: 'Ubuntu baseline converged.',
              },
              ...this.found,
            ],
          })
        );
      }
      return ok();
    };
  }
}

export const pullSteps = steps<PullWorld>();
const { Given, When, Then } = pullSteps;

Given('a pull bucket', (world) => {
  world.ensureBucket();
});

Given('a pull bucket and a worker {string}', (world, id: string) => {
  world.ensureBucket();
  world.ensureWorker(id);
});

export async function publishHelper(
  world: PullWorld,
  revision: string,
  options: {
    config?: string;
    restartBusy?: boolean;
    parkedWorkers?: string[];
    canary?: string;
  } = {}
): Promise<void> {
  const store = world.ensureBucket();
  world.previousDeploymentId = world.published?.manifest.id;
  const bundleBytes = new TextEncoder().encode(
    `# v2 git bundle\n${revision}\n`
  );
  world.published = await publishDeployment(store, {
    revision,
    sourceRepository: 'https://example.invalid/homelab.git',
    config: options.config ?? '{"version":3}',
    restartBusy: options.restartBusy ?? true,
    allowMiseDowngrade: false,
    parkedWorkers: options.parkedWorkers ?? [],
    ...(options.canary ? { canary: options.canary } : {}),
    bundleBytes,
  });
}

/** A release as the installer puts it under a prefix. */
function placeRelease(prefix: string, version: string, revision: string): void {
  const root = join(prefix, 'node_modules/homelab');
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'homelab',
      version,
      gitHead: revision,
      bin: 'cli.mjs',
    })
  );
  writeFileSync(join(root, 'cli.mjs'), '');
}

/** One manager's schedule: the release it was installed from, and the newest
 * one it keeps. */
function schedule(world: PullWorld): { kept: string; own: string } {
  if (!world.schedule) {
    const root = mkdtempSync(join(tmpdir(), 'homelab-schedule-'));
    world.defer(() => rmSync(root, { recursive: true, force: true }));
    world.schedule = { kept: join(root, 'followed'), own: join(root, 'own') };
  }
  return world.schedule;
}

Given(
  'the schedule was installed from release {string} at revision {string}',
  (world, version: string, revision: string) => {
    placeRelease(schedule(world).own, version, revision);
  }
);

Given('an install of the following schedule was killed', (world) => {
  mkdirSync(join(schedule(world).kept, '.release-killed', 'download'), {
    recursive: true,
  });
});

When(
  'the following schedule ticks with published version {string} at revision {string}',
  async (world, version: string, revision: string) => {
    world.tick = { installed: [], converged: [] };
    const { tick } = world;
    world.releaseFailure = await followRelease('homelab', {
      ...schedule(world),
      latest: () => Promise.resolve(version),
      execute: async (args, stage) => {
        if (stage === 'install') {
          expect(args[args.indexOf('--name') + 1]).toBe('homelab');
          tick.installed.push(args.at(-1)!);
          placeRelease(args[args.indexOf('--prefix') + 1]!, version, revision);
          return true;
        }
        expect(args.slice(2)).toEqual([
          'converge',
          '--apply',
          '--yes',
          '--non-interactive',
          '--json',
          '--no-restart-busy',
          '--no-wait',
        ]);
        const manifest = JSON.parse(
          readFileSync(join(args[1]!, '../package.json'), 'utf8')
        );
        tick.converged.push(manifest.version);
        await publishHelper(world, manifest.gitHead, {
          restartBusy: !args.includes('--no-restart-busy'),
        });
        return true;
      },
    });
    expect(world.releaseFailure).toBeNull();
  }
);

Then(
  /^the tick installed (?:nothing|version "([^"]+)")$/,
  (world, version?: string) => {
    expect(world.tick!.installed).toEqual(version ? [version] : []);
  }
);

Then('the tick converged with version {string}', (world, version: string) => {
  expect(world.tick!.converged).toEqual([version]);
});

Then('nothing of the killed install is left', (world) => {
  expect(readdirSync(schedule(world).kept)).toEqual(['node_modules']);
});

Then(
  'the schedule waits for an install longer than {int} steps of {int} seconds',
  (_world, steps: number, seconds: number) => {
    expect(INSTALL_TIMEOUT_MS).toBeGreaterThan(steps * seconds * 1000);
  }
);

When('the next release installation fails', async (world) => {
  world.releaseFailure = await followRelease('homelab', {
    ...schedule(world),
    latest: () => Promise.resolve('99.0.0'),
    execute: (_args, stage) => {
      expect(stage).toBe('install');
      return Promise.resolve(false);
    },
  });
});

Then('the published deployment preserves busy T3 turns', async (world) => {
  const store = world.ensureBucket();
  const pointer = await readCurrentPointer(store);
  const manifest = await readDeploymentManifest(store, pointer!.deploymentId);
  expect(manifest?.restartBusy).toBe(false);
});

Then('the schedule reports {string}', (world, code: string) => {
  expect(world.releaseFailure).toBe(code);
});

When(
  'the manager publishes revision {string} with config {string}',
  async (world, revision: string, config: string) => {
    await publishHelper(world, revision, { config });
  }
);

Given(
  'the manager published revision {string} with config {string}',
  async (world, revision: string, config: string) => {
    await publishHelper(world, revision, { config });
  }
);

Given(
  'the manager published revision {string} with parked workers {string}',
  async (world, revision: string, parked: string) => {
    await publishHelper(world, revision, {
      parkedWorkers: parked.split(',').map((s) => s.trim()),
    });
  }
);

Given(
  'the manager published revision {string} with canary {string}',
  async (world, revision: string, canary: string) => {
    await publishHelper(world, revision, { canary });
  }
);

Given(
  'worker {string} has already reconciled at {string}',
  async (world, id: string, iso: string) => {
    const home = world.ensureWorker(id);
    const store = world.ensureBucket();
    const outcome = await reconcileWorker({
      node: id,
      home,
      store,
      run: world.fakeRunner(),
      now: () => new Date(iso),
    });
    expect(outcome.action).toBe('applied');
    world.commands = [];
    world.held = [];
  }
);

Given(
  'a pull by worker {string} at {string} failed to install its dependencies',
  async (world, id: string, iso: string) => {
    world.installFails = true;
    const outcome = await reconcileWorker({
      node: id,
      home: world.ensureWorker(id),
      store: world.ensureBucket(),
      run: world.fakeRunner(),
      now: () => new Date(iso),
    });
    expect(outcome).toMatchObject({ status: { status: 'failed' } });
  }
);

Given('the packages of worker {string} are damaged', (world, id: string) => {
  world.ensureWorker(id);
  world.packagesDamaged = true;
});

Given(
  'a pull by worker {string} at {string} ended without a report of its converge',
  async (world, id: string, iso: string) => {
    const outcome = await reconcileWorker({
      node: id,
      home: world.ensureWorker(id),
      store: world.ensureBucket(),
      run: world.fakeRunner(),
      now: () => new Date(iso),
    });
    expect(outcome).toMatchObject({
      status: { failureCode: 'PULL_CONVERGE_FAILED' },
    });
    world.commands = [];
  }
);

Then(
  /^the toolchain was (not )?installed again$/,
  (world, not: string | undefined) => {
    const again = world.commands.some(
      ([, script]) => script === 'bootstrap/bootstrap.sh'
    );
    expect(again).toBe(!not);
  }
);

Then(
  'the drives of the system and the home were asked to hold everything while these were the revisions:',
  (world, table: DataTable) => {
    expect(world.held).toEqual(
      table.hashes().map(({ current, verified }) => ({
        files: ['--file-system', '/', world.workerHome!],
        current: `revisions/${current!}`,
        verified: verified!,
      }))
    );
  }
);

Given('worker {string} cannot converge', (world, id: string) => {
  world.ensureWorker(id);
  world.convergeFails = true;
});

Given(
  'worker {string} is overloaded while it converges',
  (world, id: string) => {
    world.ensureWorker(id);
    world.found.push({
      id: 'worker:capacity:load',
      status: 'fail',
      summary: 'overloaded, load 16 on 4 cores (4.0x).',
    });
  }
);

Given('worker {string} can converge again', (world, id: string) => {
  world.ensureWorker(id);
  world.convergeFails = false;
});

const baselineReceipt = (world: PullWorld, id: string): string =>
  join(receiptDirectory(world.ensureWorker(id)), `${BASELINE_RECEIPT}.json`);

Given(
  'the baseline of worker {string} was applied within the last day',
  (world, id: string) => {
    const receipt = baselineReceipt(world, id);
    mkdirSync(dirname(receipt), { recursive: true });
    writeFileSync(receipt, '{"version":1}');
  }
);

Then(
  /^the next converge of worker "([^"]+)" (applies the baseline in full|may skip the baseline)$/,
  (world, id: string, what: string) => {
    expect(existsSync(baselineReceipt(world, id))).toBe(what.includes('skip'));
  }
);

Given(
  'worker {string} failed to converge {int} time(s) in a row, the last at {string}',
  async (world, id: string, failures: number, iso: string) => {
    for (let attempt = 0; attempt < failures; attempt += 1) {
      const outcome = await reconcileWorker({
        node: id,
        home: world.ensureWorker(id),
        store: world.ensureBucket(),
        run: world.fakeRunner(),
        now: () => new Date(iso),
        // Each failure is a real attempt, whatever wait the one before set.
        force: true,
      });
      expect(outcome).toMatchObject({ status: { status: 'failed' } });
    }
    world.commands = [];
  }
);

Given(
  'a pull of revision {string} by worker {string} lost power while it was unpacked',
  (world, revision: string, id: string) => {
    const root = join(world.ensureWorker(id), '.local/share/personal/fleet');
    const run = '0b1c2d3e-4f50-4617-8899-aabbccddeeff';
    mkdirSync(join(root, 'revisions', `.unpack-${revision}-${run}`, '.git'), {
      recursive: true,
    });
    writeFileSync(join(root, `pull-${run}.bundle`), 'half a bundle');
  }
);

When(
  'worker {string} is forced to reconcile at {string}',
  async (world, id: string, iso: string) => {
    world.commands = [];
    world.outcome = await reconcileWorker({
      node: id,
      home: world.ensureWorker(id),
      store: world.ensureBucket(),
      run: world.fakeRunner(),
      now: () => new Date(iso),
      force: true,
    });
  }
);

Then('the next attempt is due at {string}', (world, iso: string) => {
  expect(world.outcome).toMatchObject({ retryAt: iso });
});

Then(
  'worker {string} holds nothing of the interrupted pull',
  (world, id: string) => {
    const root = join(world.ensureWorker(id), '.local/share/personal/fleet');
    const left = [
      ...readdirSync(root),
      ...readdirSync(join(root, 'revisions')),
    ].filter((name) => name.endsWith('.bundle') || name.startsWith('.unpack-'));
    expect(left).toEqual([]);
  }
);

Given(
  'worker {string} reported {string} for the current deployment',
  async (world, id: string, status: string) => {
    const store = world.ensureBucket();
    const manifest = world.published!.manifest;
    await writeWorkerStatus(store, {
      version: 1,
      node: id,
      deploymentId: manifest.id,
      revision: manifest.revision,
      configSha256: manifest.configSha256,
      status: status as WorkerPullState,
      ok: status !== 'failed',
      verifiedAt: '2026-12-01T10:01:00.000Z',
      durationMs: 1200,
      checks: [
        {
          id: 'ubuntu:baseline',
          status: status === 'failed' ? 'fail' : 'pass',
          summary: status === 'failed' ? 'BASELINE_FAILED' : 'Converged.',
        },
      ],
      ...(status === 'failed' ? { failureCode: 'BASELINE_FAILED' } : {}),
    });
  }
);

Given(
  'worker {string} reported {string} for the current deployment, with the warning {string}',
  async (world, id: string, status: string, summary: string) => {
    const manifest = world.published!.manifest;
    await writeWorkerStatus(world.ensureBucket(), {
      version: 1,
      node: id,
      deploymentId: manifest.id,
      revision: manifest.revision,
      configSha256: manifest.configSha256,
      status: status as WorkerPullState,
      ok: true,
      verifiedAt: new Date().toISOString(),
      durationMs: 1200,
      checks: [{ id: 'worker:unattended-recovery', status: 'warn', summary }],
    });
  }
);

Given(
  "someone edited the worker's installed configuration to {string}",
  (world, content: string) => {
    writeFileSync(
      join(world.workerHome!, '.config/homelab/fleet.json'),
      content
    );
  }
);

Given('the revision bundle in the bucket is corrupted', async (world) => {
  const store = world.ensureBucket();
  const rev = world.published!.manifest.revision;
  await store.writeBytes(
    bundleObjectKey(rev),
    new TextEncoder().encode('corrupted-bytes')
  );
});

Given(
  'the report for {string} was copied to the status of {string}',
  async (world, from: string, to: string) => {
    const store = world.ensureBucket();
    const report = await store.readText(workerStatusObjectKey(from));
    await store.writeText(workerStatusObjectKey(to), report!);
  }
);

Given(
  'the previous manifest was copied over the current manifest',
  async (world) => {
    const store = world.ensureBucket();
    const previous = await store.readText(
      manifestObjectKey(world.previousDeploymentId!)
    );
    await store.writeText(
      manifestObjectKey(world.published!.manifest.id),
      previous!
    );
  }
);

// ── A renamed worker ─────────────────────────────────────────────────────

const renamedFleet = (to: string, from: string, others: string[] = []) =>
  JSON.stringify({
    version: 3,
    workers: [{ id: to, renamedFrom: from }, ...others.map((id) => ({ id }))],
  });

Given(
  /^the manager publish(?:es|ed) revision "([^"]+)" with "([^"]+)" renamed to "([^"]+)"(?: as the (canary|parked worker))?$/,
  (world, revision: string, from: string, to: string, role?: string) =>
    publishHelper(world, revision, {
      config: renamedFleet(to, from, ['worker-two']),
      ...(role === 'canary' ? { canary: to } : {}),
      ...(role === 'parked worker' ? { parkedWorkers: [to] } : {}),
    })
);

Given(
  'the manager published revision {string} with {string} renamed to {string} and another canary, {string}',
  (world, revision: string, from: string, to: string, canary: string) =>
    publishHelper(world, revision, {
      config: renamedFleet(to, from, [canary]),
      canary,
    })
);

Given(
  'the converge of worker {string} rewrote its pull unit to {string}',
  (world, from: string, to: string) => {
    world.workerHomes.set(to, world.workerHomes.get(from)!);
  }
);

Then('the published canary is {string}', (world, id: string) => {
  expect(world.published!.manifest.canary).toBe(id);
});

Then('the published parked workers are {string}', (world, list: string) => {
  expect(world.published!.manifest.parkedWorkers).toEqual(list.split(', '));
});

Given(
  "the machine's configuration says {string} was renamed from {string}",
  (world, id: string, from: string) => {
    declareFleet(world, (fleet) => {
      workersOf(fleet).find((worker) => worker['id'] === id)!['renamedFrom'] =
        from;
    });
  }
);

When('node-converge is started for {string}', (world, node: string) => {
  world.convergedNode = requested([node, 'a'.repeat(40), 'keep-turns']).node;
});

Then('everything it writes is for {string}', (world, node: string) => {
  expect(world.convergedNode).toBe(node);
});

Then('the overview says {string} is {string}', (world, id: string, state) => {
  expect(world.overview?.workers[id]?.state).toBe(state);
});

Then(
  "worker {string}'s installed configuration declares it",
  (world, id: string) => {
    const installed = JSON.parse(
      readFileSync(
        join(world.workerHome!, '.config/homelab/fleet.json'),
        'utf8'
      )
    ) as { workers: { id: string }[] };
    expect(installed.workers.map((worker) => worker.id)).toContain(id);
  }
);

When('worker {string} reconciles', async (world, id: string) => {
  world.commands = [];
  world.outcome = await reconcileWorker({
    node: id,
    home: world.ensureWorker(id),
    store: world.ensureBucket(),
    run: world.fakeRunner(),
  });
});

When(
  'worker {string} reconciles at {string}',
  async (world, id: string, iso: string) => {
    world.commands = [];
    world.outcome = await reconcileWorker({
      node: id,
      home: world.ensureWorker(id),
      store: world.ensureBucket(),
      run: world.fakeRunner(),
      now: () => new Date(iso),
    });
  }
);

When(
  'the fleet pull overview is inspected for {string}',
  async (world, list: string) => {
    world.overview = await inspectPullFleet(
      world.ensureBucket(),
      list.split(',').map((s) => s.trim()),
      new Date('2026-12-01T10:02:00Z')
    );
  }
);

Given('the status object for {string} cannot be read', (world, id: string) => {
  mkdirSync(join(world.bucketDir!, 'workers', id, 'status.json'), {
    recursive: true,
  });
});

When(
  'the timer has stopped and the overview for {string} is inspected at {string}',
  async (world, list: string, at: string) => {
    world.overview = await inspectPullFleet(
      world.ensureBucket(),
      list.split(','),
      new Date(at)
    );
  }
);

When(
  'a worker bucket is serialized with dedicated worker credentials',
  (world) => {
    world.serializedWorkerBucket = serializeWorkerBucket(
      {
        kind: 's3',
        bucket: 'fleet-state',
        prefix: 'homelab',
        accessKeyId: 'MANAGER_KEY',
        secretAccessKey: 'MANAGER_SECRET',
      },
      {
        [WORKER_ACCESS_KEY_ID_ENV]: 'WORKER_KEY',
        [WORKER_SECRET_KEY_ENV]: 'WORKER_SECRET',
      }
    );
  }
);

Then(
  'the current pointer names revision {string}',
  async (world, rev: string) => {
    const pointer = await readCurrentPointer(world.ensureBucket());
    expect(pointer?.revision).toBe(rev);
  }
);

Then('the revision bundle was uploaded', (world) => {
  expect(world.published?.bundleUploaded).toBe(true);
});

Then('the revision bundle was not re-uploaded', (world) => {
  expect(world.published?.bundleUploaded).toBe(false);
});

Then('the deployment ID changed', (world) => {
  expect(world.published?.manifest.id).not.toBe(world.previousDeploymentId);
});

Then(
  'the published manifest verifies its config and bundle digests',
  async (world) => {
    const manifest = await readDeploymentManifest(
      world.ensureBucket(),
      world.published!.manifest.id
    );
    expect(manifest).not.toBeNull();
    expect(sha256Hex(manifest!.config)).toBe(manifest!.configSha256);
  }
);

Then('the reconcile outcome is {string}', (world, action: string) => {
  expect(world.outcome?.action).toBe(action as ReconcileOutcome['action']);
});

Then(
  'worker {string} reported status {string} for the current deployment',
  async (world, id: string, expected: string) => {
    const status = await readWorkerStatus(world.ensureBucket(), id);
    expect(status?.deploymentId).toBe(world.published!.manifest.id);
    expect(status?.status).toBe(expected as WorkerPullState);
  }
);

Then(
  'worker {string} first converged this revision at {string}',
  async (world, id: string, iso: string) => {
    const status = await readWorkerStatus(world.ensureBucket(), id);
    expect(status?.convergedAt).toBe(iso);
  }
);

Then(
  'worker {string} reported status {string} for revision {string}',
  async (world, id: string, expected: string, revision: string) => {
    const status = await readWorkerStatus(world.ensureBucket(), id);
    expect(status?.status).toBe(expected as WorkerPullState);
    expect(status?.revision).toBe(revision);
  }
);

Then(
  'worker {string} reported failure {string}',
  async (world, id: string, code: string) => {
    const status = await readWorkerStatus(world.ensureBucket(), id);
    expect(status?.ok).toBe(false);
    expect(status?.failureCode).toBe(code);
  }
);

Then(
  "the worker's installed configuration matches {string}",
  (world, expected: string) => {
    const actual = readFileSync(
      join(world.workerHome!, '.config/homelab/fleet.json'),
      'utf8'
    );
    expect(actual).toBe(expected);
  }
);

Then('no local commands ran during the reconcile', (world) => {
  expect(world.commands).toEqual([]);
});

Then('the revision bundle was not fetched from git again', (world) => {
  expect(
    world.commands.some((cmd) => cmd[0] === 'git' && cmd.includes('fetch'))
  ).toBe(false);
});

Then('the pull overview counts are:', (world, table: DataTable) => {
  expect(world.overview).not.toBeNull();
  for (const row of table.hashes()) {
    expect(String(world.overview!.workers[row['worker']!]?.state)).toBe(
      row['state']!
    );
  }
});

Then(
  'the serialized worker bucket holds the dedicated worker credentials and not the manager credentials',
  (world) => {
    const parsed = JSON.parse(world.serializedWorkerBucket!) as Record<
      string,
      unknown
    >;
    expect(parsed['accessKeyId']).toBe('WORKER_KEY');
    expect(parsed['secretAccessKey']).toBe('WORKER_SECRET');
    expect(world.serializedWorkerBucket).not.toContain('MANAGER_KEY');
    expect(world.serializedWorkerBucket).not.toContain('MANAGER_SECRET');
  }
);

Given(
  'the anchor will publish revision {string} and the canary will pull it during the next verification poll',
  (world, revision: string) => {
    world.replacement = { revision, during: 'poll' };
  }
);

Given(
  'the anchor will publish revision {string} during the enrollment lookup',
  (world, revision: string) => {
    world.replacement = { revision, during: 'enrollment' };
  }
);

Then(
  'the manager stops verification with {string} and identifies both deployments',
  (world, summary: string) => {
    const checks = world.pullReport?.checks;
    expect(checks).toMatchObject([
      { id: 'worker:pull-sync', status: 'fail', summary },
    ]);
    const action = checks![0]!.remedy?.action;
    expect(action).toContain(world.previousDeploymentId!.slice(0, 12));
    expect(action).toContain(world.published!.manifest.id.slice(0, 12));
  }
);

async function checkPull(world: PullWorld, id: string, wait: boolean) {
  const store = world.ensureBucket();
  const node = {
    id,
    ssh: id,
    workspace: '/home/dev/.local/share/personal/fleet',
    required: [],
  };
  world.pullReport = await waitForPulledWorker(
    {
      ...store,
      readText: async (key) => {
        if (key === workerStatusObjectKey(id)) {
          world.statusReads++;
          const change = world.replacement;
          if (
            change &&
            world.statusReads === (change.during === 'poll' ? 2 : 1)
          ) {
            await publishHelper(world, change.revision, { canary: id });
            if (change.during === 'poll')
              await reconcileWorker({
                node: id,
                home: world.ensureWorker(id),
                store,
                run: world.fakeRunner(),
              });
          }
        }
        return store.readText(key);
      },
    },
    node,
    world.published!.manifest,
    {
      wait,
      targeted: false,
      progress: syncProgress(false),
      waitTimeoutMs: 1000,
      monitoring: async () => world.hubChecks,
      authorise: (report) =>
        authoriseManager(node, report, {
          playbook: async (name, variables) => {
            world.applied.push({
              name,
              target: (variables as Record<string, unknown>)['target'],
            });
            return succeeded();
          },
        }),
    }
  );
}

Then(
  'the manager applied {string} to {string}',
  (world, name: string, target: string) => {
    expect(world.applied).toEqual([{ name, target }]);
  }
);

Then('the pull report says nothing of {string}', (world, code: string) => {
  expect(JSON.stringify(world.pullReport)).not.toContain(code);
});

When(
  'the manager checks worker {string} without waiting',
  (world, node: string) => checkPull(world, node, false)
);

When('the manager waits for worker {string}', (world, node: string) =>
  checkPull(world, node, true)
);

Then('the manager confirms the worker pulled the deployment', (world) => {
  expect(world.pullReport?.verificationPending).toBeUndefined();
  expect(world.pullReport?.checks).toContainEqual(
    expect.objectContaining({ id: 'worker:pull-sync', status: 'pass' })
  );
});

Then(
  'the manager read the worker status {int} time',
  (world, count: number) => {
    expect(world.statusReads).toBe(count);
  }
);

Then(
  'the no-wait pull check reports failure {string}',
  (world, code: string) => {
    expect(world.pullReport?.verificationPending).toBeUndefined();
    expect(world.pullReport?.checks).toContainEqual(
      expect.objectContaining({
        id: 'worker:pull-sync',
        status: 'fail',
        summary: code,
      })
    );
  }
);

Given(
  'the manager observes {string} as {string} on the hub',
  (world, id: string, status: Check['status']) => {
    world.hubChecks.push({ id, status, summary: id });
  }
);

Then('the pull report includes the current hub observation', (world) => {
  expect(world.pullReport?.checks).toEqual(
    expect.arrayContaining(world.hubChecks)
  );
});

Given(
  'worker {string} waited for the canary at {string}',
  async (world, id: string, iso: string) => {
    const outcome = await reconcileWorker({
      node: id,
      home: world.ensureWorker(id),
      store: world.ensureBucket(),
      run: world.fakeRunner(),
      now: () => new Date(iso),
    });
    expect(outcome.action).toBe('deferred-canary');
  }
);

Then(
  'the report of worker {string} was verified at {string}',
  async (world, id: string, iso: string) => {
    const status = await readWorkerStatus(world.ensureBucket(), id);
    expect(status?.verifiedAt).toBe(iso);
  }
);

// ── A bucket that does not answer ────────────────────────────────────────

Given(
  'a bucket that takes requests and never answers, with a deadline of {int} milliseconds',
  (world, deadlineMs: number) => {
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      idleTimeout: 0,
      fetch: () => new Promise<Response>(() => undefined),
    });
    world.defer(() => server.stop(true));
    world.hung = { port: server.port!, deadlineMs };
  }
);

const hungBucket = (port: number) => ({
  kind: 's3' as const,
  bucket: 'fleet',
  prefix: 'state',
  endpoint: `http://127.0.0.1:${port}`,
  accessKeyId: 'example',
  secretAccessKey: 'example',
});

const REQUESTS: Record<string, (store: PullStore) => Promise<unknown>> = {
  'read a document': (store) => store.readText('a.json'),
  'read a bundle': (store) => store.readBytes('a.bundle'),
  'write a document': (store) => store.writeText('a.json', '{}'),
  'write a bundle': (store) => store.writeBytes('a.bundle', new Uint8Array(9)),
  'list objects': (store) => store.list('bundles/'),
};

When(
  /^a worker asks it to (read a document|read a bundle|write a document|write a bundle|list objects)$/,
  async (world, request: string) => {
    const { port, deadlineMs } = world.hung!;
    const store = pullStore(hungBucket(port), {
      documentMs: deadlineMs,
      bundleMs: deadlineMs,
    })!;
    world.requestFailure = await REQUESTS[request]!(store).then(
      () => undefined,
      (error: unknown) => error
    );
  }
);

Then('the request fails, saying {string}', (world, text: string) => {
  expect(world.requestFailure).toBeInstanceOf(Error);
  expect((world.requestFailure as Error).message).toBe(text);
});

When(
  'a process ends its pull the way the agent does, after a request to it failed',
  async (world) => {
    const { port, deadlineMs } = world.hung!;
    const src = join(import.meta.dir, '../../src');
    const script = `
      import { pullStore } from ${JSON.stringify(join(src, 'pull/store.ts'))};
      import { endRun } from ${JSON.stringify(join(src, 'worker-pull.ts'))};
      const store = pullStore(${JSON.stringify(hungBucket(port))}, { documentMs: ${deadlineMs}, bundleMs: ${deadlineMs} });
      await store.readText('a.json').catch((error) => console.log(error.message));
      await endRun();`;
    const child = Bun.spawn([process.execPath, '-e', script], {
      stdout: 'pipe',
      stderr: 'inherit',
    });
    const killed = setTimeout(() => child.kill('SIGKILL'), 10_000);
    const output = await new Response(child.stdout).text();
    await child.exited;
    clearTimeout(killed);
    world.process = { exited: child.signalCode === null, output };
  }
);

Then('the process is gone within 10 seconds', (world) => {
  expect(world.process).toEqual({
    exited: true,
    output: `The bucket did not answer within ${world.hung!.deadlineMs / 1000} s\n`,
  });
});
