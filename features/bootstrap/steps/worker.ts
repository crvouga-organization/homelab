import { expect } from 'bun:test';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { Database } from 'bun:sqlite';
import { dirname, join, resolve } from 'node:path';
import { lockedRunner } from '../../support/ansible';
import { steps, type DataTable } from '../../support/gherkin';
import { part, type BootstrapWorld } from './world';

export const worker = steps<BootstrapWorld>();
const { Given, When, Then } = worker;

const checkout = resolve(import.meta.dir, '../../..');
const MiB = 1024 * 1024;

// ── The T3 archive ───────────────────────────────────────────────────────

interface Member {
  name: string;
  /** The directory the release holds everything in. */
  top?: string;
  content: string;
  /** Permission bits; absent for a link. */
  mode?: number;
}
const archive = part(() => ({
  released: undefined as Member | undefined,
  top: undefined as string | undefined,
  installed: undefined as Member | undefined,
  ran: undefined as SpawnSyncReturns<string> | undefined,
}));
const octal = (mode: number): number => parseInt(String(mode), 8);

/** Builds the archive and the installation the scenario describes in a
 * temporary directory and asks the verifier itself whether they match.
 */
const VERIFY = `
import importlib.util, io, json, os, sys, tarfile, tempfile
from pathlib import Path
spec = importlib.util.spec_from_file_location('verify', sys.argv[1])
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
released, installed = json.loads(sys.argv[2]), json.loads(sys.argv[3])
with tempfile.TemporaryDirectory() as temporary:
    root = Path(temporary)
    archive = root / 'release.tar.gz'
    with tarfile.open(archive, 'w:gz') as target:
        data = released['content'].encode()
        entry = tarfile.TarInfo(released['top'] + '/' + released['name'])
        # Built by another user: never the identity of this installation.
        entry.uid = os.getuid() + 1234
        entry.gid = os.getgid() + 1234
        entry.mode = released['mode']
        entry.size = len(data)
        target.addfile(entry, io.BytesIO(data))
    (root / 'installed').mkdir()
    path = root / 'installed' / installed['name']
    if 'mode' in installed:
        path.write_bytes(installed['content'].encode())
        path.chmod(installed['mode'])
    else:
        (root / 'outside').write_bytes(installed['content'].encode())
        path.symlink_to(root / 'outside')
    print(json.dumps(module.verify(archive, root / 'installed')))`;

Given('a release that holds everything in {string}', (world, top: string) => {
  archive(world).top = top;
});

Given(
  'a release archive, built by another user, that holds {string} with the content {string} and the mode {int}',
  (world, name: string, content: string, mode: number) => {
    archive(world).released = {
      name,
      content,
      mode: octal(mode),
      top: archive(world).top!,
    };
  }
);

Given(
  'an installation that holds {string} with the content {string} and the mode {int}',
  (world, name: string, content: string, mode: number) => {
    archive(world).installed = { name, content, mode: octal(mode) };
  }
);

Given(
  'an installation that holds {string} as a link to a file outside it with the content {string}',
  (world, name: string, content: string) => {
    archive(world).installed = { name, content };
  }
);

When('the installation is verified against the archive', (world) => {
  const { released, installed } = archive(world);
  archive(world).ran = spawnSync(
    'python3',
    [
      '-I',
      '-B',
      '-c',
      VERIFY,
      join(checkout, 'bootstrap/verify-t3-archive.py'),
      JSON.stringify(released),
      JSON.stringify(installed),
    ],
    { encoding: 'utf8', timeout: 10_000 }
  );
});

Then(
  /^the installation (matches|does not match) the archive$/,
  (world, verdict: string) => {
    const ran = archive(world).ran!;
    expect(ran.error).toBeUndefined();
    expect(ran.status).toBe(0);
    expect(JSON.parse(ran.stdout)).toBe(verdict === 'matches');
  }
);

// ── The disk guard ───────────────────────────────────────────────────────

interface Look {
  current: Record<string, number>;
  victim: [string, number] | null;
}
const guard = part((world) => ({
  root: world.directory('disk-guard-'),
  low: undefined as boolean | undefined,
  /** How much each service wrote since the guard last looked, if it did. */
  wrote: undefined as ((service: string) => number) | undefined,
  look: undefined as Look | undefined,
  newService: undefined as string | undefined,
}));

