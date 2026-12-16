import { expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { smoke } from '../../../bootstrap/release-smoke';
import { steps } from '../../support/gherkin';
import { part, type BootstrapWorld } from './world';

export const releaseSmoke = steps<BootstrapWorld>();
const { Given, When, Then } = releaseSmoke;

const pack = resolve(import.meta.dir, '../../../bootstrap/release-pack.sh');

/** A stand-in repository: a homelab that prints what its package.json says. */
const release = part((world) => ({
  source: world.directory('homelab-source-'),
  failing: '',
  launcher: true,
  version: '',
  tarball: '',
  packed: [] as string[],
  status: 0 as number | null,
}));

const launcher = (failing: string) => `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const args = process.argv.slice(2).join(' ');
if (args === ${JSON.stringify(failing)}) process.exit(1);
if (args === '--version') console.log(pkg.version + ' (commit ' + pkg.gitHead + ')');
else if (args === 'state --example') console.log(JSON.stringify({ $schema: './schema.json' }));
else process.exit(2);
`;

function git(cwd: string, ...args: string[]): string {
  const ran = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.com',
      GIT_COMMITTER_NAME: 'Fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.com',
      GIT_AUTHOR_DATE: '2026-01-02T03:04:05Z',
      GIT_COMMITTER_DATE: '2026-01-02T03:04:05Z',
    },
  });
  if (ran.status !== 0) throw new Error(`git ${args[0]} failed: ${ran.stderr}`);
  return ran.stdout.trim();
}

function commit(world: BootstrapWorld): void {
  const state = release(world);
  rmSync(join(state.source, '.git'), { recursive: true, force: true });
  rmSync(join(state.source, 'bin'), { recursive: true, force: true });
  writeFileSync(
    join(state.source, 'package.json'),
    JSON.stringify({ name: 'homelab-fixture', version: '0.0.0-development' })
  );
  if (state.launcher) {
    mkdirSync(join(state.source, 'bin'));
    writeFileSync(
      join(state.source, 'bin', 'homelab.mjs'),
      launcher(state.failing)
    );
  }
  git(state.source, 'init', '-q', '-b', 'main');
  git(state.source, 'add', '-A');
  git(state.source, 'commit', '-q', '-m', 'fixture');
}

Given(
  'a repository whose homelab prints the version and commit stamped into it',
  (world) => commit(world)
);

Given('the repository has no bin\\/homelab.mjs', (world) => {
  release(world).launcher = false;
  commit(world);
});

Given('its homelab fails {string}', (world, command: string) => {
  release(world).failing = command;
  commit(world);
});

function packOnce(world: BootstrapWorld, version: string): void {
  const state = release(world);
  const out = world.directory('homelab-packed-');
  const ran = spawnSync('sh', [pack, version, out], {
    cwd: state.source,
    encoding: 'utf8',
  });
  state.status = ran.status;
  state.version = version;
  if (ran.status === 0) {
    state.tarball = join(out, ran.stdout.trim().split('\n').at(-1)!);
    state.packed.push(state.tarball);
  }
}

Given('release {string} was packed', (world, version: string) =>
  packOnce(world, version)
);

When('release {string} is packed', (world, version: string) =>
  packOnce(world, version)
);

When('release {string} is packed twice', (world, version: string) => {
  packOnce(world, version);
  packOnce(world, version);
});

Given('the tarball is replaced after its digest was written', (world) => {
  writeFileSync(release(world).tarball, 'not the packed release');
});

async function installAndRun(world: BootstrapWorld, version?: string) {
  const state = release(world);
  const commit = git(state.source, 'rev-parse', 'HEAD');
  await world.attempt(() =>
    smoke(state.tarball, { version: version ?? state.version, commit })
  );
}

When('the packed release is installed and run', (world) =>
  installAndRun(world)
);

When(
  'the packed release is installed and run, expecting {string}',
  (world, version: string) => installAndRun(world, version)
);

Then('both tarballs have the same digest', (world) => {
  const [first, second] = release(world).packed.map((path) =>
    createHash('sha256').update(readFileSync(path)).digest('hex')
  );
  expect(second).toBe(first!);
});

Then('packing fails', (world) => {
  expect(release(world).status).not.toBe(0);
});
