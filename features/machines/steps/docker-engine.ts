import { expect } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';
import policy from '../../../ansible/ubuntu/policy.json';
import { playTasks, type Task } from '../../support/ansible';
import type { DataTable } from '../../support/gherkin';
import { machines, temporary } from './world';

/** The tasks of the worker baseline that give the Docker engine its settings
 * and its slice, played by the locked Ansible in a scratch directory. */
const { Then } = machines;
const TASKS = resolve(import.meta.dir, '../../../ansible/ubuntu/tasks');

const tasks = (file: string): Task[] =>
  parse(readFileSync(join(TASKS, file), 'utf8')) as Task[];

/** The tasks from the first one named so to the last one named so. */
function between(file: string, first: string, last: string): Task[] {
  const all = tasks(file);
  const [from, to] = [first, last].map((name) =>
    all.findIndex((task) => task.name.startsWith(name))
  ) as [number, number];
  expect(from).toBeGreaterThanOrEqual(0);
  expect(to).toBeGreaterThanOrEqual(from);
  return structuredClone(all.slice(from, to + 1));
}

Then(
  'converge writes these settings, and writes nothing the second time:',
  async (world, table: DataTable) => {
    const scratch = await temporary(world, 'docker-settings-');
    const cases = table.rows() as [string, string][];
    const file = (index: number) => join(scratch, String(index), 'daemon.json');
    const plays = cases.map(([before], index) => {
      mkdirSync(join(scratch, String(index)));
      if (before !== 'no file')
        writeFileSync(file(index), before === 'an empty file' ? '' : before);
      const [read, write] = between(
        'docker.yml',
        'Read the settings the Docker engine has',
        'Rotate container logs'
      ) as [Task, Task];
      read['ansible.builtin.slurp'] = { src: file(index) };
      // The owner and Docker's own check of the file need a worker.
      const { content, mode } = write['ansible.builtin.copy'] as Task;
      write['ansible.builtin.copy'] = { dest: file(index), content, mode };
      return {
        vars: { resourceSafety: policy.resourceSafety },
        tasks: [
          read,
          write,
          read,
          { ...write, register: 'again' },
          {
            name: 'Write nothing the second time',
            'ansible.builtin.assert': { that: ['not again.changed'] },
          },
        ],
      };
    });
    await playTasks(scratch, plays);
    const written = cases.map(([before], index) => [
      before,
      JSON.parse(readFileSync(file(index), 'utf8')) as unknown,
    ]);
    expect(written).toEqual(
      cases.map(([before, after]) => [before, JSON.parse(after) as unknown])
    );
  }
);

Then(
  'converge restarts the Docker engine as this says:',
  async (world, table: DataTable) => {
    const scratch = await temporary(world, 'docker-slice-');
    const plays = (table.rows() as [string, string, string][]).map(
      ([group, beside, restart], index) => {
        const root = join(scratch, String(index));
        mkdirSync(join(root, beside === 'nothing' ? 'system.slice' : beside), {
          recursive: true,
        });
        const [see, look, move] = between(
          'services.yml',
          'See where the Docker engine runs',
          'Move the Docker engine to its slice'
        ) as [Task, Task, Task];
        const running = group.startsWith('/') ? group : '';
        see['ansible.builtin.command'] = { argv: ['printf', '%s', running] };
        (look['ansible.builtin.find'] as Task)['paths'] = root;
        expect(move['ansible.builtin.systemd_service']).toEqual({
          name: 'docker.service',
          state: 'restarted',
        });
        return {
          vars: { alwaysOnServices: policy.alwaysOnServices },
          tasks: [
            see,
            look,
            // Stands in for the restart, and is skipped when that would be.
            {
              name: move.name,
              when: move['when'],
              'ansible.builtin.debug': { msg: 'restarted' },
              register: 'moved',
            },
            {
              name: 'Compare with the scenario',
              'ansible.builtin.assert': {
                that: [`moved is ${restart === 'yes' ? 'not ' : ''}skipped`],
              },
            },
          ],
        };
      }
    );
    await playTasks(scratch, plays);
  }
);

/** The drop-in the baseline writes for a unit. */
function dropIn(unit: string): { name: string; content: string } {
  const files = tasks('resources.yml').flatMap((task) =>
    Array.isArray(task['loop'])
      ? (task['loop'] as { dest?: string; content?: string }[])
      : []
  );
  const folder = `/etc/systemd/system/${unit}.d/`;
  const file = files.find((entry) => entry?.dest?.startsWith(folder));
  if (!file?.content)
    throw new Error(`The baseline writes no limits for ${unit}`);
  return { name: file.dest!.slice(folder.length), content: file.content };
}

const properties = (content: string): Record<string, string> =>
  Object.fromEntries(
    content.split('\n').flatMap((line) => {
      const [, name, value] = /^(\w+)=(.*)$/.exec(line) ?? [];
      return name ? [[name, value!]] : [];
    })
  );

const limits = (unit: string) => properties(dropIn(unit).content);

Then(
  'these get as much memory and swap as all agents together:',
  (_world, table: DataTable) => {
    for (const [unit] of table.raw())
      expect(limits(unit!)).toMatchObject({
        MemoryMax: '{{ resourceSafety.agentSlice.maxPercent }}%',
        MemorySwapMax: '{{ resourceSafety.agentSlice.swapMiB }}M',
      });
  }
);

Then('the system services keep memory while user work gives some back', () => {
  expect(limits('system.slice')).toEqual({
    MemoryLow: '{{ resourceSafety.systemReservedMiB }}M',
  });
  // What SSH and Tailscale keep is part of it.
  expect(
    policy.remoteAccessServices.length *
      policy.resourceSafety.remoteAccessReservedMiB
  ).toBeLessThanOrEqual(policy.resourceSafety.systemReservedMiB);
});

Then('one container gets less memory than the slice', () => {
  expect(limits('docker-.scope')).toEqual({
    MemoryMax: '{{ resourceSafety.containerMemoryMax }}',
  });
  const { containerMemoryMax, agentSlice } = policy.resourceSafety;
  expect(containerMemoryMax).toMatch(/^\d+%$/);
  expect(parseInt(containerMemoryMax)).toBeLessThan(agentSlice.maxPercent);
});

Then('a limit somebody gave a container stays when systemd reloads', () => {
  // Docker's own is a drop-in too, and the last one by name counts.
  expect(dropIn('docker-.scope').name < '50-MemoryMax.conf').toBe(true);
});

Then('the Docker engine keeps some memory whatever the others take', () => {
  const [declare] = between(
    'services.yml',
    'Declare unlimited automatic restart',
    'Declare unlimited automatic restart'
  ) as [Task];
  const { content } = declare['ansible.builtin.copy'] as { content: string };
  const [, docker] = content.split("{% if item == 'docker' %}");
  // MemoryLow would not do: it gives way once nothing else is left to take.
  expect(properties(docker!.split('{% endif %}')[0]!)).toEqual({
    Slice: 'user-docker.slice',
    MemoryMin: '{{ resourceSafety.dockerReservedMiB }}M',
    OOMScoreAdjust: '-1000',
  });
});
