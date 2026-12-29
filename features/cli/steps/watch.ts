import { expect } from 'bun:test';
import type { DataTable } from '../../support/gherkin';
import {
  bucketStore,
  fleetWatch,
  type WatchedRevision,
  type WatchStore,
} from '../../../src/cli/fleet-watch';
import { parseNotify, type NotifyConfig } from '../../../src/notify';
import type { SecretName, SecretsLogin } from '../../../src/secrets';
import {
  SECRETS_FAULT,
  secretsFault,
  standInSecrets,
} from '../../support/secrets';
import type { Check, NodeReport } from '../../../src/types';
import { cli, outcome, part, temporary, type CliWorld } from './world';

/** notify against a webhook and an ntfy receiver on this machine. The
 * fleet's health is what the scenario says check sees; the watcher's
 * memory lives in a directory that stands in for the bucket.
 */
const { Given, When, Then } = cli;

interface Received {
  path: string;
  headers: Record<string, string>;
  body: string;
}

const watch = part(() => ({
  notify: undefined as NotifyConfig | undefined,
  secrets: {} as Partial<Record<SecretName, string>>,
  login: 'held' as SecretsLogin,
  received: [] as Received[],
  /** What the receiver took: it answered 200. */
  taken: [] as Received[],
  answer: 200,
  /** What it answers a warning, when that is something else. */
  warningAnswer: undefined as number | undefined,
  store: undefined as WatchStore | null | undefined,
  nodes: [] as NodeReport[],
  revision: null as WatchedRevision | null | 'unreadable',
}));

function nodes(failing: Record<string, string>): NodeReport[] {
  return Object.entries(failing).map(([node, ids]) => ({
    node,
    checks: [
      { id: 'worker:ubuntu', status: 'pass', summary: 'fine' },
      ...ids
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean)
        .map((id): Check => ({
          id,
          status: 'fail',
          summary: `PRIVATE raw summary of ${id}`,
        })),
    ],
  }));
}

Given(
  /^an? (webhook|ntfy) receiver on this machine(?:, answering (\d+))?$/,
  (world, kind: string, answer: string | undefined) => {
    const state = watch(world);
    if (answer) state.answer = Number(answer);
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (request) => {
        const entry = {
          path: new URL(request.url).pathname,
          headers: Object.fromEntries(
            request.headers as unknown as [string, string][]
          ),
          body: await request.text(),
        };
        state.received.push(entry);
        const status = entry.body.includes('"event":"warning"')
          ? (state.warningAnswer ?? state.answer)
          : state.answer;
        if (status === 200) state.taken.push(entry);
        return new Response('PRIVATE receiver answer', { status });
      },
    });
    world.defer(() => server.stop(true));
    state.secrets[kind === 'ntfy' ? 'notify-ntfy-url' : 'notify-webhook-url'] =
      `http://127.0.0.1:${server.port}/${kind}/PRIVATE-TOKEN`;
  }
);

Given('the fleet configuration says:', (world, json: string) => {
  const notify = parseNotify((JSON.parse(json) as { notify: unknown }).notify);
  if (!notify) throw new Error('The notify block is invalid.');
  watch(world).notify = notify;
});

Given(SECRETS_FAULT, (world, fault: string) => {
  watch(world).login = secretsFault(fault);
});

Given('the fleet configuration has no notify block', (world) => {
  watch(world).notify = undefined;
});

Given('the bucket is a directory', async (world) => {
  watch(world).store = bucketStore({
    kind: 'directory',
    path: await temporary(world, 'watch-bucket-'),
  });
});

Given(
  'the fleet state says of the approved revision:',
  (world, json: string) => {
    watch(world).revision = JSON.parse(json) as WatchedRevision;
  }
);

Given(
  'the watcher ran while the fleet state said of the approved revision:',
  async (world, json: string) => {
    watch(world).revision = JSON.parse(json) as WatchedRevision;
    await run(world, false, '2026-11-10T23:45:00Z');
  }
);

Given(
  'the watcher ran while the fleet state could not be read',
  async (world) => {
    watch(world).revision = 'unreadable';
    await run(world, false, '2026-11-10T23:50:00Z');
  }
);

