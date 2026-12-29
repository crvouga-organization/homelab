import { expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';
import { machines, type MachinesWorld } from './world';

const { When, Then } = machines;
const ubuntu = resolve(import.meta.dir, '../../../ansible/ubuntu');

interface Step {
  name: string;
  block?: Step[];
  failed_when?: unknown;
  'ansible.builtin.import_tasks'?: string;
  [module: string]: unknown;
}

const lastSteps = new WeakMap<MachinesWorld, Step[]>();

When('the steps of the worker baseline are read', (world) => {
  const text = readFileSync(resolve(ubuntu, 'baseline.yml'), 'utf8');
  const [play] = parse(text) as [{ tasks: Step[] }];
  const last = play.tasks.at(-1)?.['ansible.builtin.import_tasks'] ?? '';
  world.text = last;
  lastSteps.set(
    world,
    parse(readFileSync(resolve(ubuntu, last), 'utf8')) as Step[]
  );
});

Then('the last of them limits the power of the GPU', (world) => {
  expect(world.text).toBe('tasks/gpu.yml');
});

Then('nothing it asks the GPU can fail the baseline', (world) => {
  const all = (steps: Step[]): Step[] =>
    steps.flatMap((step) => (step.block ? all(step.block) : [step]));
  const asking = all(lastSteps.get(world) ?? []).filter(
    (step) =>
      step['ansible.builtin.command'] ?? step['ansible.builtin.systemd_service']
  );
  expect(asking.length).toBeGreaterThan(0);
  for (const { name, failed_when } of asking)
    expect({ name, failed_when }).toEqual({ name, failed_when: false });
});

When('the worker user tasks are read', (world) => {
  world.text = readFileSync(
    resolve(import.meta.dir, '../../../ansible/ubuntu/tasks/user.yml'),
    'utf8'
  );
});

Then(
  'the designated user is added to the groups {string} and {string}',
  (world, first: string, second: string) => {
    const text = world.text ?? '';
    expect(text).toContain(
      'Grant the designated developer access to local GPUs'
    );
    expect(text).toContain(`groups: ${first},${second}`);
    expect(text).toContain('append: true');
  }
);
