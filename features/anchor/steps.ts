import { expect } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { World, steps, type DataTable } from '../support/gherkin';
import { runAnchorJobs } from '../../src/anchor-jobs';
import {
  ANCHOR_JOBS_OBJECT,
  anchorJobChecks,
  readJobs,
  readSchedule,
  writeJobs,
  writeSchedule,
  type AnchorJobs,
} from '../../src/anchor-jobs/record';
import { githubReleases, laterRevision } from '../../src/anchor-jobs/releases';
import { reportedWatchServices } from '../../src/anchor-jobs/watch';
import {
  handOverSchedule,
  managerSchedule,
  type ScheduleAction,
} from '../../src/cli/fleet-sync-schedule';
import type { CommandOutcome } from '../../src/cli/contracts';
import type { FleetWatchServices } from '../../src/cli/fleet-watch';
import { standInSecrets } from '../support/secrets';
import { fleet, reloadFleet } from '../../src/fleet-config';
import { installedDefinition } from '../../src/definition';
import {
  publishDeployment,
  pullStore,
  readCurrentPointer,
  readDeploymentManifest,
  writeWorkerStatus,
  type PullStore,
} from '../../src/pull/store';
import type {
  WorkerDeploymentManifest,
  WorkerPullStatus,
} from '../../src/pull/types';
import type { ScheduleRecord } from '../../src/state/history';
import type { Platform } from '../../src/platform/types';
import type { Check, CommandResult, NodeReport, Runner } from '../../src/types';

const answer = (ok: boolean, stdout = ''): CommandResult => ({
  ok,
  reason: 'exit',
  stdout,
  stderr: '',
});

export class AnchorWorld extends World {
  directory = '';
  clock = new Date(0);
  newest: { version: string; commit: string } | null = null;
  lookupBreaks = false;
  verifyFails: string | null = null;
  bundleFails: string | null = null;
  meanwhile: string | null = null;
  asked = 0;
  verified = 0;
  hidden = new Set<string>();
  tailscale = true;
  contains = false;
  later: string | null = null;
  reports: NodeReport[] = [];
  /** The manager's own schedule: null when it has none. */
  installed: { follows: boolean } | null = null;
  recorded?: ScheduleRecord;
  outcome?: CommandOutcome;
  checks: Check[] = [];
  jobs: AnchorJobs | null = null;
  /** How a webhook target answers; null for a fleet that notifies nobody. */
  webhook: { ok: boolean; address: boolean } | null = null;
  told: string[] = [];
  journal: string[] = [];
  /** The github-actions-token the anchor holds; null: it holds none. */
  catchUpToken: string | null = null;
  /** The newest commit on main, as GitHub answers it. */
  mainHead: string | undefined;
  /** The catch-up dispatches the anchor started, as `ref` values. */
  dispatched: string[] = [];

  get store(): PullStore {
    if (!this.directory) {
      this.directory = mkdtempSync(join(tmpdir(), 'homelab-anchor-'));
      this.defer(() =>
        rmSync(this.directory, { recursive: true, force: true })
      );
    }
    return pullStore({ kind: 'directory', path: this.directory })!;
  }

  readonly run: Runner = (command) => {
    if (command[0] === 'tailscale') return Promise.resolve(this.tailnet());
    if (command.includes('get-url'))
      return Promise.resolve(answer(true, fleet.source.repository));
    if (command.includes('rev-parse'))
      return Promise.resolve(
        answer(true, command.at(-1)!.replace('^{commit}', ''))
      );
    if (command.includes('merge-base'))
      return Promise.resolve(answer(this.contains));
    // Bundling a commit: git has no objects here.
    if (command[0] === 'sh') return Promise.resolve(answer(false));
    throw new Error(`Unexpected command: ${command.join(' ')}`);
  };

  private tailnet(): CommandResult {
    if (!this.tailscale) return answer(false);
    const peer = (name: string, index: number) => ({
      ID: `node-${index}`,
      HostName: name.split('.')[0],
      DNSName: `${name}.`,
      OS: 'linux',
      TailscaleIPs: [`100.64.0.${index + 1}`],
      Online: !this.hidden.has(name.split('.')[0]!),
    });
    const [self, ...peers] = [...fleet.workers]
      .reverse()
      .map((worker, index) => peer(worker.network!.tailscaleName, index));
    return answer(
      true,
      JSON.stringify({
        BackendState: 'Running',
        Self: self,
        Peer: Object.fromEntries(peers.map((entry) => [entry.ID, entry])),
      })
    );
  }

