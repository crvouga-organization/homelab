import { expect } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  attemptTask,
  checkTask,
  draftTasks,
  type Attempt,
  type EvaluationServices,
  type Task,
  type TaskSet,
} from '../../../src/workload/evaluation';
import { failed, succeeded } from '../../support/commands';
import { workload, type WorkloadWorld } from './world';

/** Tasks in a sandbox that is a function here, by a model that is another. */
const { Given, When, Then } = workload;

const CHANGE = 'make the change';
const SOLVE = 'cp -a /answer/. .';

interface Scene {
  /** What the model says to run, or null for one that does not answer. */
  runs: string | null;
  endless: boolean;
  asked: string[];
  verdict?: string;
  attempt?: Attempt;
  drafted?: TaskSet | null;
}
const scenes = new WeakMap<WorkloadWorld, Scene>();
const sceneOf = (world: WorkloadWorld): Scene => {
  const scene = scenes.get(world) ?? { runs: null, endless: false, asked: [] };
  scenes.set(world, scene);
  return scene;
};

const task: Task = {
  id: 'app-1',
  repository: 'example/app',
  merged: 'a'.repeat(40),
  description: 'Fix it',
  tests: ['src/a.test.ts'],
  setup: 'install everything',
  test: 'run {tests}',
  checked: 'valid',
};

const commandOf = (command: string[]) => command.at(-1)!;

Given(
  'a task whose tests {word} before the change and {word} after it',
  (world, before: string, after: string) => {
    let changed = false;
    world.commands.otherwise = succeeded();
    world.commands.answer('gh repo clone', (command) => {
      mkdirSync(command[4]!, { recursive: true });
      return succeeded();
    });
    world.commands.answer(
      ([program]) => program === 'bwrap',
      (command) => {
        const line = commandOf(command);
        if (line === SOLVE || line === CHANGE) changed = true;
        if (!line.endsWith("run 'src/a.test.ts'")) return succeeded('done');
        return (changed ? after : before) === 'pass' ? succeeded() : failed();
      }
    );
  }
);
Given('its setup fails', (world) => {
  world.commands.answer(
    (command) => commandOf(command) === task.setup,
    failed()
  );
});

const inside = (world: WorkloadWorld): EvaluationServices => {
  const scene = sceneOf(world);
  return {
    root: join(world.root, 'evaluation'),
    run: world.commands.run,
    tools: { path: ['/tools/bin'], mounts: ['/tools'] },
    benchmark: {
      now: () => 0,
      sleep: () => Promise.resolve(),
      fetch: (_url, init) => {
        scene.asked.push(String(init.body));
        if (scene.runs === null)
          return Promise.resolve(new Response('', { status: 500 }));
        const more = scene.endless || scene.asked.length === 1;
        const call = {
          id: 'c1',
          function: {
            name: 'shell',
            arguments: JSON.stringify({ command: scene.runs }),
          },
        };
        const message = more
          ? { role: 'assistant', content: null, tool_calls: [call] }
          : { role: 'assistant', content: 'Done.' };
        return Promise.resolve(
          Response.json({
            choices: [{ message }],
            usage: { completion_tokens: 7 },
          })
        );
      },
    },
  };
};

When('the task is checked', async (world) => {
  sceneOf(world).verdict = await checkTask(task, inside(world));
});
Then('it is {string}', (world, verdict: string) => {
  expect(sceneOf(world).verdict).toBe(verdict);
});

Given('a model that runs {string} and says it is done', (world, command) => {
  sceneOf(world).runs = command as string;
});
Given('a model that runs {string} for ever', (world, command) => {
  Object.assign(sceneOf(world), { runs: command, endless: true });
});
Given('a model that does not answer', (world) => {
  sceneOf(world).runs = null;
});
When('the model does the task', async (world) => {
  sceneOf(world).attempt = await attemptTask(
    task,
    { endpoint: 'http://127.0.0.1/v1', model: 'm', turns: 5, minutes: 1 },
    inside(world)
  );
});
Then(
  'the attempt is {string} after {int} request(s)',
  (world, what: string, requests: number) => {
    const { attempt } = sceneOf(world);
    const found = attempt!.invalid
      ? 'invalid'
      : attempt!.resolved
        ? 'resolved'
        : 'not resolved';
    expect([found, attempt!.requests]).toEqual([what, requests]);
  }
);
Then('the model never saw the answer', (world) => {
  const lines = world.commands.ran(([program]) => program === 'bwrap');
  const own = lines.filter((command) => commandOf(command) === CHANGE);
  expect(own).toHaveLength(1);
  expect(own.flat()).not.toContain('/answer');
  expect(sceneOf(world).asked.join()).not.toContain('a'.repeat(40));
});
Then(
  'its commands had no network, no home and no other files of this user',
  (world) => {
    const [own] = world.commands.ran(
      (command) => commandOf(command) === CHANGE
    );
    expect(own).toContain('--unshare-all');
    expect(own).toContain('--clearenv');
    expect(own).not.toContain('--share-net');
    const mounted = own!.flatMap((argument, index) =>
      /^--(ro-)?bind(-try)?$/.test(argument) ? [own![index + 1]!] : []
    );
    // Sorted on both sides: where the temporary directory is differs.
    expect(mounted.sort()).toEqual(
      [
        '/etc/group',
        '/etc/passwd',
        '/etc/ssl',
        '/tools',
        '/usr',
        join(world.root, 'evaluation/work/app-1'),
      ].sort()
    );
  }
);

Given(
  'GitHub says pull request {int} changed {string}',
  (world, number: number, files: string) => {
    const at = `pulls/${number}`;
    world.commands
      .answer(
        at,
        succeeded(
          JSON.stringify({
            title: 'A change',
            body: 'Why.',
            merge_commit_sha: 'b'.repeat(40),
          })
        )
      )
      .answer(
        `${at}/files`,
        succeeded(
          JSON.stringify(
            files
              .split(' ')
              .map((filename) => ({ filename, status: 'modified' }))
          )
        )
      );
  }
);
When('{int} tasks are drafted', async (world, count: number) => {
  sceneOf(world).drafted = await draftTasks(
    world.store,
    world.commands.run,
    count
  );
});
When(
  '{int} tasks of {string} are drafted',
  async (world, count: number, source: string) => {
    sceneOf(world).drafted = await draftTasks(
      world.store,
      world.commands.run,
      count,
      source
    );
  }
);
Then('the tasks are {string}', (world, ids: string) => {
  expect(
    sceneOf(world)
      .drafted!.tasks.map(({ id }) => id)
      .join(' ')
  ).toBe(ids);
});
Then(
  'task {string} is tested with {string} over {string}',
  (world, id: string, test: string, tests: string) => {
    const found = sceneOf(world).drafted!.tasks.find((task) => task.id === id)!;
    expect([found.test, found.tests.join(' ')]).toEqual([test, tests]);
  }
);
