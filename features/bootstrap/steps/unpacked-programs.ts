import { expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parse } from 'yaml';
import { playTasks, type Task } from '../../support/ansible';
import { type DataTable, steps } from '../../support/gherkin';
import type { BootstrapWorld } from './world';

export const unpackedPrograms = steps<BootstrapWorld>();
const { Then } = unpackedPrograms;
const TASKS = resolve(import.meta.dir, '../../../ansible/ubuntu/tasks');

const BUILD = 'chrome-headless-shell-linux64';

/** The task that unpacks each program, how its publisher packs it, what it
 * starts with, and a file that needs. */
const PROGRAMS = {
  browser: {
    file: 'browser.yml',
    task: 'Unpack the verified headless shell',
    pack: ['python3', '-m', 'zipfile', '-c'],
    start: `${BUILD}/chrome-headless-shell`,
    needs: `${BUILD}/icudtl.dat`,
  },
  'Actions runner': {
    file: 'actions-runner.yml',
    task: 'Extract the pinned actions runner',
    pack: ['tar', '-czf'],
    start: 'run.sh',
    needs: 'bin/Runner.Listener',
  },
};
type Program = (typeof PROGRAMS)[keyof typeof PROGRAMS];

const tree = (root: string): Record<string, string> =>
  Object.fromEntries(
    readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((path) => statSync(join(root, path)).isFile())
      .sort()
      .map((path) => [path, readFileSync(join(root, path), 'utf8')])
  );

/** A power cut keeps the times of a file whose content it lost. */
function damage(file: string, how: string): void {
  if (how === 'nothing is damaged') return;
  const { atime, mtime } = statSync(file);
  if (how === 'a file is missing') return rmSync(file);
  expect(how).toBe('a file is empty');
  writeFileSync(file, '');
  utimesSync(file, atime, mtime);
}

/** Packs a program and leaves what converge unpacked before the power cut. */
function unpacked(root: string, program: Program, how: string): void {
  const released = join(root, 'released');
  for (const name of [program.start, program.needs]) {
    const file = join(released, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `This is ${name}.\n`, { mode: 0o755 });
    utimesSync(file, 1_700_000_000, 1_700_000_000);
  }
  const packed = spawnSync(
    program.pack[0]!,
    [...program.pack.slice(1), join(root, 'archive'), ...readdirSync(released)],
    { cwd: released }
  );
  expect(packed.stderr.toString()).toBe('');
  expect(packed.status).toBe(0);
  cpSync(released, join(root, 'install'), {
    recursive: true,
    preserveTimestamps: true,
  });
  damage(join(root, 'install', program.needs), how);
}

Then(
  'converge brings these programs back to what their archives hold:',
  async (world, table: DataTable) => {
    const scratch = world.directory('unpacked-programs-');
    const cases = table.rows() as [keyof typeof PROGRAMS, string, string][];
    const root = (index: number) => join(scratch, String(index));
    await playTasks(
      scratch,
      cases.map(([program, how], index) => {
        const { file, task: name } = PROGRAMS[program];
        unpacked(root(index), PROGRAMS[program], how);
        const all = parse(readFileSync(join(TASKS, file), 'utf8')) as Task[];
        const task = all.find((each) => each.name === name)!;
        // The download and its owner, root, are a worker's.
        const {
          owner: _,
          group: __,
          ...unpack
        } = task['ansible.builtin.unarchive'] as Record<string, unknown>;
        const converge = {
          name,
          'ansible.builtin.unarchive': {
            ...unpack,
            src: join(root(index), 'archive'),
          },
        };
        return {
          vars: {
            browser_root: join(root(index), 'install'),
            browser_build: { archive: `linux64/${BUILD}` },
            actionsRunner: { root: root(index) },
          },
          tasks: [
            { ...converge, register: 'first' },
            { ...converge, register: 'second' },
            {
              name: 'Say what each run did',
              'ansible.builtin.copy': {
                dest: join(root(index), 'changed.json'),
                content: '{{ [first.changed, second.changed] | to_json }}',
                mode: '0600',
              },
            },
          ],
        };
      })
    );
    const said = cases.map(([program, how], index) => {
      expect(tree(join(root(index), 'install'))).toEqual(
        tree(join(root(index), 'released'))
      );
      const [first, second] = JSON.parse(
        readFileSync(join(root(index), 'changed.json'), 'utf8')
      ) as [boolean, boolean];
      expect(second).toBe(false);
      return [program, how, first ? 'yes' : 'no'];
    });
    expect(said).toEqual(cases);
  }
);