/** The guard's own selection, from its own reading of a cgroup tree. */
const DECIDE = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('guard', sys.argv[1])
guard = importlib.util.module_from_spec(spec); spec.loader.exec_module(guard)
current = guard.leaf_writes(sys.argv[2])
print(json.dumps({'current': current, 'victim': guard.choose_victim(json.loads(sys.argv[3]), current, sys.argv[4] == '1')}))`;

function decide(world: BootstrapWorld, previous: Record<string, number>): Look {
  const { root, low } = guard(world);
  if (low === undefined) throw new Error('Say how full the disk is.');
  const out = Bun.spawnSync([
    'python3',
    '-I',
    '-B',
    '-c',
    DECIDE,
    join(checkout, 'ansible/ubuntu/disk-guard.py'),
    root,
    JSON.stringify(previous),
    low ? '1' : '0',
  ]);
  expect(out.exitCode).toBe(0);
  return JSON.parse(out.stdout.toString()) as Look;
}

Given(
  'these services have written to disk since they started:',
  (world, table: DataTable) => {
    const rows = table.hashes() as { service: string; written: string }[];
    for (const { service, written } of rows) {
      mkdirSync(join(guard(world).root, service), { recursive: true });
      writeFileSync(
        join(guard(world).root, service, 'io.stat'),
        `259:0 rbytes=1 wbytes=${parseInt(written) * MiB} rios=1 wios=1\n`
      );
    }
  }
);

Given(
  "{string} has totals of its own that are not a service's",
  (world, slice: string) => {
    writeFileSync(
      join(guard(world).root, slice, 'io.stat'),
      'parent totals are ignored\n'
    );
  }
);

Given(
  /^the disk (is below its floor of free space|has free space)$/,
  (world, space: string) => {
    guard(world).low = space !== 'has free space';
  }
);

Given(
  /^since the guard last looked, "([^"]*)" wrote (\d+) MiB and every other service (\d+) MiB$/,
  (world, service: string, megabytes: number, others: number) => {
    guard(world).wrote = (path) =>
      (path.endsWith(service) ? Number(megabytes) : Number(others)) * MiB;
  }
);

Given(
  /^since the guard last looked, every service wrote (\d+) MiB$/,
  (world, megabytes: number) => {
    guard(world).wrote = () => Number(megabytes) * MiB;
  }
);

When(/^the guard looks(?: for the first time)?$/, (world) => {
  const { wrote } = guard(world);
  // What the guard recorded last time: each total, less what was written since.
  const previous = wrote
    ? Object.fromEntries(
        Object.entries(decide(world, {}).current)
          .filter(([path]) => !path.endsWith(guard(world).newService ?? '\0'))
          .map(([path, total]) => [path, total - wrote(path)])
      )
    : {};
  guard(world).look = decide(world, previous);
});

Given(
  'the service {string} appeared since the last look',
  (world, service: string) => {
    guard(world).newService = service;
  }
);

Then('no service is chosen', (world) => {
  expect(guard(world).look!.victim).toBeNull();
});

Then(
  '{string} is chosen, having written {int} MiB',
  (world, service: string, megabytes: number) => {
    const { victim } = guard(world).look!;
    expect(victim?.[0]).toEndWith(service);
    expect(victim?.[1]).toBe(megabytes * MiB);
  }
);

// ── The T3 watchdog ──────────────────────────────────────────────────────

const watchdog = part((world) => ({
  directory: world.directory('t3-health-'),
  /** The former upstream server (t3code.service) runs. */
  legacy: false,
  /** The T3 server (t3code-headless.service) runs. */
  server: false,
  locked: false,
  healthy: false,
  running: '',
  installed: '',
  idle: true,
  /** The hours the recovery unit declares a restart is deferred at most. */
  deferral: undefined as number | undefined,
  output: '',
}));
const log = (world: BootstrapWorld): string =>
  join(watchdog(world).directory, 'calls');
const calls = (world: BootstrapWorld): string[] =>
  readFileSync(log(world), 'utf8').split('\n').filter(Boolean);
const marker = (world: BootstrapWorld): string =>
  join(watchdog(world).directory, 'personal-t3-restart-pending');

/** Runs the watchdog with a `systemctl`, `curl`, `sudo` and `python3` that
 * only record how they were called and answer as the scenario says, and a
 * server unit that runs the release the scenario names.
 */
function watch(world: BootstrapWorld, apply = false): number {
  const state = watchdog(world);
  const { directory } = state;
  const stand = (name: string, body: string): void => {
    writeFileSync(
      join(directory, name),
      `#!/bin/sh\necho "${name} $*" >> ${log(world)}\n${body}\n`
    );
    chmodSync(join(directory, name), 0o755);
  };
  const exit = (yes: boolean): number => (yes ? 0 : 3);
  if (!existsSync(log(world))) writeFileSync(log(world), '');
  stand(
    'systemctl',
    [
      'case "$*" in',
      `  *"t3code.service") exit ${exit(state.legacy)};;`,
      `  *"show --property=ExecStart --value t3code-headless.service") echo "{ path=/home/dev/.local/share/personal/tools/t3-${state.installed}-linux-x64/t3 ; argv[]=/home/dev/.local/share/personal/tools/t3-${state.installed}-linux-x64/t3 serve --mode web ; }";;`,
      `  *"start t3code-"*) touch "${directory}/service-started";;`,
      `  *is-active*) test -e "${directory}/service-started" || exit ${exit(state.server)};;`,
      'esac',
    ].join('\n')
  );
  stand(
    'curl',
    state.healthy
      ? `printf '%s' '{"environmentId":"e","serverVersion":"${state.running}"}'`
      : 'exit 28'
  );
  stand('sudo', '');
  stand('flock', `exit ${state.locked ? 1 : 0}`);
  stand('python3', `exit ${state.idle ? 0 : 1}`);
  const ran = Bun.spawnSync(
    [
      '/bin/sh',
      join(checkout, 'ansible/ubuntu/t3-health.sh'),
      ...(apply ? ['--apply'] : []),
    ],
    {
      env: {
        PATH: `${directory}:/usr/bin:/bin`,
        XDG_RUNTIME_DIR: directory,
        HOME: directory,
        ...(state.deferral === undefined
          ? {}
          : { T3_RESTART_MAX_DEFERRAL_HOURS: String(state.deferral) }),
      },
    }
  );
  state.output = ran.stdout.toString();
  return ran.exitCode;
}

