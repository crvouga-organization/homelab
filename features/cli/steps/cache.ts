import { expect } from 'bun:test';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { artifactCache, serveCache } from '../../../src/cli/cache';
import type { DataTable } from '../../support/gherkin';
import { cli, part } from './world';

const { When, Then } = cli;
const keys = { reader: crypto.randomUUID(), writer: crypto.randomUUID() };
const results = part(() => ({
  builds: [] as string[][],
  responses: [] as string[][],
}));

When(
  'the {string} cache with {int} bytes of storage receives:',
  async (world, project: string, bytes: number, table: DataTable) => {
    const cache = artifactCache(project, keys, bytes);
    for (const [role, team, method, hash, body] of table.rows()) {
      const token =
        role === 'unknown'
          ? 'bad'
          : role === 'reader'
            ? keys.reader
            : keys.writer;
      const response = await cache(
        new Request(
          'http://localhost/v8/artifacts/' +
            hash!.repeat(16) +
            '?teamId=team_' +
            team,
          {
            method: method!,
            headers: {
              authorization: 'Bearer ' + token,
              'x-artifact-tag': role === 'unsigned' ? '' : 'a'.repeat(43) + '=',
            },
            ...(body ? { body } : {}),
          }
        )
      );
      results(world).responses.push([
        String(response.status),
        await response.text(),
      ]);
    }
  }
);
Then('the artifact responses in order are:', (world, table: DataTable) => {
  expect(results(world).responses).toEqual(table.rows());
});

// Inject the locked native client directly. No npx, package install, ambient
// Turbo configuration, fleet credentials or shared local artifact directory.
When(
  'these Turbo builds run in separate checkouts of {string}:',
  async (world, project: string, table: DataTable) => {
    const root = await mkdtemp(join(tmpdir(), 'turbo-'));
    world.defer(() => rm(root, { recursive: true, force: true }));
    // The npm distribution names process.execPath bun.exe even on Linux.
    await symlink(process.execPath, join(root, 'bun'));
    const turbo = require.resolve(
      `@turbo/${process.platform}-${process.arch === 'x64' ? '64' : process.arch}/bin/turbo`
    );
    const signature = crypto.randomUUID();
    let uploads = 0;
    let downloads = 0;
    const cache = artifactCache(project, keys, 1024 * 1024);
    const server = serveCache(0, async (request) => {
      if (request.method === 'PUT') uploads++;
      const response = await cache(request);
      if (request.method === 'GET' && response.headers.has('x-artifact-tag'))
        downloads++;
      return response;
    });
    world.defer(() => server.stop(true));
    const api = server.url.origin;
    for (const [access, input] of table.rows()) {
      if (access === 'offline') await server.stop(true);
      const cwd = join(root, String(results(world).builds.length));
      await mkdir(cwd);
      await writeFile(
        join(cwd, 'package.json'),
        JSON.stringify({
          name: 'fixture',
          packageManager: 'bun@' + Bun.version,
          scripts: { build: 'cat input > output && echo ran >> executions' },
        })
      );
      await writeFile(
        join(cwd, 'bun.lock'),
        JSON.stringify({
          lockfileVersion: 1,
          workspaces: { '': { name: 'fixture' } },
          packages: {},
        })
      );
      await writeFile(
        join(cwd, 'turbo.json'),
        JSON.stringify({
          remoteCache: {
            teamId: 'team_' + project,
            signature: true,
            timeout: 1,
            uploadTimeout: 1,
          },
          tasks: { build: { inputs: ['input'], outputs: ['output'] } },
        })
      );
      await writeFile(join(cwd, 'input'), input!);
      await writeFile(join(cwd, 'executions'), '');
      const mode =
        access === 'disabled'
          ? 'local:'
          : access === 'writer'
            ? 'remote:rw'
            : 'remote:r';
      uploads = 0;
      downloads = 0;
      const start = performance.now();
      const child = Bun.spawn(
        [turbo, 'run', 'build', '--cache=' + mode, '--concurrency=1'],
        {
          cwd,
          env: {
            HOME: cwd,
            PATH: root + ':/usr/bin:/bin',
            TURBO_API: api,
            TURBO_TOKEN: access === 'writer' ? keys.writer : keys.reader,
            TURBO_REMOTE_CACHE_SIGNATURE_KEY:
              access === 'wrong-key' ? crypto.randomUUID() : signature,
            TURBO_TELEMETRY_DISABLED: '1',
          },
          stdout: 'ignore',
          stderr: 'ignore',
          timeout: 5000,
        }
      );
      expect(await child.exited).toBe(0);
      console.info(
        'Turbo ' + access + ' ' + Math.round(performance.now() - start) + ' ms'
      );
      const tasks =
        (await readFile(join(cwd, 'executions'), 'utf8')).split('\n').length -
        1;
      results(world).builds.push([
        String(tasks),
        String(uploads),
        String(downloads),
        await readFile(join(cwd, 'output'), 'utf8'),
      ]);
    }
  }
);
Then(
  'the build budgets and restored outputs are:',
  (world, table: DataTable) => {
    expect(results(world).builds).toEqual(table.rows());
  }
);
