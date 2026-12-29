import { expect } from 'bun:test';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import {
  dockerChecks,
  globalConfigCheck,
  harnessHandoffChecks,
  miseCheck,
  silentTools,
  toolChecks,
  worktreeTrustCheck,
  type Check,
  type Runner,
} from '../../../bootstrap/doctor';
import {
  AGENT_WORKTREE_ROOTS,
  assertManagedConfig,
  publishGlobalConfig,
  withTrustedPaths,
} from '../../../bootstrap/global-config';
import { beginInstall, finishInstall } from '../../../bootstrap/durable';
import { redoInterrupted, repairTools, run } from '../../../bootstrap/setup';
import { installWorkerPackages } from '../../../bootstrap/worker-packages';
import { steps, type DataTable } from '../../support/gherkin';
import { lines, part, type BootstrapWorld } from './world';

export const toolchain = steps<BootstrapWorld>();
const { Given, When, Then } = toolchain;

const checkout = resolve(import.meta.dir, '../../..');
const tracked = (path: string): string =>
  readFileSync(join(checkout, path), 'utf8');
const quoted = (text: string): string[] =>
  [...text.matchAll(/"([^"]*)"/g)].map((match) => match[1]!);

// ── The global mise configuration ────────────────────────────────────────

const published = part((world) => {
  const root = world.directory('toolchain-');
  return {
    source: join(root, 'source'),
    target: join(root, 'global'),
    touched: [] as { path: string; seconds: number }[],
    project: '',
    result: undefined as string | undefined,
    opened: undefined as { descriptor: number; text: string } | undefined,
  };
});
const write = (path: string, text: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const publishedFile = (world: BootstrapWorld, name: string): string =>
  join(published(world).target, name);
const settings = (world: BootstrapWorld): Record<string, unknown> =>
  (
    Bun.TOML.parse(
      readFileSync(publishedFile(world, 'config.toml'), 'utf8')
    ) as {
      settings: Record<string, unknown>;
    }
  ).settings;

Given(
  'a toolchain whose {string} reads:',
  (world, name: string, text: string) => {
    write(join(published(world).source, name), lines(text));
  }
);

Given(
  "the toolchain's {string} holds {string}",
  (world, name: string, text: string) => {
    write(join(published(world).source, name), text);
  }
);

Given(/^the global configuration has been published(?: again)?$/, (world) => {
  publishGlobalConfig(published(world).target, published(world).source);
});

Given(
  'these published files were last written at the second {int}:',
  (world, seconds: number, table: DataTable) => {
    for (const name of table.list()) {
      const path = publishedFile(world, name);
      utimesSync(path, seconds, seconds);
      published(world).touched.push({ path, seconds });
    }
  }
);

Given(
  'the published {string} has since been replaced with:',
  (world, name: string, text: string) => {
    writeFileSync(publishedFile(world, name), lines(text));
  }
);

Given(
  '{string} has been added to the trusted paths of the published configuration',
  (world, path: string) => {
    const config = publishedFile(world, 'config.toml');
    writeFileSync(
      config,
      readFileSync(config, 'utf8').replace(
        /trusted_config_paths = \[/,
        `trusted_config_paths = [${JSON.stringify(path)}, `
      )
    );
  }
);

Given(
  'a local mise override {string} that holds {string}',
  (world, name: string, text: string) => {
    write(publishedFile(world, `conf.d/${name}`), text);
  }
);

Given('a global configuration that reads:', (world, text: string) => {
  write(publishedFile(world, 'config.toml'), lines(text));
});

Given('a global configuration that is empty', (world) => {
  write(publishedFile(world, 'config.toml'), '');
});

Given('a program has the published {string} open', (world, name: string) => {
  const path = publishedFile(world, name);
  const descriptor = openSync(path, 'r');
  world.defer(() => closeSync(descriptor));
  published(world).opened = { descriptor, text: readFileSync(path, 'utf8') };
});

Given(
  'the toolchain now pins {string} at {string}',
  (world, name: string, version: string) => {
    write(
      join(published(world).source, 'mise.toml'),
      `[tools]\n${name} = "${version}"\n`
    );
  }
);

Then('that program still reads the whole configuration it opened', (world) => {
  const { descriptor, text } = published(world).opened!;
  expect(text).not.toBe('');
  expect(readFileSync(descriptor, 'utf8')).toBe(text);
});

Then(
  'the published {string} contains {string}',
  (world, name: string, text: string) => {
    expect(readFileSync(publishedFile(world, name), 'utf8')).toContain(text);
  }
);

When(/^the global configuration is published(?: again)?$/, async (world) => {
  await world.attempt(() =>
    publishGlobalConfig(published(world).target, published(world).source)
  );
});

When('the global configuration is checked for its owner', async (world) => {
  await world.attempt(() => assertManagedConfig(published(world).target));
});

Then('none of them was written again', (world) => {
  const { touched } = published(world);
  expect(touched.length).toBeGreaterThan(0);
  for (const { path, seconds } of touched)
    expect(statSync(path).mtimeMs).toBe(seconds * 1000);
});

Then(
  'the published {string} holds {string}',
  (world, name: string, text: string) => {
    expect(readFileSync(publishedFile(world, name), 'utf8')).toBe(text);
  }
);

Then('the published {string} reads:', (world, name: string, text: string) => {
  expect(readFileSync(publishedFile(world, name), 'utf8')).toBe(lines(text));
});

Then(
  'the published configuration trusts exactly the agent worktree roots:',
  (world, table: DataTable) => {
    expect(settings(world)['trusted_config_paths']).toEqual(table.list());
    expect(table.list()).toEqual(AGENT_WORKTREE_ROOTS);
  }
);

Then(
  'the published configuration trusts exactly, in order:',
  (world, table: DataTable) => {
    expect(settings(world)['trusted_config_paths']).toEqual(table.list());
  }
);

Then('the published setting {string} is true', (world, name: string) => {
  expect(settings(world)[name]).toBe(true);
});

Then(
  'the published setting {string} holds exactly {}',
  (world, name: string, value: string) => {
    expect(settings(world)[name]).toEqual(JSON.parse(value));
  }
);

Given('a project configuration that reads:', (world, text: string) => {
  published(world).project = lines(text);
});

When(
  'the trusted path {string} is added to it',
  async (world, path: string) => {
    const state = published(world);
    await world.attempt(() => {
      state.result = withTrustedPaths(state.project, [path]);
    });
  }
);

Then('the project configuration reads:', (world, text: string) => {
  expect(published(world).result).toBe(lines(text));
});

Then(
  'the mise.toml of this repository has no setting {string}',
  (_world, name: string) => {
    const config = Bun.TOML.parse(tracked('mise.toml')) as {
      settings?: Record<string, unknown>;
    };
    expect(config.settings?.[name]).toBeUndefined();
  }
);

// ── Tools that do not run ────────────────────────────────────────────────

const asked = part(() => ({
  pins: {} as Record<string, string>,
  says: {} as Record<string, string>,
  commands: [] as string[][],
}));

Given(
  'the installed tools say this when they are asked for their version:',
  (world, table: DataTable) => {
    for (const { tool, pinned, says } of table.hashes()) {
      asked(world).pins[tool!] = pinned!;
      asked(world).says[tool!] = says!;
    }
  }
);

When('the toolchain looks at its tools', (world) => {
  const { pins, says, commands } = asked(world);
  repairTools(
    pins,
    (tools) =>
      silentTools(tools, ([command]) => ({
        ok: true,
        output: says[command!] ?? '',
      })),
    (command) => commands.push(command)
  );
});

Then('mise installs exactly these again:', (world, table: DataTable) => {
  expect(asked(world).commands[0]).toEqual([
    'mise',
    'install',
    '--locked',
    '--force',
    ...table.list(),
  ]);
});

Then('mise makes its shims again', (world) => {
  expect(asked(world).commands.slice(1)).toEqual([['mise', 'reshim']]);
});

Then('mise is not asked for anything', (world) => {
  expect(asked(world).commands).toEqual([]);
});

// ── Installs that a power cut ended ──────────────────────────────────────

const installs = part((world) => ({
  note: join(world.directory('install-note-'), 'tools', 'installing.json'),
  /** The run of the machine, while it is another one than this test's. */
  boot: undefined as string | undefined,
  /** Each tool, and when it was last installed. */
  at: {} as Record<string, number>,
  again: [] as string[],
}));

/** What a bootstrap does before it installs anything new. */
function nextBootstrap(world: BootstrapWorld): void {
  const state = installs(world);
  state.again = [];
  redoInterrupted(Object.keys(state.at), state.note, {
    begin: (note) => beginInstall(note, state.boot),
    finish: (note) =>
      finishInstall(note, () => expect(existsSync(note)).toBe(true)),
    installedAt: (tool) => state.at[tool]!,
    command: ([command, ...rest]) => {
      expect([command, ...rest.slice(0, 3)]).toEqual([
        'mise',
        'install',
        '--locked',
        '--force',
      ]);
      state.again = rest.slice(3);
      for (const tool of state.again) state.at[tool] = Date.now();
    },
  });
}

Given(
  '{string} was installed, then a bootstrap began and installed {string}',
  (world, before: string, after: string) => {
    const { at } = installs(world);
    at[before] = Date.now() - 1000;
    nextBootstrap(world);
    at[after] = Date.now();
  }
);

Given(
  /^that bootstrap (was cut off by a power cut|failed|was done before a power cut)$/,
  (world, ended: string) => {
    const state = installs(world);
    if (ended.startsWith('was done'))
      finishInstall(state.note, () => undefined);
    if (ended !== 'failed') state.boot = 'the next one';
  }
);

Given('the next bootstrap installed that again, but failed later', (world) => {
  nextBootstrap(world);
  expect(installs(world).again).not.toEqual([]);
});

Given('the note of that bootstrap is empty', (world) => {
  writeFileSync(installs(world).note, '');
});

When('the next bootstrap begins to install', nextBootstrap);

Then(/^mise first installs again: (.+)$/, (world, tools: string) => {
  expect(installs(world).again).toEqual(
    tools === 'nothing' ? [] : tools.split(', ')
  );
});

// ── A worker's packages ──────────────────────────────────────────────────

const ownCache = part((world) => {
  const home = world.directory('worker-packages-');
  return { home, bin: join(home, 'bin'), used: join(home, 'used') };
});

Given(
  'a mise that gives every command the package cache {string}',
  (world, cache: string) => {
    const { home, bin, used } = ownCache(world);
    // As `[env]` of mise.toml does, whatever the caller's environment says.
    write(
      join(bin, 'mise'),
      `#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done; shift\nBUN_INSTALL_CACHE_DIR='${join(home, cache)}' exec "$@"\n`
    );
    write(
      join(bin, 'bun'),
      `#!/bin/sh\nprintf %s "$BUN_INSTALL_CACHE_DIR" > '${used}'\n`
    );
    for (const name of ['mise', 'bun']) chmodSync(join(bin, name), 0o755);
  }
);

When('a worker installs its packages through it', (world) => {
  const { home, bin } = ownCache(world);
  const [command, ...rest] = installWorkerPackages(home);
  const result = Bun.spawnSync([join(bin, command!), ...rest], {
    env: { PATH: `${bin}:/usr/bin:/bin` },
  });
  expect(result.exitCode).toBe(0);
});

Then('bun used the package cache {string}', (world, cache: string) => {
  const { home, used } = ownCache(world);
  expect(readFileSync(used, 'utf8')).toBe(join(home, cache));
});

// ── The lock ─────────────────────────────────────────────────────────────

type Pin = string | { version: string; lazy?: boolean; os?: string[] };
interface Config {
  settings: { lockfile_platforms: string[] };
  tools: Record<string, Pin>;
}
interface Locked {
  name: string;
  version: string;
  /** The operating systems the tool is restricted to, if any. */
  os: string[] | undefined;
  row: Record<string, unknown> | undefined;
}
const lock = part(() => ({
  config: undefined as Config | undefined,
  base: [] as Locked[],
}));
const graphs = (world: BootstrapWorld): { path: string; digest: string }[] =>
  lock(world).base.flatMap(({ row }) =>
    row?.['aube'] ? [row['aube'] as { path: string; digest: string }] : []
  );

When('every tool mise.toml pins is looked up in mise.lock', (world) => {
  const config = Bun.TOML.parse(tracked('mise.toml')) as unknown as Config;
  const locked = Bun.TOML.parse(tracked('mise.lock')) as {
    tools: Record<string, Record<string, unknown>[]>;
  };
  lock(world).config = config;
  lock(world).base = Object.entries(config.tools)
    .filter(([, pin]) => typeof pin === 'string' || !pin.lazy)
    .map(([name, pin]) => {
      const version = typeof pin === 'string' ? pin : pin.version;
      return {
        name,
        version,
        os: typeof pin === 'string' ? undefined : pin.os,
        row: locked.tools[name]?.find((entry) => entry['version'] === version),
      };
    });
});

Then(
  'every tool that is not lazy is locked at the version it is pinned to',
  (world) => {
    expect(lock(world).base.length).toBeGreaterThan(0);
    for (const { name, row } of lock(world).base)
      expect(row, name).toBeDefined();
  }
);

Then(
  'every tool installed from a dependency graph is locked by a {string} digest',
  (world, prefix: string) => {
    expect(graphs(world).length).toBeGreaterThan(0);
    for (const graph of graphs(world)) expect(graph.digest).toStartWith(prefix);
  }
);

Then('the lock of every such graph records {string}', (world, text: string) => {
  for (const graph of graphs(world))
    expect(tracked(join(graph.path, 'aube-lock.yaml'))).toContain(text);
});

Then(
  '{string} is locked by the backend {string}, at a release number',
  (world, name: string, backend: string) => {
    const row = lock(world).base.find((tool) => tool.name === name)?.row;
    expect(row?.['backend']).toBe(backend);
    expect(row?.['version']).toMatch(/^\d+\.\d+\.\d+$/);
  }
);

Then(
  'every other tool carries a {string} checksum for each platform it is installed on',
  (world, prefix: string) => {
    const { config, base } = lock(world);
    let checked = 0;
    for (const { name, os, row } of base) {
      if (row?.['aube'] || name === 'rust') continue;
      for (const platform of config!.settings.lockfile_platforms) {
        // A tool restricted to some operating systems is never installed elsewhere.
        if (os && !os.includes(platform.split('-')[0]!)) continue;
        const artifact = row?.[`platforms.${platform}`] as
          { checksum?: string } | undefined;
        expect(artifact?.checksum, `${name} ${platform}`).toStartWith(prefix);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(0);
  }
);

/** The graph mise keeps for each registry, and the lock file it holds. */
const REGISTRIES = {
  npm: { key: 'aube', file: 'aube-lock.yaml' },
  pypi: { key: 'uv', file: 'uv.lock' },
} as const;
const packages = part(() => ({
  found: [] as {
    name: string;
    registry: keyof typeof REGISTRIES;
    row: Record<string, unknown>;
  }[],
}));

When(
  'the tools mise.lock installs from {string} or {string} are listed',
  (world, first: string, second: string) => {
    const { tools } = Bun.TOML.parse(tracked('mise.lock')) as {
      tools: Record<string, Record<string, unknown>[]>;
    };
    packages(world).found = Object.entries(tools).flatMap(([name, rows]) =>
      rows.flatMap((row) => {
        const registry = String(row['backend']).split(':')[0]!;
        return registry === first || registry === second
          ? [{ name, registry: registry as keyof typeof REGISTRIES, row }]
          : [];
      })
    );
  }
);

Then(
  'each has a dependency graph with a {string} digest, and its files are tracked',
  (world, prefix: string) => {
    const { found } = packages(world);
    expect(new Set(found.map((tool) => tool.registry)).size).toBe(2);
    for (const { name, registry, row } of found) {
      const { key, file } = REGISTRIES[registry];
      const graph = row[key] as { path: string; digest: string } | undefined;
      expect(graph?.digest, name).toStartWith(prefix);
      expect(tracked(join(graph!.path, file)), name).not.toBe('');
    }
  }
);

// ── The doctor ───────────────────────────────────────────────────────────

const doctor = part(() => ({
  tools: {} as Parameters<typeof toolChecks>[0],
  prints: new Map<string, string>(),
  otherwise: undefined as string | undefined,
  trusted: { ok: false, output: '' } as ReturnType<Runner>,
  checks: [] as Check[],
}));
/** Answers for every command the doctor would run; none is started. */
const runner =
  (world: BootstrapWorld): Runner =>
  (command) => {
    const { prints, otherwise } = doctor(world);
    const output =
      prints.get(command.join(' ')) ?? prints.get(command[0]!) ?? otherwise;
    return output === undefined
      ? { ok: false, output: '' }
      : { ok: true, output };
  };
const STATUS = { passes: 'pass', warns: 'warn', fails: 'fail' } as const;

Given('the toolchain pins:', (world, table: DataTable) => {
  for (const row of table.hashes()) {
    const { tool = '', version = '', lazy, os } = row;
    doctor(world).tools[tool] =
      lazy || os
        ? {
            version,
            ...(lazy ? { lazy: true } : {}),
            ...(os ? { os: os.split(', ') } : {}),
          }
        : version;
  }
});

Given(
  'the command {string} prints {string}',
  (world, command: string, output: string) => {
    doctor(world).prints.set(command, output);
  }
);

Given('every other command prints {string}', (world, output: string) => {
  doctor(world).otherwise = output;
});

Given('no command can be run', (world) => {
  doctor(world).prints.clear();
  doctor(world).otherwise = undefined;
});

Given(
  /^mise says it trusts the configuration paths (.+)$/,
  (world, paths: string) => {
    doctor(world).trusted = { ok: true, output: paths };
  }
);

Given('mise cannot say which configuration paths it trusts', (world) => {
  doctor(world).trusted = { ok: false, output: '' };
});

When(
  /^the doctor checks the tools(?: on "([^"]*)")?$/,
  (world, platform?: string) => {
    const { tools } = doctor(world);
    doctor(world).checks = platform
      ? toolChecks(tools, runner(world), platform)
      : toolChecks(tools, runner(world));
  }
);

When(
  /^the doctor checks Docker on a machine that (requires|does not require) it$/,
  (world, requirement: string) => {
    doctor(world).checks = dockerChecks(
      requirement === 'requires',
      runner(world)
    );
  }
);

When(
  'the doctor checks that agent worktrees are trusted, for the home {string}',
  (world, home: string) => {
    doctor(world).checks = [
      worktreeTrustCheck(() => doctor(world).trusted, home),
    ];
  }
);

When(
  'the doctor checks mise itself against the pin {string}',
  (world, pinned: string) => {
    doctor(world).checks = [miseCheck(pinned, runner(world))];
  }
);

When('the doctor checks the global mise configuration', (world) => {
  doctor(world).checks = [
    globalConfigCheck(published(world).target, published(world).source),
  ];
});

Then('the check says {string}', (world, text: string) => {
  expect(doctor(world).checks).toHaveLength(1);
  expect(doctor(world).checks[0]!.detail).toContain(text);
});

Then(
  /^the check "([^"]*)" (passes|warns|fails)$/,
  (world, id: string, verdict: keyof typeof STATUS) => {
    expect(doctor(world).checks.find((check) => check.id === id)?.status).toBe(
      STATUS[verdict]
    );
  }
);

Then('there is no check {string}', (world, id: string) => {
  expect(doctor(world).checks.find((check) => check.id === id)).toBeUndefined();
});

Then(/^of the pinned tools it checks (.+)$/, (world, expected: string) => {
  const { checks, tools } = doctor(world);
  expect(checks.map((check) => check.id).filter((id) => id in tools)).toEqual(
    quoted(expected)
  );
});

Then(
  /^every Docker check (warns|fails)$/,
  (world, verdict: keyof typeof STATUS) => {
    const { checks } = doctor(world);
    expect(checks.length).toBeGreaterThan(0);
    expect(checks.every((check) => check.status === STATUS[verdict])).toBe(
      true
    );
  }
);

// ── Installs that fetch from the network ────────────────────────────────

const installer = part((world) => {
  const root = world.directory('toolchain-installer-');
  return {
    program: join(root, 'install'),
    runs: join(root, 'runs'),
    finished: false,
  };
});

Given(
  'an installer that fails {int} times and then succeeds',
  (world, failures: number) => {
    const { program, runs } = installer(world);
    writeFileSync(runs, '');
    // Every run adds a line; it fails while there are no more than `failures`.
    write(
      program,
      `#!/bin/sh\necho run >> '${runs}'\n[ "$(wc -l < '${runs}')" -gt ${failures} ] || exit 7\n`
    );
    chmodSync(program, 0o755);
  }
);

When(
  'the toolchain runs it, allowing {int} further tries',
  async (world, tries: number) => {
    const state = installer(world);
    // No pause: what is checked is how often it is run, not how long it waits.
    await world.attempt(() => {
      run([state.program], Array<number>(tries).fill(0));
      state.finished = true;
    });
  }
);

Then('the toolchain finishes', (world) => {
  expect(world.refusal).toBeUndefined();
  expect(installer(world).finished).toBe(true);
});

Then('the installer was run {int} times', (world, count: number) => {
  expect(
    readFileSync(installer(world).runs, 'utf8').split('\n').filter(Boolean)
  ).toHaveLength(count);
});

const handoff = part((world) => {
  const root = world.directory('harness-path-');
  return { root, path: [] as string[] };
});

Given(
  'a harness command {string} on this PATH:',
  (world, command: string, table: DataTable) => {
    const { root, path } = handoff(world);
    for (const { directory = '', target = '' } of table.hashes()) {
      const entry = join(root, directory);
      path.push(entry);
      if (target === 'absent') continue;
      const candidate = join(entry, command);
      const program = target === 'executable' ? candidate : join(root, target);
      write(program, 'fixture');
      chmodSync(program, 0o755);
      if (program !== candidate) {
        mkdirSync(entry, { recursive: true });
        symlinkSync(program, candidate);
      }
    }
  }
);

When(
  'the doctor checks the harness handoff on {string}',
  (world, platform: NodeJS.Platform) => {
    const { root, path } = handoff(world);
    doctor(world).checks = harnessHandoffChecks(
      {
        MISE_DATA_DIR: join(root, 'data'),
        MISE_SHIMS_DIR: join(root, 'custom-shims'),
        PATH: path.join(delimiter),
      },
      platform
    );
  }
);

Then(
  'the harness handoff reports {string} for {string}',
  (world, result: string, command: string) => {
    const { checks } = doctor(world);
    if (result === 'none') {
      expect(checks).toEqual([]);
      return;
    }
    expect(checks).toEqual([
      {
        id: result,
        status: 'warn',
        detail: expect.stringContaining(`${command}: `),
      },
    ]);
  }
);