Given(
  /^the former upstream T3 server is (running|stopped)$/,
  (world, state: string) => {
    watchdog(world).legacy = state === 'running';
  }
);

Given(/^the T3 server is (running|stopped)$/, (world, state: string) => {
  watchdog(world).server = state === 'running';
});

Given(
  /^T3 (answers|does not answer) its health check$/,
  (world, answer: string) => {
    watchdog(world).healthy = answer === 'answers';
  }
);

Given(
  'T3 answers its health check as release {string}',
  (world, version: string) => {
    watchdog(world).healthy = true;
    watchdog(world).running = version;
  }
);

Given('the installed release is {string}', (world, version: string) => {
  watchdog(world).installed = version;
});

Given(/^T3 runs (no|an) agent turn$/, (world, turn: string) => {
  watchdog(world).idle = turn === 'no';
});

Given('a restart for the staged policy is pending', (world) => {
  writeFileSync(marker(world), '1800000000\n');
});

Given(
  'a restart for the staged policy has been pending for {int} hours',
  (world, hours: number) => {
    writeFileSync(
      marker(world),
      `${Math.floor(Date.now() / 1000) - hours * 3600}\n`
    );
  }
);

Given(
  'the recovery service defers a restart for {int} hours at most',
  (world, hours: number) => {
    watchdog(world).deferral = hours;
  }
);

Given(/^the watchdog has run (\d+) times?$/, (world, times: number) => {
  for (let run = 0; run < Number(times); run++) watch(world);
});

const watchdogLog = (world: BootstrapWorld): string =>
  join(watchdog(world).directory, '.local/state/personal/t3-watchdog.ndjson');

