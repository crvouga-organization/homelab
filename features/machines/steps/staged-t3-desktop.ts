import { expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  chmod,
  mkdir,
  readFile,
  readdir,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { PACKAGE_ROOT } from '../../../src/package-info';
import { runAnsible } from '../../../src/platform/ansible';
import { lockedRunner } from '../../support/ansible';
import { machines, temporary, type MachinesWorld } from './world';

const { Given, When, Then } = machines;
const APP = 'T3 Code (Nightly).app';

interface Fixture {
  root: string;
  home: string;
  system: string;
  versions: string[];
  ok?: boolean;
  detail?: string;
}
const fixtures = new WeakMap<MachinesWorld, Fixture>();
const of = (world: MachinesWorld) => fixtures.get(world)!;

const staging = (fixture: Fixture) =>
  join(fixture.home, 'Applications/homelab');
const stagedCopy = (fixture: Fixture, version: string) =>
  join(
    staging(fixture),
    `${version}-${createHash('sha256').update(version).digest('hex').slice(0, 12)}`
  );

/** The app a description in the feature names. */
function described(fixture: Fixture, text: string): string {
  const staged = /^the staged copy of "(.+)"$/.exec(text);
  if (staged) return join(stagedCopy(fixture, staged[1]!), APP);
  if (
    text === 'the newest staged copy, moved to ~/Applications' ||
    text === 'the copy in ~/Applications'
  )
    return join(fixture.home, 'Applications', APP);
  if (text === 'the copy in /Applications') return join(fixture.system, APP);
  throw new Error(`Unknown desktop: ${text}`);
}

async function bundle(path: string) {
  await mkdir(join(path, 'Contents/MacOS'), { recursive: true });
}

Given(
  /^the staged T3 desktops (.+), staged in that order$/,
  async (world, list: string) => {
    const root = await temporary(world, 'staged-t3-');
    const fixture: Fixture = {
      root,
      home: join(root, 'home'),
      system: join(root, 'system'),
      versions: [...list.matchAll(/"([^"]+)"/g)].map((match) => match[1]!),
    };
    fixtures.set(world, fixture);
    await mkdir(join(fixture.home, 'Library/LaunchAgents'), {
      recursive: true,
    });
    await mkdir(fixture.system, { recursive: true });
    for (const [index, version] of fixture.versions.entries()) {
      const copy = stagedCopy(fixture, version);
      await bundle(join(copy, APP));
      await writeFile(join(copy, APP, 'version'), version);
      const staged = new Date(Date.UTC(2026, 11, 1 + index));
      await utimes(copy, staged, staged);
    }
    await writeFile(join(staging(fixture), '.DS_Store'), '');
    // Stand-ins for ps and plutil, confined to the scenario directory.
    await writeFile(join(root, 'processes'), '');
    await writeFile(
      join(root, 'ps'),
      `#!/bin/sh\ncat '${join(root, 'processes')}'\n`
    );
    await writeFile(
      join(root, 'plutil'),
      '#!/bin/sh\nif [ "$1" = -extract ]; then [ -f "$6" ] && cat "$6"; else printf %s "$4" > "$5"; fi\n'
    );
    await chmod(join(root, 'ps'), 0o700);
    await chmod(join(root, 'plutil'), 0o700);
  }
);

Given(/^the login launcher opens (.+)$/, async (world, text: string) => {
  const fixture = of(world);
  await writeFile(
    join(fixture.home, 'Library/LaunchAgents/local.autostart.t3code.plist'),
    described(fixture, text)
  );
});

Given('no T3 runs and none is installed elsewhere', () => {});

Given(/^the staged copy of "(.+)" runs$/, async (world, version: string) => {
  const fixture = of(world);
  await writeFile(
    join(fixture.root, 'processes'),
    `/sbin/launchd\n${join(stagedCopy(fixture, version), APP)}/Contents/MacOS/T3 Code (Nightly)\n`
  );
});

Given(
  /^T3 is installed in (~\/Applications|\/Applications)$/,
  async (world, where: string) => {
    const fixture = of(world);
    await bundle(described(fixture, `the copy in ${where}`));
  }
);

Given(
  'the staging directory also holds {string}',
  async (world, name: string) => {
    await writeFile(join(staging(of(world)), name), 'kept');
  }
);

When(
  'the staged desktop retirement runs in mode {string}',
  async (world, mode: string) => {
    const fixture = of(world);
    const result = await runAnsible(
      lockedRunner(fixture.root),
      join(PACKAGE_ROOT, 'ansible/macos/manager.yml'),
      {
        input: JSON.stringify({
          staged_home: fixture.home,
          staged_system: fixture.system,
          staged_ps: join(fixture.root, 'ps'),
          staged_plutil: join(fixture.root, 'plutil'),
        }),
        tags: 'retire_staged_t3',
        check: mode === 'preview',
        timeoutMs: 60_000,
      },
      join(fixture.root, 'run')
    );
    fixture.ok = result.ok;
    fixture.detail = result.stdout + result.stderr;
    if (!result.ok) throw new Error(fixture.detail);
  }
);

/** Every T3 desktop bundle in the fixture. */
async function desktops(fixture: Fixture): Promise<string[]> {
  const found: string[] = [];
  for (const directory of [fixture.system, join(fixture.home, 'Applications')])
    if (existsSync(join(directory, APP))) found.push(join(directory, APP));
  if (existsSync(staging(fixture)))
    for (const entry of await readdir(staging(fixture)))
      if (existsSync(join(staging(fixture), entry, APP)))
        found.push(join(staging(fixture), entry, APP));
  return found;
}

Then(/^the only T3 desktop is (.+)$/, async (world, text: string) => {
  const fixture = of(world);
  const kept = described(fixture, text);
  expect(await desktops(fixture)).toEqual([kept]);
  if (text.startsWith('the newest'))
    expect(await readFile(join(kept, 'version'), 'utf8')).toBe(
      fixture.versions.at(-1)!
    );
  if (!text.startsWith('the staged copy'))
    expect(existsSync(staging(fixture))).toBe(
      existsSync(join(staging(fixture), 'notes.txt'))
    );
});

Then(/^the login launcher now opens (.+)$/, async (world, text: string) => {
  const fixture = of(world);
  expect(
    await readFile(
      join(fixture.home, 'Library/LaunchAgents/local.autostart.t3code.plist'),
      'utf8'
    )
  ).toBe(described(fixture, text));
});

Then('all {int} staged desktops remain', async (world, count: number) => {
  expect(await desktops(of(world))).toHaveLength(count);
});

Then('the staging directory still holds {string}', (world, name: string) => {
  expect(existsSync(join(staging(of(world)), name))).toBe(true);
});