  readonly platform = {
    scheduledJobStatus: () => ({
      installed: this.installed !== null,
      supported: true,
      detail: '',
    }),
    removeScheduledJob: () => {
      this.installed = null;
      return { ok: true, detail: '' };
    },
  } as unknown as Platform;
}

export const anchor = steps<AnchorWorld>();
const { Given, When, Then } = anchor;

Given('the fleet names the anchor {string}', (world, id: string) => {
  const before = process.env['HOMELAB_CONFIG']!;
  const directory = mkdtempSync(join(tmpdir(), 'homelab-anchor-fleet-'));
  const path = join(directory, 'fleet.json');
  const definition = JSON.parse(readFileSync(before, 'utf8')) as object;
  writeFileSync(path, JSON.stringify({ ...definition, anchor: id }));
  process.env['HOMELAB_CONFIG'] = path;
  reloadFleet();
  world.defer(() => {
    process.env['HOMELAB_CONFIG'] = before;
    reloadFleet();
    rmSync(directory, { recursive: true, force: true });
  });
});

const bundleOf = (revision: string): Uint8Array =>
  new TextEncoder().encode(`# v2 git bundle\n${revision}\n`);

async function publish(
  world: AnchorWorld,
  revision: string,
  extra: { parkedWorkers?: string[]; pinned?: boolean } = {}
): Promise<void> {
  await publishDeployment(world.store, {
    revision,
    sourceRepository: fleet.source.repository,
    config: installedDefinition(fleet),
    restartBusy: true,
    allowMiseDowngrade: false,
    parkedWorkers: [],
    bundleBytes: bundleOf(revision),
    ...extra,
  });
}

Given('the manager published the commit {string}', publish);
Given(
  'the manager published the commit {string} with {string} parked',
  (world, revision: string, parked: string) =>
    publish(world, revision, { parkedWorkers: [parked] })
);
Given(
  'the manager rolled the fleet back to the commit {string}',
  (world, revision: string) => publish(world, revision, { pinned: true })
);
Given(
  'the manager publishes the commit {string} while the release is bundled',
  (world, revision: string) => {
    world.meanwhile = revision;
  }
);

const EARLIER = new Date('2026-12-01T00:00:00Z');
Given('the anchor is told to follow releases', (world) =>
  writeSchedule(world.store, true, EARLIER)
);
Given('the anchor is told not to follow releases', (world) =>
  writeSchedule(world.store, false, EARLIER)
);
Given(
  /^following releases is (on|off) since "([^"]+)"$/,
  (world, state: string, at: string) =>
    writeSchedule(world.store, state === 'on', new Date(at))
);

// ── Releases ─────────────────────────────────────────────────────────────

Given(
  'the newest release is {string}, built from the commit {string}',
  (world, version: string, commit: string) => {
    world.newest = { version, commit };
  }
);
Given('looking for a release breaks', (world) => {
  world.lookupBreaks = true;
});
Given('the release does not verify with {string}', (world, code: string) => {
  world.verifyFails = code;
});
Given('the release cannot be bundled with {string}', (world, code: string) => {
  world.bundleFails = code;
});

/** The webhook the fleet notifies, and the secret that holds its address. */
const target = (
  world: AnchorWorld,
  webhook: { ok: boolean; address: boolean }
): Pick<FleetWatchServices, 'notify' | 'secrets' | 'send'> => ({
  notify: { targets: ['webhook'], repeatHours: 0 },
  secrets: standInSecrets(
    () => (webhook.address ? 'https://hook.invalid/PRIVATE' : undefined),
    () => 'held'
  ),
  send: ((_url: string, request: RequestInit) => {
    if (webhook.ok) {
      const { event, node } = JSON.parse(request.body as string) as {
        event: string;
        node: string;
      };
      world.told.push(`${event} ${node}`);
    }
    return Promise.resolve(
      new Response(null, { status: webhook.ok ? 200 : 500 })
    );
  }) as unknown as typeof fetch,
});

