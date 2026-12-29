import { expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { steps } from '../../support/gherkin';
import { part, type BootstrapWorld } from './world';

const root = resolve(import.meta.dir, '../../..');
const script = join(root, 'ansible/ubuntu/idle-reboot.py');
const probe = join(root, 'ansible/ubuntu/t3-idle.py');
/** The processes the unit of a worker tells the script to wait for. */
const busyProcesses =
  readFileSync(join(root, 'ansible/ubuntu/tasks/updates.yml'), 'utf8').match(
    /--busy-process \S+/g
  ) ?? [];

/** One worker, as the script sees it: the files it reads and a stand-in for
 * the reboot command, which leaves a marker instead of rebooting the machine
 * the scenario runs on.
 */
const worker = part((world) => {
  const directory = world.directory('idle-reboot-');
  const reboot = join(directory, 'reboot');
  const rebooted = join(directory, 'rebooted');
  writeFileSync(reboot, `#!/bin/sh\ntouch '${rebooted}'\n`);
  chmodSync(reboot, 0o755);
  // One process that ended while the script looks, and what is no process.
  mkdirSync(join(directory, 'proc/77'), { recursive: true });
  mkdirSync(join(directory, 'proc/sys'));
  return {
    directory,
    reboot,
    rebooted,
    required: join(directory, 'reboot-required'),
    hardware: join(directory, 'hardware-reboot'),
    since: join(directory, 'since'),
    whileBusy: false,
    uptime: join(directory, 'uptime'),
    lock: join(directory, 'lock-frontend'),
    operationLock: join(directory, 'remote-operation.lock'),
    proc: join(directory, 'proc'),
    state: join(directory, 'statev2.sqlite'),
    database: undefined as Database | undefined,
    said: '',
  };
});

export const idleReboot = steps<BootstrapWorld>();
const { Given, When, Then } = idleReboot;

Given('the worker needs a reboot to finish an update', (world) => {
  writeFileSync(worker(world).required, '*** System restart required ***\n');
});

Given(
  'the worker has needed a reboot for {int} days',
  (world, days: number) => {
    const { required, since } = worker(world);
    const when = Date.now() / 1000 - days * 86_400 - 60;
    writeFileSync(required, '*** System restart required ***\n');
    utimesSync(required, when, when);
    // The idle reboot saw it then, as it looks every 15 minutes.
    writeFileSync(since, '');
    utimesSync(since, when, when);
  }
);

Given('another update asked for the same reboot just now', (world) => {
  writeFileSync(worker(world).required, '*** System restart required ***\n');
});

Given('no reboot is pending any more', (world) => {
  rmSync(worker(world).required);
});

Given(
  'a missing GPU asked for a reboot {int} days ago',
  (world, days: number) => {
    const { hardware } = worker(world);
    const when = Date.now() / 1000 - days * 86_400;
    writeFileSync(hardware, 'gpu\n');
    utimesSync(hardware, when, when);
  }
);

Given('the fleet lets an overdue worker reboot while busy', (world) => {
  worker(world).whileBusy = true;
});

Given('the worker has been up for {int} minutes', (world, minutes: number) => {
  writeFileSync(worker(world).uptime, `${minutes * 60}.00 1000.00\n`);
});

Given('T3 keeps its runs in a database', (world) => {
  const state = worker(world);
  state.database = new Database(state.state);
  state.database.run(
    'CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, status TEXT, requested_at TEXT, completed_at TEXT)'
  );
});

Given("T3's database holds no table of runs", (world) => {
  new Database(worker(world).state).close();
});

Given(
  /^T3 recorded an agent turn that (completed|is still running) (\d+) minutes ago$/,
  (world, how: string, minutes: string) => {
    const { database } = worker(world);
    if (!database) throw new Error('The scenario gives T3 no database.');
    const began = new Date(Date.now() - Number(minutes) * 60_000).toISOString();
    database.run(
      'INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?)',
      [
        'run-1',
        how === 'completed' ? 'completed' : 'running',
        began,
        how === 'completed' ? began : null,
      ]
    );
  }
);

/** Something holds the package lock for as long as the scenario lasts. */
Given('the package manager is busy', async (world) => {
  const { lock } = worker(world);
  const holder = Bun.spawn(
    [
      'python3',
      '-I',
      '-c',
      "import fcntl, sys, time\nh = open(sys.argv[1], 'a')\nfcntl.lockf(h, fcntl.LOCK_EX)\nprint('held', flush=True)\ntime.sleep(60)",
      lock,
    ],
    { stdout: 'pipe' }
  );
  world.defer(() => holder.kill());
  const reader = holder.stdout.getReader();
  const first = await reader.read();
  expect(new TextDecoder().decode(first.value)).toContain('held');
});

Given('a fleet operation holds its lock', async (world) => {
  const { operationLock } = worker(world);
  const holder = Bun.spawn(
    [
      'python3',
      '-I',
      '-c',
      "import fcntl, sys, time\nh = open(sys.argv[1], 'a')\nfcntl.flock(h, fcntl.LOCK_EX)\nprint('held', flush=True)\ntime.sleep(60)",
      operationLock,
    ],
    { stdout: 'pipe' }
  );
  world.defer(() => holder.kill());
  const reader = holder.stdout.getReader();
  const first = await reader.read();
  expect(new TextDecoder().decode(first.value)).toContain('held');
});

Given(
  /^a GitHub runner (waits for a job|runs a job)$/,
  (world, what: string) => {
    const processes = ['bash', 'Runner.Listener'];
    if (what === 'runs a job') processes.push('Runner.Worker');
    for (const [index, name] of processes.entries()) {
      const process = join(worker(world).proc, String(100 + index));
      mkdirSync(process);
      writeFileSync(join(process, 'comm'), `${name}\n`);
    }
  }
);

When(
  /^the idle reboot runs, wanting (\d+) minutes of uptime and (\d+) minutes without an agent turn$/,
  (world, uptime: string, quiet: string) => {
    const state = worker(world);
    if (state.database) state.database.close();
    const ran = Bun.spawnSync(
      [
        'python3',
        '-I',
        '-B',
        script,
        '--t3-idle',
        probe,
        '--state',
        state.state,
        '--idle-minutes',
        quiet,
        '--min-uptime-minutes',
        uptime,
        '--since',
        state.since,
        '--deadline-days',
        '7',
        ...(state.whileBusy ? ['--reboot-while-busy'] : []),
        '--reboot-required',
        state.required,
        '--hardware-request',
        state.hardware,
        '--uptime',
        state.uptime,
        '--dpkg-lock',
        state.lock,
        '--operation-lock',
        state.operationLock,
        ...busyProcesses.flatMap((option) => option.split(' ')),
        '--proc',
        state.proc,
        '--reboot-command',
        state.reboot,
      ],
      { stdout: 'pipe', stderr: 'pipe' }
    );
    world.exit = ran.exitCode;
    state.said = ran.stdout.toString();
  }
);

Then('the worker reboots', (world) => {
  expect(existsSync(worker(world).rebooted)).toBe(true);
});

Then('when the reboot became required is forgotten', (world) => {
  expect(existsSync(worker(world).since)).toBe(false);
});

Then('the worker is not rebooted', (world) => {
  expect(existsSync(worker(world).rebooted)).toBe(false);
});

Then('the idle reboot says {string}', (world, text: string) => {
  expect(worker(world).said).toContain(text);
});