Given(
  'the watchdog restarted T3 for being unresponsive {int} seconds ago',
  (world, seconds: number) => {
    mkdirSync(join(watchdog(world).directory, '.local/state/personal'), {
      recursive: true,
    });
    const when = Math.floor(Date.now() / 1000) - seconds;
    writeFileSync(
      watchdogLog(world),
      `{"t":${when},"event":"restarted","cause":"unresponsive","failures":3,"seconds":2,"status":0}\n`
    );
  }
);

Then('a snapshot of the hung T3 was written', (world) => {
  const hangs = join(
    watchdog(world).directory,
    '.local/state/personal/t3-hangs'
  );
  const [first] = readdirSync(hangs);
  expect(first).toBeDefined();
  expect(existsSync(join(hangs, first!, 'summary'))).toBe(true);
  expect(existsSync(join(hangs, first!, 'pressure'))).toBe(true);
});

Then('the watchdog log records a {string} event', (world, event: string) => {
  expect(readFileSync(watchdogLog(world), 'utf8')).toContain(
    `"event":"${event}"`
  );
});

Then('the watchdog log records no {string} event', (world, event: string) => {
  expect(
    existsSync(watchdogLog(world))
      ? readFileSync(watchdogLog(world), 'utf8')
      : ''
  ).not.toContain(`"event":"${event}"`);
});

Given('another recovery holds the recovery lock', (world) => {
  watchdog(world).locked = true;
});

When('the watchdog runs', (world) => {
  world.exit = watch(world);
});

When('the watchdog runs {int} times', (world, times: number) => {
  for (let run = 0; run < times; run++) world.exit = watch(world);
});

Then('it runs {string}', (world, command: string) => {
  expect(calls(world)).toContain(command);
});

Then('it does not run {string}', (world, command: string) => {
  expect(calls(world)).not.toContain(command);
});

Then(
  'it runs {string} before {string}',
  (world, first: string, second: string) => {
    const ran = calls(world);
    expect(ran).toContain(first);
    expect(ran.indexOf(first)).toBeLessThan(ran.indexOf(second));
  }
);

Then('it ran {string} {int} times', (world, command: string, times: number) => {
  expect(calls(world).filter((line) => line === command)).toHaveLength(times);
});

Then('it says {string}', (world, text: string) => {
  expect(watchdog(world).output).toContain(text);
});

Then(/^the pending restart is (kept|cleared)$/, (world, kept: string) => {
  expect(existsSync(marker(world))).toBe(kept === 'kept');
});

Then('it starts and restarts nothing', (world) => {
  expect(readFileSync(log(world), 'utf8')).not.toMatch(/start|restart/);
});

Then('it has restarted nothing', (world) => {
  expect(readFileSync(log(world), 'utf8')).not.toContain('restart');
});

// ── Whether T3 runs an agent turn ────────────────────────────────────────

const turns = part((world) => ({
  state: join(world.directory('t3-idle-'), 'statev2.sqlite'),
  output: '',
}));

Given(
  'T3 has recorded runs with these statuses:',
  (world, table: DataTable) => {
    const database = new Database(turns(world).state);
    database.run(
      'CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, status TEXT)'
    );
    for (const [index, status] of table.list().entries())
      database.run(
        'INSERT INTO orchestration_v2_projection_runs VALUES (?, ?)',
        [`run-${index}`, status]
      );
    database.close();
  }
);

Given('T3 keeps its state in a database without runs', (world) => {
  new Database(turns(world).state).close();
});

When('T3 is asked whether it runs an agent turn', (world) => {
  const ran = spawnSync(
    'python3',
    [
      '-I',
      '-B',
      join(checkout, 'ansible/ubuntu/t3-idle.py'),
      '--state',
      turns(world).state,
    ],
    { encoding: 'utf8' }
  );
  world.exit = ran.status;
  turns(world).output = ran.stdout;
});

Given('T3 has recorded these runs:', (world, table: DataTable) => {
  const database = new Database(turns(world).state);
  database.run(
    'CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, status TEXT, requested_at TEXT, completed_at TEXT, payload_json TEXT)'
  );
  for (const [index, run] of table.hashes().entries())
    database.run(
      'INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?)',
      [
        `run-${index}`,
        run['status']!,
        run['requested at']!,
        run['completed at'] || null,
        run['what the session holds']!,
      ]
    );
  database.close();
});