Given(
  /^the fleet notifies a webhook that (answers|does not answer)$/,
  (world, state: string) => {
    world.webhook = { ok: state === 'answers', address: true };
  }
);
Given(
  'the fleet notifies a webhook whose address the anchor cannot read',
  (world) => {
    world.webhook = { ok: true, address: false };
  }
);
Then('the webhook was told {string}', (world, told: string) => {
  expect(world.told).toEqual([told]);
});
Then(
  /^the anchor recorded that its watch failed "([^"]*)"$/,
  async (world, ids: string) => {
    const jobs = await readJobs(world.store);
    expect(jobs?.watchFailing?.join(', ')).toBe(ids);
  }
);
Then('the journal of the anchor names {string}', (world, id: string) => {
  expect(world.journal.join('\n')).toContain(id);
  expect(world.journal.join('\n')).not.toContain('PRIVATE');
});
Then('the journal of the anchor is empty', (world) => {
  expect(world.journal).toEqual([]);
});
Given('its last watch failed {string}', async (world, ids: string) => {
  await writeJobs(world.store, {
    ...(await readJobs(world.store))!,
    watchFailing: ids.split(', '),
  });
});
Then(
  'the check {string} says {string} and names {string}',
  (world, id: string, summary: string, named: string) => {
    const check = world.checks.find((entry) => entry.id === id);
    expect(check?.summary).toBe(summary);
    expect(check?.remedy?.action).toContain(named);
  }
);

// ── The bundles of a killed run ──────────────────────────────────────────

const cache = (world: AnchorWorld): string => {
  void world.store;
  return join(world.directory, 'anchor-cache');
};
Given(
  'the anchor still has the file {string} from {int} minutes ago',
  (world, name: string, minutes: number) => {
    mkdirSync(cache(world), { recursive: true });
    const at = new Date(Date.now() - minutes * 60_000);
    writeFileSync(join(cache(world), name), 'half a bundle');
    utimesSync(join(cache(world), name), at, at);
  }
);
When(
  'the anchor bundles the commit {string}',
  async (world, commit: string) => {
    world.contains = true;
    await githubReleases(cache(world), world.run).bundle(commit);
  }
);
Then(
  /^the anchor (still has|no longer has) the file "([^"]+)"$/,
  (world, state: string, name: string) => {
    expect(existsSync(join(cache(world), name))).toBe(state === 'still has');
  }
);

async function wake(world: AnchorWorld, node: string, at: string) {
  const now = new Date(at);
  const { store, run } = world;
  const watch = reportedWatchServices(
    { kind: 'directory', path: world.directory },
    store,
    run,
    () => now
  );
  world.jobs = await runAnchorJobs(node, fleet, {
    store,
    now: () => now,
    log: (line) => world.journal.push(line),
    releases: {
      latest: () => {
        world.asked++;
        if (world.lookupBreaks) return Promise.reject(new Error('PRIVATE'));
        return Promise.resolve(world.newest?.version ?? null);
      },
      verify: () => {
        world.verified++;
        return Promise.resolve(
          world.verifyFails ? { code: world.verifyFails } : world.newest!.commit
        );
      },
      bundle: async (revision) => {
        if (world.meanwhile) await publish(world, world.meanwhile);
        if (world.bundleFails) return { code: world.bundleFails };
        const bytes = bundleOf(revision);
        const digest = createHash('sha256').update(bytes).digest('hex');
        return { revision, bytes, digest };
      },
    },
    watch: {
      ...watch,
      ...(world.webhook ? target(world, world.webhook) : {}),
      status: async () => (world.reports = await watch.status()),
    },
    catchUp: {
      repository: () => 'crvouga-organization/homelab',
      token: () => Promise.resolve(world.catchUpToken),
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const text = String(url);
        const headers = new Headers(init?.headers);
        expect(headers.get('authorization')).toBe(
          `Bearer ${world.catchUpToken}`
        );
        if (text.endsWith('/actions/workflows/catch-up.yml/dispatches')) {
          world.dispatched.push(
            (JSON.parse(init?.body as string) as { ref: string }).ref
          );
          return new Response(null, { status: 204 });
        }
        if (text.endsWith('/commits/main'))
          return new Response(JSON.stringify({ sha: world.mainHead }), {
            status: world.mainHead ? 200 : 404,
          });
        if (text.endsWith('/repos/crvouga-organization/homelab'))
          return new Response(JSON.stringify({ default_branch: 'main' }), {
            status: 200,
          });
        return new Response(null, { status: 404 });
      }) as typeof fetch,
    },
  });
}

Given(
  'the anchor holds a token that may dispatch workflows',
  (world) => {
    world.catchUpToken = 'PRIVATE_CATCH_UP_TOKEN';
  }
);
Given(
  'the newest commit on main is {string}',
  (world, commit: string) => {
    world.mainHead = commit;
  }
);
Then('the anchor started catch-up for {string}', (world, ref: string) => {
  expect(world.dispatched).toEqual([ref]);
});
Then('the anchor started catch-up twice for {string}', (world, ref: string) => {
  expect(world.dispatched).toEqual([ref, ref]);
});
Then('the anchor started no catch-up', (world) => {
  expect(world.dispatched).toEqual([]);
});
Then(
  'the anchor recorded catch-up for the commit {string}',
  async (world, commit: string) => {
    expect((await readJobs(world.store))?.releases?.catchUpHead).toBe(commit);
  }
);

