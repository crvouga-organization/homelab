import { expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { machines } from './world';

const { When, Then } = machines;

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