When('T3 is asked for its agent activity', (world) => {
  const ran = spawnSync(
    'python3',
    [
      '-I',
      '-B',
      join(checkout, 'ansible/ubuntu/t3-idle.py'),
      '--state',
      turns(world).state,
      '--activity',
    ],
    { encoding: 'utf8' }
  );
  world.exit = ran.status;
  turns(world).output = ran.stdout;
});

Then('the answer is exactly:', (world, text: string) => {
  expect(JSON.parse(turns(world).output)).toEqual(JSON.parse(text));
});

Then('the answer does not say {string}', (world, text: string) => {
  expect(turns(world).output).not.toContain(text);
});

Then('the answer says {string}', (world, text: string) => {
  expect(turns(world).output).toContain(text);
});

const LOW = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('guard', sys.argv[1])
guard = importlib.util.module_from_spec(spec); spec.loader.exec_module(guard)
print(json.dumps(guard.low_paths({'/': int(sys.argv[2])}, {'/': float(sys.argv[3])}, int(sys.argv[4]), float(sys.argv[5]))))`;

When(
  /^the guard measures a filesystem with (\d+) MiB and ([\d.]+)% of its inodes free, against floors of (\d+) MiB and ([\d.]+)% of inodes$/,
  (world, free: string, inodes: string, floor: string, inodeFloor: string) => {
    const out = Bun.spawnSync([
      'python3',
      '-I',
      '-B',
      '-c',
      LOW,
      join(checkout, 'ansible/ubuntu/disk-guard.py'),
      String(Number(free) * MiB),
      inodes,
      String(Number(floor) * MiB),
      inodeFloor,
    ]);
    expect(out.exitCode).toBe(0);
    guard(world).low =
      (JSON.parse(out.stdout.toString()) as string[]).length > 0;
  }
);

Then(/^the filesystem is (above|below) its floors$/, (world, side: string) => {
  expect(guard(world).low).toBe(side === 'below');
});

const pressureGuard = part((world) => ({
  directory: world.directory('pressure-guard-'),
  memoryPsi: 0,
  cpuPsi: 0,
  scopes: [] as string[],
  decisions: 0,
  reaperRequests: 0,
  largest: [] as { scope: string; budgeted: boolean }[],
}));

Given(
  'these scopes hold memory in the worker cgroup tree:',
  (world, table: DataTable) => {
    const state = pressureGuard(world);
    for (const row of table.hashes()) {
      const { scope, memory } = row;
      const path = join(state.directory, scope!);
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, 'memory.current'), memory!);
      writeFileSync(join(path, 'cgroup.kill'), '');
      if (!state.scopes.includes(scope!)) state.scopes.push(scope!);
    }
  }
);

Given('host memory PSI is {int} percent', (world, percent: number) => {
  pressureGuard(world).memoryPsi = percent;
});

Given(
  'the full CPU PSI of the agents is {int} percent',
  (world, percent: number) => {
    pressureGuard(world).cpuPsi = percent;
  }
);

When(
  'the guard samples host I\\/O PSI {string} every {int} seconds with threshold {int}, duration {int} and cooldown {int}',
  (
    world,
    psi: string,
    interval: number,
    threshold: number,
    duration: number,
    cooldown: number
  ) => {
    const state = pressureGuard(world);
    const proc = join(state.directory, 'proc');
    mkdirSync(join(proc, 'pressure'), { recursive: true });
    writeFileSync(
      join(proc, 'pressure/memory'),
      `full avg10=${state.memoryPsi}`
    );
    // What a kernel writes: the host has no full CPU pressure, a group does.
    writeFileSync(
      join(proc, 'pressure/cpu'),
      'some avg10=99.00\nfull avg10=0.00\n'
    );
    writeFileSync(
      join(state.directory, 'agents/cpu.pressure'),
      `some avg10=99.00\nfull avg10=${state.cpuPsi}\n`
    );
    const simulation = `