Given('the pull agent of {string} woke at {string}', wake);
When('the pull agent of {string} wakes at {string}', wake);

async function deployment(
  world: AnchorWorld
): Promise<WorkerDeploymentManifest> {
  const pointer = await readCurrentPointer(world.store);
  return (await readDeploymentManifest(world.store, pointer!.deploymentId))!;
}

Then(
  "the fleet's deployment is the commit {string}",
  async (world, revision: string) => {
    expect((await deployment(world)).revision).toBe(revision);
  }
);
Then('it carries the configuration the manager published', async (world) => {
  expect((await deployment(world)).config).toBe(installedDefinition(fleet));
});
Then('its canary is {string}', async (world, id: string) => {
  expect((await deployment(world)).canary).toBe(id);
});
Then('{string} is still parked in it', async (world, id: string) => {
  expect((await deployment(world)).parkedWorkers).toEqual([id]);
});
Then("it does not restart a worker's running agent turns", async (world) => {
  expect((await deployment(world)).restartBusy).toBe(false);
});
Then(
  'the anchor recorded the release {string} as {string}',
  async (world, release: string, outcome: string) => {
    const { releases } = (await readJobs(world.store))!;
    expect([releases?.release, releases?.outcome as string]).toEqual([
      release,
      outcome,
    ]);
  }
);
Then(
  'the anchor recorded the failure {string}',
  async (world, code: string) => {
    const { releases } = (await readJobs(world.store))!;
    expect([releases?.outcome as string, releases?.code]).toEqual([
      'failed',
      code,
    ]);
    expect(await world.store.readText(ANCHOR_JOBS_OBJECT)).not.toContain(
      'PRIVATE'
    );
  }
);
Then('GitHub was not asked', (world) => {
  expect(world.asked).toBe(0);
});
Then(/^GitHub was asked (\d+) times?$/, (world, times: string) => {
  expect(world.asked).toBe(Number(times));
});
Then(/^the release was verified (\d+) times?$/, (world, times: string) => {
  expect(world.verified).toBe(Number(times));
});

Given(
  /^the source repository's history says the published commit (comes after|does not contain) "[a-f0-9]{40}"$/,
  (world, relation: string) => {
    world.contains = relation === 'comes after';
  }
);
When(
  'converge on the manager starts from the commit {string}',
  async (world, revision: string) => {
    const root = join(world.directory, 'manager');
    world.later = await laterRevision(world.store, revision, root, world.run);
  }
);
Then('it goes to {string}', (world, revision: string) => {
  expect(world.later).toBe(revision);
});
Then('it goes to its own commit', (world) => {
  expect(world.later).toBeNull();
});

// ── The watch ────────────────────────────────────────────────────────────

async function report(
  world: AnchorWorld,
  node: string,
  at: string,
  {
    status,
    checks,
    ...rest
  }: Pick<WorkerPullStatus, 'status' | 'checks'> & Partial<WorkerPullStatus>
): Promise<void> {
  const manifest = await deployment(world);
  await writeWorkerStatus(world.store, {
    version: 1,
    node,
    deploymentId: manifest.id,
    revision: manifest.revision,
    configSha256: manifest.configSha256,
    status,
    ok: status !== 'failed',
    verifiedAt: at,
    durationMs: 1,
    checks,
    ...rest,
  });
}

