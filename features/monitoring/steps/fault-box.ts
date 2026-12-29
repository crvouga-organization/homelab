import { expect } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import lock from '../../../ansible/monitoring/lock.json';
import { ensureAlerts } from '../../../src/monitoring/alerts';
import { enrollBeszel, type HubRequest } from '../../../src/monitoring/enroll';
import { recordFaults } from '../../../src/pull/faults';
import { runCommand } from '../../../src/runner';
import type { Check } from '../../../src/types';
import { createBox, must, on, until } from './agent-box';
import { pinnedBytes } from './download-cache';
import { monitoring } from './world';

const { Given, When, Then } = monitoring;

const NODE = 'worker-one';
const USER = 'ubuntu';
const RECORDED = '.local/share/personal/fleet';
/** What the hub calls the state of a failed service. */
const FAILED = 2;

/** One worker for the whole feature, like the machine of agent-box.ts. */
interface Watched {
  container: string;
  /** The API of its hub, as the account homelab enrolls machines with. */
  request: HubRequest;
}
let watched: Promise<Watched> | undefined;
/** What the feature leaves behind: containers, and a directory. */
const containers: string[] = [];
let scratch = '';

async function put(container: string, path: string, content: Buffer | object) {
  const file = join(scratch, 'file');
  await writeFile(
    file,
    Buffer.isBuffer(content) ? content : JSON.stringify(content)
  );
  await must(['docker', 'cp', '-q', file, `${container}:${path}`]);
}

async function command(container: string, script: string): Promise<string> {
  const result = await on(container, `set -e; ${script}`);
  if (!result.ok)
    throw new Error(`${result.stdout}\n${result.stderr}`.slice(-4_000));
  return result.stdout.trim();
}

/** The pinned hub, in the network of the machine: its agent finds the hub at
 * its own loopback address. The hub makes the account at its first start. */
async function hub(container: string): Promise<Watched & { userId: string }> {
  const account = {
    identity: 'fixture@example.invalid',
    password: crypto.randomUUID(),
  };
  const name = `${container}-hub`;
  containers.push(name);
  await must([
    'docker',
    'run',
    '-d',
    '--name',
    name,
    '--network',
    `container:${container}`,
    ...Object.entries({
      DISABLE_SSH: 'true',
      CHECK_UPDATES: 'false',
      USER_EMAIL: account.identity,
      USER_PASSWORD: account.password,
    }).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
    lock.image,
  ]);
  const address = await must(['docker', 'port', container, '8090/tcp']);
  const call = async (token: string, path: string, body?: object) => {
    const response = await fetch(`http://${address}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: token, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) throw new Error(`${path}: ${response.status}`);
    return response.json() as Promise<unknown>;
  };
  await until('the hub', () =>
    call('', '/api/health').then(
      () => true,
      () => false
    )
  );
  const login = z
    .object({ token: z.string(), record: z.object({ id: z.string() }) })
    .parse(
      await call('', '/api/collections/users/auth-with-password', account)
    );
  return {
    container,
    userId: login.record.id,
    request: (path, body) => call(login.token, path, body),
  };
}

/** The agent as `agent.yml` installs it, enrolled as converge does it. The
 * playbook leaves an archive alone that is the pinned one, so this comes from
 * the download cache. It takes only the private address of a hub, so the agent
 * is told that of this one afterwards. */
async function agent({
  container,
  request,
  userId,
}: Watched & { userId: string }) {
  const enrolled = await enrollBeszel(
    {
      node: NODE,
      hub: 'https://hub.fixture.ts.net:8443',
      host: `${NODE}.fixture.ts.net`,
      userId,
    },
    request
  );
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
  const installed = `/usr/local/lib/personal-beszel/${lock.version}`;
  await command(container, `install -d ${installed}`);
  await put(
    container,
    `${installed}/agent.tar.gz`,
    await pinnedBytes(
      `https://github.com/henrygd/beszel/releases/download/v${lock.version}/beszel-agent_linux_${arch}.tar.gz`,
      lock.agents[arch]
    )
  );
  await put(container, '/m/vars.json', {
    beszel_node: NODE,
    beszel_hub_url: enrolled.hubUrl,
    beszel_public_key: enrolled.publicKey,
    beszel_agent_token: enrolled.token,
  });
  await command(
    container,
    `cd /m; ansible-playbook agent.yml --extra-vars @vars.json
    sed -i 's|^HUB_URL=.*|HUB_URL=http://127.0.0.1:8090|' /etc/personal-beszel/agent.env
    systemctl restart beszel-agent`
  );
}