import runpy, sys, json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
systemctl = patch('subprocess.run').start()
systemctl.return_value.returncode = 0
guard = runpy.run_path(sys.argv[1])['Guard']()
args = SimpleNamespace(**json.loads(sys.argv[2]))
args.proc, args.agent_tree = Path(args.proc), Path(args.agent_tree)
args.app_tree = args.proc.parent
args.marker = args.app_tree / 'active'
for i, psi in enumerate(args.psi):
    second = i * args.interval
    (args.proc / 'pressure/io').write_text(f'full avg10={psi}')
    guard.sample(args,second)
for call in systemctl.call_args_list:
    assert call.args == (['/usr/bin/systemctl', '--no-block', 'start', 'personal-fleet-worktree-reaper.service'],)
`;
    const result = Bun.spawnSync([
      'python3',
      '-I',
      '-B',
      '-c',
      simulation,
      join(checkout, 'ansible/ubuntu/pressure-guard.py'),
      JSON.stringify({
        proc,
        agent_tree: join(state.directory, 'agents'),
        psi: psi.split(',').map(Number),
        interval,
        threshold,
        cpu_threshold: threshold,
        duration,
        cooldown,
      }),
    ]);
    if (result.exitCode !== 0) {
      throw new Error(
        `pressure guard simulation failed: ${result.stderr.toString()}`
      );
    }
    const events = result.stdout
      .toString()
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line) as {
            event: string;
            queued?: boolean;
            scope: string;
            budgeted: boolean;
          }
      );
    state.largest = events.filter((e) => e.event === 'largest_consumer');
    state.decisions = events.filter((e) => e.event === 'agent_pressure').length;
    state.reaperRequests = events.filter(
      (e) => e.event === 'worktree_reaper_request' && e.queued
    ).length;
  }
);

Then(
  'it makes {int} settled-worktree cleanup request(s)',
  (world, count: number) => {
    expect(pressureGuard(world).reaperRequests).toBe(count);
  }
);

Then(
  'it names {string} as the largest consumer {int} time(s), {word} the agent budget',
  (world, scope: string, count: number, side: string) => {
    const { largest } = pressureGuard(world);
    expect(largest.map((event) => event.scope)).toEqual(
      Array<string>(count).fill(scope)
    );
    expect(largest.every((event) => event.budgeted === (side === 'in'))).toBe(
      true
    );
  }
);

Then('it names no largest consumer', (world) => {
  expect(pressureGuard(world).largest).toEqual([]);
});

Then('all workloads survive', (world) => {
  const state = pressureGuard(world);
  expect(state.decisions).toBe(0);
  for (const name of state.scopes)
    expect(
      readFileSync(join(state.directory, name, 'cgroup.kill'), 'utf8')
    ).toBe('');
});

Then('the sustained pressure marker is {word}', (world, status: string) => {
  expect(
    existsSync(join(pressureGuard(world).directory, 'active'))
      ? 'present'
      : 'absent'
  ).toBe(status);
});

const ranking = part((world) => ({
  root: world.directory('job-ranking-'),
  processes: [] as { process: string; score: string }[],
}));
const scoreFile = (world: BootstrapWorld, index: number): string =>
  join(ranking(world).root, 'proc', String(index + 1), 'oom_score_adj');

Given(
  'these processes run in the slice of user work:',
  (world, table: DataTable) => {
    const state = ranking(world);
    state.processes = table.hashes() as typeof state.processes;
    for (const [index, { unit, score }] of table.hashes().entries()) {
      const group = join(state.root, 'user.slice', unit!);
      mkdirSync(group, { recursive: true });
      writeFileSync(join(group, 'cgroup.procs'), `${index + 1}\n`);
      mkdirSync(dirname(scoreFile(world, index)), { recursive: true });
      writeFileSync(scoreFile(world, index), `${score}\n`);
    }
  }
);

When('the pressure guard ranks the jobs on the worker', (world) => {
  const { root } = ranking(world);
  const { resourceSafety } = JSON.parse(
    readFileSync(join(checkout, 'ansible/ubuntu/policy.json'), 'utf8')
  ) as { resourceSafety: { jobOomScoreAdjust: number } };
  const rank = `
