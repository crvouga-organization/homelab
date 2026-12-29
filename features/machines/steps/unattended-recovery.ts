import { expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';
import {
  kernelCheck,
  unattendedRecoveryCheck,
} from '../../../src/unattended-recovery';
import { mountsCheck } from '../../../src/worker-mounts';
import type { DataTable } from '../../support/gherkin';
import { machines, temporary, type MachinesWorld } from './world';

const { Given, When, Then } = machines;

interface WatchdogFixture {
  dir: string;
  stateFile: string;
  logFile: string;
  uptimeFile: string;
  rebootsFile: string;
  now: number;
  backendState: string;
  online: boolean;
  route: string;
  answers: boolean;
  said: string;
  inContainer: boolean;
  actions: string[];
  /** What the watchdog told nftables. */
  rules: string;
}

const fixtures = new WeakMap<MachinesWorld, WatchdogFixture>();

async function ensureFixture(world: MachinesWorld): Promise<WatchdogFixture> {
  const existing = fixtures.get(world);
  if (existing) return existing;
  const dir = await temporary(world, 'homelab-conn-watchdog-');
  const fixture: WatchdogFixture = {
    dir,
    stateFile: join(dir, 'state.json'),
    logFile: join(dir, 'actions.log'),
    uptimeFile: join(dir, 'uptime'),
    rebootsFile: join(dir, 'reboots.json'),
    now: 1_700_000_000,
    backendState: 'Running',
    online: true,
    route: 'default via 192.0.2.1 dev eth0',
    answers: true,
    said: '',
    inContainer: false,
    actions: [],
    rules: '',
  };
  fixtures.set(world, fixture);
  return fixture;
}

When('the unattended recovery of the worker is checked', async (world) => {
  world.checks = [await unattendedRecoveryCheck(world.commands.run)];
});

When('the kernel of the worker is checked', async (world) => {
  world.checks = [await kernelCheck(world.commands.run)];
});

When('the mounts of the worker are checked', async (world) => {
  world.checks = [await mountsCheck(world.commands.run)];
});

interface WrittenFile {
  dest: string;
  content: string;
}

const units = new WeakMap<MachinesWorld, WrittenFile[]>();

/** The files a task list writes with their text in place, alone or in a loop. */
function filesOf(tasks: string): WrittenFile[] {
  const path = resolve(import.meta.dir, '../../../ansible/ubuntu/tasks', tasks);
  const text = readFileSync(path, 'utf8')
    .replaceAll('{{ development_uid }}', '{uid}')
    .replaceAll('{{ development_home }}', '~');
  const list = parse(text) as {
    loop?: unknown;
    'ansible.builtin.copy'?: Partial<WrittenFile>;
  }[];
  return list
    .flatMap(({ loop, 'ansible.builtin.copy': copy }) =>
      copy && Array.isArray(loop) ? (loop as Partial<WrittenFile>[]) : [copy]
    )
    .filter((file): file is WrittenFile =>
      Boolean(file?.dest?.startsWith('/etc/systemd/') && file.content)
    );
}

Given('the units converge writes on a worker', (world) => {
  units.set(world, ['resources.yml', 'pull-agent.yml'].flatMap(filesOf));
});

const USER_SERVICES = 'user@{uid}.service';

/** The values of one setting in the unit whose path ends with `name`, or in
 * its drop-in. */
function setting(world: MachinesWorld, name: string, key: string): string[] {
  const unit = units.get(world)?.find(({ dest }) => dest.includes(`/${name}`));
  if (!unit) throw new Error(`converge writes no ${name}`);
  return unit.content
    .split('\n')
    .filter((line) => line.startsWith(`${key}=`))
    .flatMap((line) => line.slice(key.length + 1).split(' '));
}

Then(
  'what runs for the user starts once these are mounted:',
  (world, table: DataTable) => {
    const needed = setting(world, USER_SERVICES, 'RequiresMountsFor');
    expect(needed).toEqual([...table.list()]);
  }
);

Then(
  '{string} starts a service that needs what runs for the user',
  (world, timer: string) => {
    expect(setting(world, timer, 'OnUnitActiveSec')).not.toEqual([]);
    const service = timer.replace(/\.timer$/, '.service');
    expect(setting(world, service, 'Requires')).toContain(USER_SERVICES);
    expect(setting(world, service, 'After')).toContain(USER_SERVICES);
  }
);

Then(
  'the summary of the check contains {string}',
  (world, expected: string) => {
    expect(world.check?.summary).toContain(expected);
  }
);

Given(
  'a connectivity watchdog state from {int} minutes ago',
  async (world, minutesAgo: number) => {
    const f = await ensureFixture(world);
    await writeFile(
      f.stateFile,
      JSON.stringify({
        firstOfflineAt: f.now - minutesAgo * 60,
        lastRestartAt: null,
      })
    );
  }
);

Given(
  'Tailscale reports BackendState {string} and Online {word}',
  async (world, backendState: string, onlineWord: string) => {
    const f = await ensureFixture(world);
    f.backendState = backendState;
    f.online = onlineWord === 'true';
  }
);

Given('the worker has no default route', async (world) => {
  const f = await ensureFixture(world);
  f.route = '';
});

Given(
  'the default route of the worker is {string}',
  async (world, flag: string) => {
    const f = await ensureFixture(world);
    f.route = `default via 192.0.2.1 dev eth0 ${flag}`;
  }
);

Given('Tailscale does not answer', async (world) => {
  const f = await ensureFixture(world);
  f.answers = false;
});

Given(
  'the connectivity watchdog rebooted the worker {int} times in a row',
  async (world, reboots: number) => {
    const f = await ensureFixture(world);
    if (reboots > 0)
      await writeFile(f.rebootsFile, JSON.stringify({ reboots }));
  }
);

Given(
  'the count of reboots of the connectivity watchdog is unreadable',
  async (world) => {
    const f = await ensureFixture(world);
    await writeFile(f.rebootsFile, '{"reboots": "many"');
  }
);

Given('the worker runs inside a container', async (world) => {
  const f = await ensureFixture(world);
  f.inContainer = true;
});

async function writeScript(
  dir: string,
  name: string,
  body: string
): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
  return path;
}

