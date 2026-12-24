import { expect } from 'bun:test';
import { Command } from 'commander';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { registerWorkload } from '../../../src/cli/workload';
import type { WorkloadServices } from '../../../src/cli/workload-shared';
import type { HubRequest } from '../../../src/monitoring/enroll';
import type { Platform, ScheduledJob } from '../../../src/platform/types';
import { ingestHub, ingestPulls } from '../../../src/workload/services';
import { collectorCommand } from '../../../src/workload/transport';
import { WorkloadStore } from '../../../src/workload/store';
import { succeeded } from '../../support/commands';
import type { DataTable } from '../../support/gherkin';
import { inProcess } from './histories';
import { workload, type WorkloadWorld } from './world';

/** `homelab workload`, with everything it would reach stood in for. */
const { Given, When, Then } = workload;

const jobs = new WeakMap<WorkloadWorld, ScheduledJob[]>();
const machines = ['worker-one', 'worker-two'];

function platform(world: WorkloadWorld): Platform {
  const installed = jobs.get(world) ?? [];
  jobs.set(world, installed);
  return {
    installScheduledJob: (job: ScheduledJob) => {
      installed.push(job);
      return { ok: true, detail: '' };
    },
    removeScheduledJob: () => {
      installed.length = 0;
      return { ok: true, detail: '' };
    },
    scheduledJobStatus: () => ({
      supported: true,
      installed: installed.length > 0,
      detail: '',
    }),
  } as unknown as Platform;
}

const published = {
  name: 'homelab',
  version: '1.2.3',
  revision: 'a'.repeat(40),
  bin: 'bin/homelab.mjs',
  committedAt: null,
  issues: null,
};
const releases = new WeakMap<WorkloadWorld, string>();
Given('homelab runs from a checkout', (world) => {
  releases.set(world, '0.0.0-checkout');
});

/** An engine that answers at once, on a clock that moves when asked. */
const engines = new WeakSet<WorkloadWorld>();
Given('an engine answers on this machine', (world) => {
  engines.add(world);
});

function engine(): WorkloadServices['benchmark'] {
  let now = 0;
  return {
    now: () => (now += 100),
    sleep: () => Promise.resolve(),
    fetch: (url, init) => {
      if (init.method !== 'POST')
        return Promise.resolve(
          new Response('', { status: url.endsWith('/models') ? 200 : 404 })
        );
      const body = JSON.parse(String(init.body)) as {
        messages: { content: string }[];
        max_tokens: number;
      };
      const usage = {
        prompt_tokens: body.messages[0]!.content.split(' ').length,
        completion_tokens: body.max_tokens,
      };
      return Promise.resolve(
        new Response(
          [
            `data: {"choices":[{"delta":{"content":"word"}}]}`,
            `data: ${JSON.stringify({ choices: [], usage })}`,
            'data: [DONE]',
            '',
          ].join('\n\n')
        )
      );
    },
  };
}

Given('the settings of --refresh are:', (world, text: string) => {
  mkdirSync(join(world.root, 'data'), { recursive: true });
  writeFileSync(join(world.root, 'data/refresh.json'), text);
});

Then('the file {string} does not contain {string}', (world, name, text) => {
  expect(readFileSync(join(world.root, String(name)), 'utf8')).not.toContain(
    String(text)
  );
});
Then('the file {string} contains {string}', (world, name, text) => {
  expect(readFileSync(join(world.root, String(name)), 'utf8')).toContain(
    String(text)
  );
});

const services = (world: WorkloadWorld): WorkloadServices => ({
  root: join(world.root, 'data'),
  machines,
  now: () => world.now,
  transport: () => Promise.resolve(inProcess(world)),
  hub: () => Promise.reject(new Error('BESZEL_ACCOUNT_REQUIRED')),
  run: world.commands.run,
  benchmark: engines.has(world)
    ? engine()
    : {
        fetch: () => Promise.reject(new Error('nothing may be sent')),
        now: () => 0,
        sleep: () => Promise.resolve(),
      },
  tools: () => Promise.resolve({ path: ['/tools/bin'], mounts: ['/tools'] }),
  key: undefined,
  platform: platform(world),
  release: { ...published, version: releases.get(world) ?? published.version },
  project: '/home/someone/fleet',
});

Given('the machine of the engine prints:', (world, output: string) => {
  world.commands.answer('rented-box', succeeded(output));
});