import runpy, sys
from pathlib import Path
from types import SimpleNamespace
runpy.run_path(sys.argv[1])['rank_jobs'](SimpleNamespace(
    user_tree=Path(sys.argv[2], 'user.slice'), proc=Path(sys.argv[2], 'proc'),
    job_oom_score_adjust=int(sys.argv[3])))
`;
  const ran = Bun.spawnSync([
    'python3',
    '-I',
    '-B',
    '-c',
    rank,
    join(checkout, 'ansible/ubuntu/pressure-guard.py'),
    root,
    String(resourceSafety.jobOomScoreAdjust),
  ]);
  if (ran.exitCode !== 0) throw new Error(ran.stderr.toString());
});

Then('only these processes have a new score:', (world, table: DataTable) => {
  const changed = ranking(world).processes.flatMap(({ process, score }, i) => {
    const now = readFileSync(scoreFile(world, i), 'utf8').trim();
    return now === score ? [] : [{ process, score: now }];
  });
  expect(changed).toEqual(table.hashes() as typeof changed);
});

// ── Launchers of an earlier release ──────────────────────────────────────

const launcherMigration = part((world) => ({
  home: world.directory('legacy-launchers-'),
}));
const legacyLauncher = (world: BootstrapWorld): string =>
  join(
    launcherMigration(world).home,
    '.local/share/personal/fleet/agent-commands'
  );

Given('the old launcher path is missing', () => {});
Given(
  'the old launcher path is a symlink to {string}',
  (world, target: string) => {
    const path = legacyLauncher(world);
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(target, path);
  }
);
Given(
  'the old launcher path is a file containing {string}',
  (world, content: string) => {
    const path = legacyLauncher(world);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
);

When('worker launcher cleanup runs twice', async (world) => {
  const { home } = launcherMigration(world);
  await cleanupTwice(home, 'retire-agent-launchers.yml', {
    development_home: home,
  });
});

async function cleanupTwice(
  home: string,
  task: string,
  vars: Record<string, unknown>
) {
  const playbook = join(home, 'migration.yml');
  writeFileSync(
    playbook,
    JSON.stringify([
      {
        name: 'Retire an installation in the disposable worker home',
        hosts: 'localhost',
        connection: 'local',
        gather_facts: false,
        vars,
        tasks: [
          {
            'ansible.builtin.import_tasks': join(
              checkout,
              'ansible/ubuntu/tasks',
              task
            ),
          },
        ],
      },
    ])
  );
  const run = lockedRunner(home);
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await run(['ansible-playbook', playbook], {
      timeoutMs: 40_000,
    });
    if (!result.ok)
      throw new Error([result.reason, result.stdout, result.stderr].join('\n'));
    if (attempt === 1) expect(result.stdout).toContain('changed=0');
  }
}

Then('the old launcher path remains missing', (world) => {
  expect(
    lstatSync(legacyLauncher(world), { throwIfNoEntry: false })
  ).toBeUndefined();
});
Then(
  'the old launcher path remains a symlink to {string}',
  (world, target: string) => {
    expect(readlinkSync(legacyLauncher(world))).toBe(target);
  }
);
Then(
  'the old launcher path remains a file containing {string}',
  (world, content: string) => {
    expect(readFileSync(legacyLauncher(world), 'utf8')).toBe(content);
  }
);

const browserMigration = part((world) => ({
  home: world.directory('browser-builds-'),
}));

Given('the worker holds these browser builds:', (world, table: DataTable) => {
  const { home } = browserMigration(world);
  for (const { version, marker } of table.hashes()) {
    const path = join(home, 'browser', version!);
    mkdirSync(path, { recursive: true });
    if (marker) writeFileSync(join(path, '.homelab-owned'), marker + '\n');
  }
});

When('browser cleanup runs twice', async (world) => {
  const { home } = browserMigration(world);
  await cleanupTwice(home, 'browser-off.yml', {
    browser: { root: join(home, 'browser') },
  });
});

Then('the remaining browser builds are:', (world, table: DataTable) => {
  const { home } = browserMigration(world);
  expect(readdirSync(join(home, 'browser')).sort()).toEqual(
    table.list().sort()
  );
});
