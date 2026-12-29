import { expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { installNativeT3 } from '../../../bootstrap/native-t3';
import { installedT3, type Release } from '../../../bootstrap/t3-release';
import { steps } from '../../support/gherkin';
import { part, type BootstrapWorld } from './world';

/** The real installer of T3, in a tools directory of its own. The nightlies it
 * finds are made here: a program that says its version, and a page it serves.
 */
export const t3Install = steps<BootstrapWorld>();
const { Given, When, Then } = t3Install;

const platform = `${process.platform}-${process.arch}`;
const machine = part((world) => {
  const root = world.directory('t3-install-');
  const tools = join(root, 'tools');
  return {
    root,
    tools,
    record: join(tools, 't3-release.json'),
    /** The nightly the release feed names, and what its download holds. */
    latest: undefined as Release | undefined,
    download: Buffer.alloc(0),
    /** The release that was recorded each time the drive was asked to hold
     * what is there. */
    held: [] as (string | undefined)[],
  };
});

function publish(world: BootstrapWorld, version: string): void {
  const state = machine(world);
  const source = join(state.root, version, 't3-release');
  mkdirSync(join(source, 'client'), { recursive: true });
  writeFileSync(join(source, 't3'), `#!/bin/sh\necho "t3 v${version}"\n`, {
    mode: 0o755,
  });
  writeFileSync(join(source, 'client/index.html'), `<p>${version}</p>`);
  const packed = join(state.root, `${version}.tar.gz`);
  const made = spawnSync('tar', [
    '-czf',
    packed,
    '-C',
    join(source, '..'),
    't3-release',
  ]);
  expect(made.status).toBe(0);
  state.download = readFileSync(packed);
  const digest = createHash('sha256').update(state.download).digest('hex');
  const names = ['linux-x64', 'linux-arm64', 'darwin-arm64']
    .map((name) => `t3-${version}-${name}.tar.gz`)
    .concat(`T3-Code-${version}-arm64.zip`);
  state.latest = {
    version,
    assets: Object.fromEntries(names.map((name) => [name, digest])),
  };
}

const install = (world: BootstrapWorld, scheduled: boolean): Promise<void> => {
  const state = machine(world);
  return installNativeT3(scheduled, {
    record: () => state.record,
    latest: () => Promise.resolve(state.latest!),
    download: () => Promise.resolve(new Response(state.download)),
    settle: () => state.held.push(installedT3(state.record)?.version),
  });
};
const directory = (world: BootstrapWorld): string =>
  join(
    machine(world).tools,
    `t3-${installedT3(machine(world).record)!.version}-${platform}`
  );

Given('a worker that runs the T3 {string}', async (world, version: string) => {
  publish(world, version);
  await install(world, false);
  machine(world).held = [];
});

const DAMAGE: Record<string, (world: BootstrapWorld) => void> = {
  'the downloaded archive empty': (world) =>
    truncateSync(`${directory(world)}.tar.gz`),
  'the installed program empty': (world) =>
    truncateSync(join(directory(world), 't3')),
  'the installation without a file': (world) =>
    rmSync(join(directory(world), 'client/index.html')),
  'the record of the release empty': (world) =>
    truncateSync(machine(world).record),
};
Given(
  new RegExp(`^a power cut left (${Object.keys(DAMAGE).join('|')})$`),
  (world, damage: string) => DAMAGE[damage]!(world)
);

Given('the T3 {string} has come out', (world, version: string) => {
  publish(world, version);
});

Given('its download is not what was published', (world) => {
  machine(world).download = Buffer.from('something else');
});

When('T3 is installed again', (world) =>
  world.attempt(() => install(world, false))
);

When('the worker updates T3', (world) =>
  world.attempt(() => install(world, true))
);

Then('the installed T3 says it is {string}', (world, version: string) => {
  const says = spawnSync(join(directory(world), 't3'), ['--version'], {
    encoding: 'utf8',
  });
  expect(says.stdout).toBe(`t3 v${version}\n`);
});

Then('nothing else is left beside the installation', (world) => {
  const installed = directory(world).split('/').at(-1)!;
  expect(readdirSync(machine(world).tools).sort()).toEqual([
    installed,
    `${installed}.tar.gz`,
    't3-release.json',
  ]);
});

Then(
  'the drive was asked to hold it while {string} was still the one recorded',
  (world, version: string) => {
    expect(machine(world).held).toEqual([version]);
  }
);