/** The services of its faults, by the tasks the baseline includes. */
async function services(container: string): Promise<void> {
  await must(['docker', 'cp', '-q', 'ansible/ubuntu/.', `${container}:/u`]);
  await put(container, '/u/pull-agent.yml', [
    {
      hosts: 'localhost',
      connection: 'local',
      gather_facts: false,
      vars_files: ['policy.json'],
      vars: {
        development_user: USER,
        development_uid: 1000,
        development_home: `/home/${USER}`,
      },
      tasks: [{ 'ansible.builtin.import_tasks': 'tasks/pull-agent.yml' }],
    },
  ]);
  await command(
    container,
    `install -d /usr/local/lib/personal-fleet
    install -d -o ${USER} -g ${USER} /home/${USER}/.local/share/personal/fleet
    cd /u; ansible-playbook pull-agent.yml`
  );
}

async function watch(): Promise<Watched> {
  scratch = await mkdtemp(join(tmpdir(), 'fleet-fault-box-'));
  const { container } = await createBox('-faults', ['-p', '127.0.0.1::8090']);
  containers.push(container);
  const started = await hub(container);
  await agent(started);
  await services(container);
  // One of the alerts waits for the first sample of the agent.
  await until(
    'the declared alerts',
    async () => (await ensureAlerts(started.request, NODE)).status === 'pass'
  );
  expect(await alerted(started)).toBe(false);
  return started;
}

export async function discardFaultBox(): Promise<void> {
  await watched?.catch(() => undefined);
  if (containers.length > 0)
    await runCommand(['docker', 'rm', '-f', '-v', ...containers]);
  if (scratch) await rm(scratch, { recursive: true, force: true });
}

/** Whether the hub's alert on failed services is on. */
async function alerted({ request }: Watched): Promise<boolean> {
  const { items } = z
    .object({ items: z.tuple([z.object({ triggered: z.boolean() })]) })
    .parse(
      await request(
        `/api/collections/alerts/records?filter=${encodeURIComponent('name="SystemdFailed"')}`
      )
    );
  return items[0].triggered;
}

/** Records what a converge found, then does what the timers and the agent do
 * by themselves some minutes later. */
async function converged(check: Check): Promise<void> {
  const { container } = await watched!;
  await recordFaults(scratch, [check], 0, new Date());
  const record = `/home/${USER}/${RECORDED}/faults.json`;
  await must([
    'docker',
    'cp',
    '-q',
    join(scratch, RECORDED, 'faults.json'),
    `${container}:${record}`,
  ]);
  await command(
    container,
    `chown ${USER}: ${record}
    for timer in $(systemctl list-units --type timer --plain --no-legend 'homelab-fault@*' | cut -d ' ' -f 1); do
      systemctl start "\${timer%.timer}.service" || :
    done
    systemctl restart beszel-agent`
  );
}

Given(
  'a worker that the monitoring hub watches with the declared alerts',
  async () => {
    watched ??= watch();
    await watched;
  }
);

When(
  /^a converge of that worker (?:found|finds) "([^"]+)" with "([^"]+)"$/,
  (_world, code: string, id: string) =>
    converged({ id, status: 'warn', summary: `${code} (what it measured)` })
);

When(
  'a converge of that worker finds nothing with {string}',
  (_world, id: string) =>
    converged({ id, status: 'pass', summary: 'Nothing is wrong.' })
);

Then(
  /^the hub (no longer )?alerts on a failed service of the worker$/,
  async (_world, over?: string) => {
    const now = await watched!;
    await until(
      `the hub to ${over ? 'end' : 'raise'} its alert`,
      async () => (await alerted(now)) === !over
    );
  }
);

Then(
  'the only one it shows as failed is {string}',
  async (world, service: string) => {
    const { container, request } = await watched!;
    const { items } = z
      .object({
        items: z.array(z.object({ name: z.string(), state: z.number() })),
      })
      .parse(
        await request('/api/collections/systemd_services/records?perPage=100')
      );
    expect(
      items.filter(({ state }) => state === FAILED).map(({ name }) => name)
    ).toEqual([service]);
    world.output = await command(
      container,
      `journalctl -q -o cat -u ${service}.service`
    );
  }
);

Then('that service logged {string}', (world, line: string) => {
  expect(world.output.split('\n')).toContain(line);
});