const EARLIER_DEPLOYMENT = 'e'.repeat(64);
Given(
  /^"([^"]+)" failed the deployment(, new to it,| it had converged on,) at "([^"]+)"$/,
  async (world, node: string, before: string, at: string) =>
    report(world, node, at, {
      status: 'failed',
      checks: [{ id: 'inference:origin', status: 'fail', summary: 'BROKEN' }],
      lastVerifiedDeploymentId: before.includes('new')
        ? EARLIER_DEPLOYMENT
        : (await deployment(world)).id,
    })
);
Given(
  '{string} waits for it on an earlier deployment since {string}',
  async (world, node: string, at: string) =>
    report(world, node, at, {
      status: 'converged',
      checks: [],
      deploymentId: EARLIER_DEPLOYMENT,
      waiting: {
        deploymentId: (await deployment(world)).id,
        canary: 'worker-one',
        at: '2026-12-20T11:30:00.000Z',
      },
    })
);

Given(
  /^"([^"]+)" reported the deployment (converged|parked) at "([^"]+)"$/,
  (world, node: string, status: 'converged' | 'parked', at: string) =>
    report(world, node, new Date(at).toISOString(), { status, checks: [] })
);
Given(
  '{string} reported the check {string} failing at {string}',
  (world, node: string, id: string, at: string) =>
    report(world, node, at, {
      status: 'failed',
      checks: [{ id, status: 'fail', summary: 'T3_UNHEALTHY' }],
    })
);
Given('the tailnet does not see {string}', (world, node: string) => {
  world.hidden.add(node);
});
Given('Tailscale does not answer', (world) => {
  world.tailscale = false;
});
Then('the watcher finds these failing checks:', (world, table: DataTable) => {
  expect(
    world.reports.map(({ node, checks }) => ({
      worker: node,
      failing: checks
        .filter((check) => check.status === 'fail')
        .map((check) => check.id)
        .join(', '),
    }))
  ).toEqual(table.hashes() as { worker: string; failing: string }[]);
});
Then('the watcher says nothing of {string}', (world, node: string) => {
  expect(world.reports.map((entry) => entry.node)).not.toContain(node);
});
Then('the bucket holds a heartbeat from {string}', (world, at: string) => {
  const memory = JSON.parse(
    readFileSync(join(world.directory, 'watch.json'), 'utf8')
  ) as { heartbeatAt: string };
  expect(memory.heartbeatAt).toBe(new Date(at).toISOString());
});

// ── The schedule ─────────────────────────────────────────────────────────

Given('the time is {string}', (world, at: string) => {
  world.clock = new Date(at);
});
Given(
  /^the manager still has a schedule that (follows releases|runs a pinned one)$/,
  (world, kind: string) => {
    world.installed = { follows: kind === 'follows releases' };
  }
);
Given(
  'the anchor {string} last watched the fleet at {string}',
  (world, node: string, at: string) =>
    writeJobs(world.store, { version: 1, node, watchedAt: at })
);
Given(
  /^it last looked for a release at "([^"]+)", (published|failed)(?: as every look since "([^"]+)")?$/,
  async (
    world,
    at: string,
    outcome: 'published' | 'failed',
    since: string | undefined
  ) => {
    await writeJobs(world.store, {
      ...(await readJobs(world.store))!,
      releases: {
        checkedAt: at,
        outcome,
        release: '1.4.0',
        ...(outcome === 'failed'
          ? { code: 'RELEASE_ATTESTATION_FAILED', failingSince: since ?? at }
          : {}),
      },
    });
  }
);

When(
  /^the schedule action "([^"]+)" is requested (with|without) authorization$/,
  async (world, action: ScheduleAction, authorization: string) => {
    world.outcome = await managerSchedule(
      {
        action,
        revision: 'a'.repeat(40),
        config: '/private/fleet.json',
        authorized: authorization === 'with',
        anchor: { store: world.store },
        record: (schedule) => (world.recorded = schedule),
        now: world.clock,
      },
      world.run,
      world.platform
    );
  }
);
When('converge ends on the manager', async (world) => {
  await handOverSchedule(world.store, {
    platform: world.platform,
    follows: () => world.installed!.follows,
    record: (schedule) => {
      world.recorded = schedule;
      return Promise.resolve();
    },
    now: world.clock,
  });
});
When("check looks at the anchor's jobs", async (world) => {
  world.checks = await anchorJobChecks(world.store, fleet, world.clock);
});

Then('the command exits with {int}', (world, code: number) => {
  expect(world.outcome!.exitCode).toBe(code);
});
Then(
  /^the anchor is told that following releases is (on|off)$/,
  async (world, state: string) => {
    expect((await readSchedule(world.store))?.followReleases).toBe(
      state === 'on'
    );
  }
);
Then('the anchor is told nothing', async (world) => {
  expect(await readSchedule(world.store)).toBeNull();
});
Then('the manager has no schedule', (world) => {
  expect(world.installed).toBeNull();
});
Then('the manager still has its schedule', (world) => {
  expect(world.installed).not.toBeNull();
});
Then("the fleet state records the manager's schedule as off", (world) => {
  expect(world.recorded?.enabled).toBe(false);
});
Then(
  /^the check "([^"]+)" (passes|fails|warns|skips)$/,
  (world, id: string, verdict: string) => {
    expect(world.checks.find((check) => check.id === id)?.status).toBe(
      (
        { passes: 'pass', fails: 'fail', warns: 'warn', skips: 'skip' } as const
      )[verdict as 'passes']
    );
  }
);