When(
  'the connectivity watchdog runs with uptime {int} minutes',
  async (world, uptimeMinutes: number) => {
    const f = await ensureFixture(world);
    await writeFile(f.uptimeFile, `${uptimeMinutes * 60}.00 0.00\n`);
    const packageLock = join(f.dir, 'lock-frontend');
    await writeFile(packageLock, '');
    const tailscalePayload = JSON.stringify({
      BackendState: f.backendState,
      Self: { Online: f.online },
    });
    const tsCmd = await writeScript(
      f.dir,
      'tailscale-status.sh',
      f.answers ? `printf '%s' '${tailscalePayload}'` : 'exit 1'
    );
    const systemctlCmd = await writeScript(
      f.dir,
      'systemctl.sh',
      `if [ "$1" = "is-enabled" ] && [ "$2" = "NetworkManager.service" ]; then exit 0; fi
if [ "$1" = "restart" ]; then echo "restart:$2" >> "${f.logFile}"; exit 0; fi
exit 1`
    );
    const ipCmd = await writeScript(
      f.dir,
      'ip.sh',
      f.route ? `echo "${f.route}"` : 'exit 0'
    );
    const virtCmd = await writeScript(
      f.dir,
      'detect-virt.sh',
      f.inContainer ? 'echo docker; exit 0' : 'echo none; exit 1'
    );
    const rebootCmd = await writeScript(
      f.dir,
      'reboot.sh',
      `echo "reboot" >> "${f.logFile}"`
    );
    const rulesFile = join(f.dir, 'rules.nft');
    const nftCmd = await writeScript(
      f.dir,
      'nft.sh',
      `[ "$*" = "-f -" ] && cat >> "${rulesFile}"`
    );
    const script = join(
      import.meta.dir,
      '../../../ansible/ubuntu/connectivity-watchdog.py'
    );
    const proc = Bun.spawnSync(
      [
        '/usr/bin/python3',
        '-I',
        '-B',
        script,
        '--state',
        f.stateFile,
        '--restart-after-minutes',
        '5',
        '--reboot-after-minutes',
        '30',
        '--reboots',
        f.rebootsFile,
        '--reboot-backoff-max-minutes',
        '1440',
        '--min-uptime-minutes',
        '60',
        '--lan-ssh-minutes',
        '5',
        '--ups-status',
        join(f.dir, 'ups.json'),
        '--ups-silent-minutes',
        '10',
        '--nft',
        nftCmd,
        '--uptime',
        f.uptimeFile,
        '--dpkg-lock',
        packageLock,
        '--now',
        String(f.now),
        '--tailscale-status-command',
        tsCmd,
        '--systemctl',
        systemctlCmd,
        '--ip-command',
        ipCmd,
        '--detect-virt-command',
        virtCmd,
        '--reboot-command',
        rebootCmd,
      ],
      { stdout: 'pipe', stderr: 'pipe' }
    );
    expect(proc.exitCode).toBe(0);
    f.said = proc.stdout.toString();
    f.rules = await readFile(rulesFile, 'utf8').catch(() => '');
    const raw = await readFile(f.logFile, 'utf8').catch(() => '');
    f.actions = raw
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
  }
);

Then('the connectivity watchdog takes no recovery action', (world) => {
  const f = fixtures.get(world);
  expect(f?.actions).toEqual([]);
});

Then('the connectivity watchdog restarts {string}', (world, unit: string) => {
  const f = fixtures.get(world);
  expect(f?.actions).toContain(`restart:${unit}`);
});

Then('the connectivity watchdog does not reboot', (world) => {
  const f = fixtures.get(world);
  expect(f?.actions).not.toContain('reboot');
});

Then('the connectivity watchdog reboots the worker', (world) => {
  const f = fixtures.get(world);
  expect(f?.actions).toContain('reboot');
});

Then(
  'the connectivity watchdog lets these networks reach SSH for {int} seconds:',
  (world, seconds: number, networks: DataTable) => {
    const entries = networks
      .list()
      .map((network) => `${network} timeout ${seconds}s`)
      .join(', ');
    // One transaction, and what an earlier run named does not outlive it.
    expect(fixtures.get(world)?.rules.trim().split('\n')).toEqual([
      'flush set inet personal_fleet lan_ssh',
      `add element inet personal_fleet lan_ssh { ${entries} }`,
    ]);
  }
);

Then('the connectivity watchdog lets no network reach SSH', (world) => {
  expect(fixtures.get(world)?.rules).toBe('');
});

Then('the connectivity watchdog says {string}', (world, text: string) => {
  expect(fixtures.get(world)?.said).toContain(text);
});

Then(
  'the connectivity watchdog counts {int} reboots in a row',
  async (world, reboots: number) => {
    const raw = await readFile(fixtures.get(world)!.rebootsFile, 'utf8').catch(
      () => '{"reboots":0}'
    );
    expect(JSON.parse(raw)).toEqual({ reboots });
  }
);