const operate = async (world: WorkloadWorld, line: string) => {
  world.close();
  const program = new Command().exitOverride();
  registerWorkload(
    program,
    (outcome) => (world.outcome = outcome),
    () => services(world)
  );
  const args = line
    .replace(/^homelab /, '')
    .replaceAll('DIR', world.root)
    .split(' ');
  try {
    await program.parseAsync(args, { from: 'user' });
  } catch (error) {
    world.failure = (error as Error).message;
  }
};
When('the operator runs {string}', operate);
Given('the operator has run {string}', operate);
Then('it exits with {int}', (world, code: number) => {
  expect([world.outcome?.exitCode, world.failure]).toEqual([code, undefined]);
});
Then('it is refused, saying {string}', (world, text: string) => {
  expect(world.failure).toContain(text);
});
Then('it prints {string}', (world, text: string) => {
  expect(world.outcome!.text).toContain(text);
});
Then('it wrote, for this user alone:', (world, files: DataTable) => {
  for (const name of files.list()) {
    const file = join(world.root, name);
    expect([name, existsSync(file)]).toEqual([name, true]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  }
});
Then(
  '{string} is a report of schema version {int}',
  (world, name: string, version: number) => {
    const report = JSON.parse(
      readFileSync(join(world.root, name), 'utf8')
    ) as Record<string, unknown>;
    expect(report['schemaVersion']).toBe(version);
  }
);
Then(
  'a job runs every {int} seconds:',
  (world, seconds: number, command: string) => {
    const [job] = jobs.get(world)!;
    expect(job!.intervalSeconds).toBe(seconds);
    expect(job!.command.join(' ').replace(world.root, 'DIR')).toBe(command);
  }
);
Then('the scheduled job runs {string}', (world, part: string) => {
  expect(jobs.get(world)![0]!.command.join(' ')).toContain(part);
});
Then('no job is scheduled', (world) => {
  expect(jobs.get(world) ?? []).toEqual([]);
});

Then(
  '{string} is read with a command that contains:',
  (_world, machine: string, words: DataTable) => {
    const line = collectorCommand(machine, 'worker-two').join(' ');
    for (const word of words.list()) expect(line).toContain(word);
  }
);

Given('installing a release succeeds', (world) => {
  world.commands.answer('release-install.ts', succeeded());
});

/** GitHub, as `gh api graphql` answers it. */
Given('GitHub answers:', (world, text: string) => {
  world.commands.answer('gh api graphql', succeeded(text));
});
When('the pull requests are refreshed', async (world) => {
  await ingestPulls(world.store, world.commands.run, world.now.getTime());
});
Then('GitHub was asked {int} time(s)', (world, count: number) => {
  expect(world.commands.ran('gh api graphql')).toHaveLength(count);
});

When(
  'the hub answers with these samples of {string}:',
  async (world, machine: string, table: DataTable) => {
    const asked: string[] = [];
    const hub: HubRequest = (path) => {
      asked.push(path);
      if (path.includes('/systems/'))
        return Promise.resolve({ items: [{ id: 'one', name: machine }] });
      const type = /type%3D%22(\w+)%22/.exec(path)![1];
      return Promise.resolve({
        items: table
          .hashes()
          .filter((row) => row['type'] === type)
          .map((row) => ({
            created: row['created'],
            stats: {
              cpu: Number(row['cpu']),
              mp: Number(row['memory']),
              ...(row['card']
                ? {
                    g: {
                      // The processor's own chip is listed beside the card.
                      '0': { n: 'chip', mt: 0.5, mu: 0.1, u: 1, p: 2 },
                      '1': {
                        n: 'card',
                        mt: 32,
                        mu: Number(row['card']),
                        u: 80,
                        p: 450,
                      },
                    },
                  }
                : {}),
            },
          })),
      });
    };
    await ingestHub(world.store, () => Promise.resolve(hub), machines, {
      now: world.now.getTime(),
      retainDays: 730,
    });
  }
);

/** A store as a run that died left it, and one from the future. */
Given('a run of {string} that never ended', (world, machine: string) => {
  world.store.startRun(machine, world.now.getTime() - 1000);
});
Then(
  'the runs of {string} are {string}',
  (world, machine: string, list: string) => {
    expect(
      world.store
        .all<{ status: string }>(
          'SELECT status FROM run WHERE machine=? ORDER BY id',
          machine
        )
        .map(({ status }) => status)
        .join(', ')
    ).toBe(list);
  }
);
Given('a store written by a later version', (world) => {
  world.store.db.exec('PRAGMA user_version=999');
  world.close();
});
When('facts older than {string} are dropped', (world, at: string) => {
  world.store.prune(Date.parse(at));
});
Then('opening the store again changes nothing', (world) => {
  const before = JSON.stringify(world.store.dump());
  world.close();
  const again = new WorkloadStore(join(world.root, 'data/workload.db'));
  expect(JSON.stringify(again.dump())).toBe(before);
  again.close();
});