When('the watcher runs twice', async (world) => {
  await run(world, false, '2026-11-11T00:00:00Z');
  await run(world, false, '2026-11-11T00:15:00Z');
});

Then(
  'the webhook receiver was told of the revision:',
  (world, json: string) => {
    const body = JSON.parse(watch(world).received.at(-1)!.body) as Record<
      string,
      unknown
    >;
    expect({
      event: body['event'],
      node: body['node'],
      revision: body['revision'],
      text: body['text'],
    }).toEqual(JSON.parse(json));
  }
);

Then('notify reports the revision:', (world, json: string) => {
  expect((outcome(world).data as { revision?: unknown }).revision).toEqual(
    JSON.parse(json)
  );
});

Then('notify prints {string}', (world, line: string) => {
  expect((outcome(world).text ?? '').split('\n')).toContain(line);
});

Then('notify reports no revision', (world) => {
  expect(outcome(world).data).not.toHaveProperty('revision');
});

Given('check sees every worker ready', (world) => {
  watch(world).nodes = nodes({ 'worker-a': '', 'worker-b': '' });
});

function sent(text: string) {
  const { event, node, checks, codes } = JSON.parse(text) as {
    event: string;
    node: string;
    checks: string[];
    codes?: string[];
  };
  return {
    event,
    node,
    checks: checks.join(', '),
    codes: (codes ?? []).join(', '),
  };
}

/** Compares what was sent in the columns the table has. */
function expectSent(entries: Received[], table: DataTable): void {
  const rows = table.hashes();
  const columns = Object.keys(rows[0]!) as (keyof ReturnType<typeof sent>)[];
  expect(
    entries.map(({ body }) => {
      const entry = sent(body);
      return Object.fromEntries(columns.map((name) => [name, entry[name]]));
    })
  ).toEqual(rows);
}

async function run(world: CliWorld, test: boolean, at: string) {
  const state = watch(world);
  world.outcome = await fleetWatch(test ? { test } : {}, {
    notify: state.notify,
    status: () => Promise.resolve(state.nodes),
    revision: () =>
      state.revision === 'unreadable'
        ? Promise.reject(new Error('The fleet state cannot be read.'))
        : Promise.resolve(state.revision),
    store: state.store ?? null,
    secrets: standInSecrets(
      (name) => state.secrets[name],
      () => state.login
    ),
    send: fetch,
    now: () => new Date(at),
  });
}

When('the watcher runs', async (world) => {
  await run(world, false, '2026-11-11T00:00:00Z');
});

When('the watcher sends a test notification', async (world) => {
  await run(world, true, '2026-11-11T00:00:00Z');
});

When(
  'the watcher runs at these times, while check sees these failing checks:',
  async (world, table: DataTable) => {
    for (const row of table.hashes()) {
      const { time, ...failing } = row;
      watch(world).nodes = nodes(failing);
      await run(world, false, time!);
    }
  }
);

When(
  'the watcher runs at these times, while the webhook answers as follows:',
  async (world, table: DataTable) => {
    for (const row of table.hashes()) {
      const { time, answer, ...failing } = row;
      watch(world).answer = Number(answer);
      watch(world).nodes = nodes(failing);
      await run(world, false, time!);
    }
  }
);
Given('the webhook receiver answers {int}', (world, answer: number) => {
  watch(world).answer = answer;
});

Given(
  'the webhook receiver answers a warning with {int}',
  (world, answer: number) => {
    watch(world).warningAnswer = answer;
  }
);

/** Checks with what they say, as `check CODE, CODE; check CODE`. */
const saying = (written: string, status: Check['status']): Check[] =>
  written
    .split(';')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [id, ...codes] = entry.split(' ');
      return {
        id: id!,
        status,
        summary: codes.map((code) => `${code} PRIVATE detail`).join('; '),
      };
    });

const condition = (node: string, fails: string, warns: string): NodeReport => ({
  node,
  checks: [...saying(fails, 'fail'), ...saying(warns, 'warn')],
});

