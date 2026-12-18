import { expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { installRelease, sourceRepository } from '../../../src/release-install';
import { fleetSync, temporary, type FleetSyncWorld } from '../support/world';

const { Given, When, Then } = fleetSync;
const NAME = '@crvouga/homelab';
const REPOSITORY = 'example/homelab';

interface Published {
  version: string;
  digestMatches: boolean;
  attested: boolean;
  downloadable: boolean;
  bundle: boolean;
  dependencies: boolean;
  calls: string[][];
  prefix: string;
  refused?: string | undefined;
}

function published(world: FleetSyncWorld): Published {
  const box = world as unknown as { release?: Published };
  if (!box.release) throw new Error('No release is published.');
  return box.release;
}

function installed(prefix: string, version: string): void {
  const root = join(prefix, 'node_modules', NAME);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version }));
}

function install(world: FleetSyncWorld, version: string): void {
  const release = published(world);
  const tarball = `homelab-${release.version}.tar.gz`;
  const result = installRelease({
    name: NAME,
    prefix: release.prefix,
    version,
    repository: REPOSITORY,
    run: (command, cwd) => {
      release.calls.push(command);
      if (command[0] === 'gh' && command[1] === 'release') {
        if (!release.downloadable) return false;
        const dir = command[command.indexOf('--dir') + 1]!;
        const bytes = `tarball ${release.version}`;
        writeFileSync(join(dir, tarball), bytes);
        const digest = createHash('sha256')
          .update(release.digestMatches ? bytes : 'other')
          .digest('hex');
        writeFileSync(join(dir, 'SHA256SUMS'), `${digest}  ${tarball}\n`);
        if (release.bundle)
          writeFileSync(join(dir, `${tarball}.sigstore.json`), '{}');
        return true;
      }
      if (command[0] === 'gh' && command[1] === 'attestation')
        return release.attested;
      if (command[0] === 'tar') {
        const root = join(
          command[command.indexOf('-C') + 1]!,
          `homelab-${release.version}`
        );
        mkdirSync(root, { recursive: true });
        writeFileSync(
          join(root, 'package.json'),
          JSON.stringify({ version: release.version })
        );
        writeFileSync(join(root, 'bun.lock'), '');
        return true;
      }
      if (command[1] === 'install') {
        expect(cwd.endsWith(`homelab-${release.version}`)).toBe(true);
        return release.dependencies;
      }
      throw new Error(`Unexpected command: ${command.join(' ')}`);
    },
  });
  release.refused = result.ok ? undefined : result.code;
}

Given(
  'the release {string} is published, with its digest and attestation',
  (world, version: string) => {
    (world as unknown as { release: Published }).release = {
      version,
      digestMatches: true,
      attested: true,
      downloadable: true,
      bundle: true,
      dependencies: true,
      calls: [],
      prefix: temporary(world, 'release-install-'),
    };
  }
);

Given('the release {string} was installed before', (world, version: string) => {
  installed(published(world).prefix, version);
});

Given('the published release does not match its digest', (world) => {
  published(world).digestMatches = false;
});
Given('the published release fails its attestation', (world) => {
  published(world).attested = false;
});
Given('the published release cannot be downloaded', (world) => {
  published(world).downloadable = false;
});
Given('the published release has no attestation bundle', (world) => {
  published(world).bundle = false;
});
Given('the published release cannot install its dependencies', (world) => {
  published(world).dependencies = false;
});

When('the latest release is installed', (world) => install(world, 'latest'));
When('the release {string} is asked for', (world, version: string) =>
  install(world, version)
);

Then('the installed release is {string}', (world, version: string) => {
  const manifest = join(
    published(world).prefix,
    'node_modules',
    NAME,
    'package.json'
  );
  expect(existsSync(manifest)).toBe(true);
  expect(JSON.parse(readFileSync(manifest, 'utf8')).version).toBe(version);
});

Then('the install is refused with {string}', (world, code: string) => {
  expect(published(world).refused).toBe(code);
});

Then(
  'the attestation is checked against the release workflow of the source repository',
  (world) => {
    const verify = published(world).calls.find(
      (call) => call[0] === 'gh' && call[1] === 'attestation'
    );
    expect(verify).toBeDefined();
    expect(verify![verify!.indexOf('--repo') + 1]).toBe(REPOSITORY);
    expect(verify![verify!.indexOf('--signer-workflow') + 1]).toBe(
      `${REPOSITORY}/.github/workflows/release.yml`
    );
  }
);

Then(
  'its dependencies are installed from its lockfile without their scripts',
  (world) => {
    const call = published(world).calls.find((c) => c[1] === 'install');
    expect(call).toEqual(
      expect.arrayContaining(['--frozen-lockfile', '--ignore-scripts'])
    );
  }
);

Then('the release was downloaded by the tag {string}', (world, tag: string) => {
  const download = published(world).calls.find(
    (call) => call[0] === 'gh' && call[1] === 'release'
  );
  expect(download?.[3]).toBe(tag);
});

Then(
  'the repository releases are installed from is the one package.json files bugs in',
  () => {
    const manifest = JSON.parse(
      readFileSync(join(import.meta.dir, '../../../package.json'), 'utf8')
    ) as { bugs: { url: string } };
    const repository = sourceRepository();
    expect(repository).not.toBeNull();
    expect(manifest.bugs.url).toBe(`https://github.com/${repository}/issues`);
  }
);
