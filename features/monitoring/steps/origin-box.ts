import { expect } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentBox, applied, must, on } from './agent-box';
import { monitoring, type MonitoringWorld } from './world';

const { Given, When, Then } = monitoring;

const EDGE = '/fleet-inference/inference/edge';
const USER = 'ubuntu';
const UNIT = 'homelab-inference-tunnel.service';
const TUNNEL = `/etc/systemd/system/${UNIT}`;
const TOKEN = '/etc/homelab-inference/tunnel-token';
/** On a worker the units of the T3 server have made this directory. */
const UNITS = `/home/${USER}/.config/systemd/user`;
const ORIGIN = `${UNITS}/homelab-inference-origin.service`;

/** The playbooks where a worker's checkout holds them, and the user manager
 * the origin runs in. */
async function prepare(): Promise<string> {
  const created = await agentBox();
  created.origin ??= (async () => {
    const { container } = created;
    await must([
      'docker',
      'exec',
      container,
      'sh',
      '-c',
      `mkdir /fleet-inference && loginctl enable-linger ${USER} && setpriv --reuid ${USER} --regid ${USER} --clear-groups mkdir -p ${UNITS} && for wait in $(seq 60); do test -S /run/user/1000/bus && exit; sleep 0.5; done; exit 1`,
    ]);
    for (const directory of ['inference', 'ubuntu'])
      await must([
        'docker',
        'cp',
        `ansible/${directory}`,
        `${container}:/fleet-inference/`,
      ]);
  })();
  await created.origin;
  return created.container;
}

/** Runs a playbook with the variables converge gives it, in a file. */
async function play(
  world: MonitoringWorld,
  playbook: string,
  variables: object
): Promise<void> {
  const container = await prepare();
  const scratch = await mkdtemp(join(tmpdir(), 'fleet-origin-box-'));
  try {
    const file = join(scratch, 'vars.json');
    await writeFile(file, JSON.stringify(variables));
    await must(['docker', 'cp', file, `${container}:${EDGE}/vars.json`]);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  applied(
    world,
    await on(
      container,
      `cd ${EDGE} && ANSIBLE_NOCOLOR=1 ansible-playbook ${playbook} --extra-vars @vars.json`
    )
  );
}

const converge = (world: MonitoringWorld, tunnelled: boolean) =>
  play(world, 'origins.yml', {
    edge_id: 'worker-one',
    edge_user: USER,
    edge_node: { backend: 'cpu', reserveMiB: 0, budgetMiB: 512, models: [] },
    edge_catalog: {},
    edge_tunnel: tunnelled,
    edge_origin_token: 'disposable-fixture-origin-token-of-this-box',
    ...(tunnelled ? { edge_tunnel_token: 'never-issued' } : {}),
  });

/** What a command on the machine answers, or that it failed. */
async function answers(world: MonitoringWorld, command: string) {
  const { ok, stdout } = await on(world.box, command);
  return ok ? stdout.trim() : 'failed';
}

/** How many processes were started with this text. Its first letter goes in
 * brackets, so that this look does not find itself. */
const processes = (world: MonitoringWorld, text: string) =>
  answers(
    world,
    `grep -sla '[${text[0]}]${text.slice(1)}' /proc/[0-9]*/cmdline | wc -l`
  );
const SERVING = 'inference-edge/origin.py';

Given(
  'its inference origin was converged behind the public gateway, with a tunnel',
  async (world) => {
    await converge(world, true);
    expect(
      await answers(
        world,
        `test -s ${TUNNEL} && test -s ${TOKEN} && systemctl is-enabled ${UNIT}`
      )
    ).toBe('enabled');
    expect(await processes(world, SERVING)).toBe('1');
  }
);

Given('its inference origin was converged as private', (world) =>
  converge(world, false)
);

When('its inference origin is converged as private', (world) =>
  converge(world, false)
);

When('its inference origin is retired', (world) =>
  play(world, 'origins-retire.yml', { edge_user: USER })
);

Then(
  /^the machine has no tunnel(, no unit for one and no token| and no unit for one)$/,
  async (world, without: string) => {
    expect(
      await answers(world, `systemctl show -p LoadState --value ${UNIT}`)
    ).toBe('not-found');
    expect(await processes(world, 'homelab-inference-cloudflared')).toBe('0');
    if (without.includes('token'))
      expect(await answers(world, `test -e ${TOKEN}`)).toBe('failed');
  }
);

Then('its origin refuses a request without a token', async (world) => {
  expect(
    await answers(
      world,
      `python3 -c 'import http.client as h; c = h.HTTPConnection("127.0.0.1", 11436, timeout=5); c.request("GET", "/status"); print(c.getresponse().status)'`
    )
  ).toBe('401');
});

Then('the machine has no origin', async (world) => {
  expect(await answers(world, `test -e ${ORIGIN}`)).toBe('failed');
  expect(await processes(world, SERVING)).toBe('0');
});