Given(
  'the optional check {string} fails on {string}',
  (world, id: string, node: string) => {
    const checks: Check[] = [
      { id, status: 'fail', required: false, summary: 'too large' },
    ];
    watch(world).nodes = [{ node, checks }];
  }
);

When(
  'the watcher runs at these times, while {string} is as follows:',
  async (world, node: string, table: DataTable) => {
    for (const { time, warns, fails } of table.hashes()) {
      watch(world).nodes = [condition(node, fails!, warns!)];
      await run(world, false, time!);
    }
  }
);

Given(
  'the watcher ran while {string} failed {string} and warned {string}',
  async (world, node: string, fails: string, warns: string) => {
    watch(world).nodes = [condition(node, fails, warns)];
    await run(world, false, '2026-11-11T00:00:00Z');
  }
);

When('the watcher runs again', (world) =>
  run(world, false, '2026-11-11T00:15:00Z')
);
Then(/^the webhook took (\d+) notifications?$/, (world, count: string) => {
  expect(watch(world).taken).toHaveLength(Number(count));
});
/** The last ones, and before them only what the first run sent. */
Then(
  'the webhook took these notifications last:',
  (world, table: DataTable) => {
    const rows = table.hashes() as {
      event: string;
      node: string;
      checks: string;
    }[];
    const took = watch(world).taken.map((entry) => sent(entry.body));
    expectSent(watch(world).taken.slice(-rows.length), table);
    expect(took.filter(({ event }) => event === rows[0]!.event)).toHaveLength(
      1
    );
  }
);

Then(/^the receiver got (\d+) notifications?$/, (world, count: string) => {
  expect(watch(world).received).toHaveLength(Number(count));
});

Then('the webhook receiver got, in order:', (world, table: DataTable) =>
  expectSent(watch(world).received, table)
);

Then('the webhook took, in order:', (world, table: DataTable) =>
  expectSent(watch(world).taken, table)
);

Then('the ntfy receiver got the text {string}', (world, text: string) => {
  expect(watch(world).received.map((entry) => entry.body)).toEqual([text]);
});

Then('nothing the receiver got contains {string}', (world, text: string) => {
  for (const entry of watch(world).received)
    // The address itself is the secret the receiver was reached at.
    expect(entry.body + JSON.stringify(entry.headers)).not.toContain(text);
});

Then('nothing notify reported contains {string}', (world, text: string) => {
  expect(JSON.stringify(outcome(world).data)).not.toContain(text);
  expect(outcome(world).text ?? '').not.toContain(text);
});

Then(
  /^notify exits with (\d+) and its check "([^"]+)" (passes|fails|warns)$/,
  (world, code: string, id: string, verdict: string) => {
    const result = outcome(world);
    expect(result.exitCode).toBe(Number(code));
    const checks = (result.data as { checks: Check[] }).checks;
    expect(checks.find((check) => check.id === id)?.status).toBe(
      ({ passes: 'pass', fails: 'fail', warns: 'warn' } as const)[
        verdict as 'passes'
      ]
    );
  }
);

Then(
  'the check {string} of notify says {string}',
  (world, id: string, summary: string) => {
    const { checks } = outcome(world).data as { checks: Check[] };
    expect(checks.find((check) => check.id === id)?.summary).toBe(summary);
  }
);

Then(
  'the bucket holds a heartbeat from {string}',
  async (world, at: string) => {
    const text = await watch(world).store!.read();
    expect((JSON.parse(text!) as { heartbeatAt: string }).heartbeatAt).toBe(
      new Date(at).toISOString()
    );
  }
);

Then('the notify block {string} is refused', (_world, json: string) => {
  expect(parseNotify(JSON.parse(json))).toBeNull();
});

Given(
  'check warns about {string} on {string}',
  (world, id: string, node: string) => {
    watch(world).nodes = [
      { node, checks: [{ id, status: 'warn', summary: 'low disk' }] },
    ];
  }
);

Given(
  'check warns about {string} on {string} saying {string}',
  (world, id: string, node: string, summary: string) => {
    watch(world).nodes = [{ node, checks: [{ id, status: 'warn', summary }] }];
  }
);
