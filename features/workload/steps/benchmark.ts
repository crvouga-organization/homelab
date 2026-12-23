import { expect } from 'bun:test';
import { benchmark, type Profile } from '../../../src/workload/benchmark';
import { openScope } from '../../../src/workload/report';
import {
  runBenchmark,
  syntheticPrompt,
  type RunnerServices,
} from '../../../src/workload/runner';
import type { DataTable } from '../../support/gherkin';
import { DAY, DAY_MS, workload, type WorkloadWorld } from './world';

/** Load tests, against an endpoint that is a function in this process and a
 * clock that jumps. */
const { Given, When, Then } = workload;

When(
  'the {string} benchmark of the last {string} is exported',
  (world, profile: Profile, window: string) => {
    const { scope, work } = openScope(world.store, {
      window,
      until: DAY + DAY_MS,
    });
    world.benchmark = benchmark(scope, work, profile);
  }
);
Then('it has these requests:', (world, expected: DataTable) => {
  const [header = []] = expected.raw();
  expect(
    world.benchmark!.requests.map((request) =>
      header.map((name) => String(request[name as 'at'] ?? '-'))
    )
  ).toEqual(expected.rows());
});
Then('it left out {int} request(s)', (world, count: number) => {
  expect(world.benchmark!.omitted).toBe(count);
});
Then(
  'it names neither {string} nor {string}',
  (world, a: string, b: string) => {
    expect(JSON.stringify(world.benchmark)).not.toContain(a);
    expect(JSON.stringify(world.benchmark)).not.toContain(b);
  }
);
Then('there is no such benchmark', (world) => {
  expect(world.benchmark).toBeNull();
});

/** Time passes only while something sleeps. */
class Clock {
  now = 0;
  private readonly sleepers: { at: number; wake: () => void }[] = [];
  sleep(ms: number): Promise<void> {
    return new Promise((wake) => {
      this.sleepers.push({ at: this.now + ms, wake });
    });
  }
  /** Runs until `done`, waking whoever is next once all else has settled. */
  async drive(done: () => boolean): Promise<void> {
    while (!done()) {
      for (let turn = 0; turn < 50; turn++) await Promise.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      this.sleepers.sort((a, b) => a.at - b.at);
      const next = this.sleepers.shift();
      if (!next) continue;
      this.now = Math.max(this.now, next.at);
      next.wake();
    }
  }
}

interface Endpoint {
  sent: { url: string; at: number; prompt: string; output: number }[];
  most: number;
}
const endpoints = new WeakMap<WorkloadWorld, Endpoint>();
const endpointOf = (world: WorkloadWorld): Endpoint => {
  const found = endpoints.get(world) ?? { sent: [], most: 0 };
  endpoints.set(world, found);
  return found;
};

function answering(world: WorkloadWorld, clock: Clock): RunnerServices {
  const endpoint = endpointOf(world);
  let active = 0;
  return {
    now: () => clock.now,
    sleep: (ms) => clock.sleep(ms),
    fetch: async (url, init) => {
      const body = JSON.parse(String(init.body)) as {
        messages: { content: string }[];
        max_tokens: number;
      };
      const prompt = body.messages[0]!.content;
      endpoint.sent.push({
        url,
        at: clock.now,
        prompt,
        output: body.max_tokens,
      });
      endpoint.most = Math.max(endpoint.most, ++active);
      await clock.sleep(1000);
      active--;
      const usage = {
        prompt_tokens: prompt.split(' ').length,
        completion_tokens: body.max_tokens,
      };
      return new Response(
        [
          `data: {"choices":[{"delta":{"content":"word"}}]}`,
          `data: ${JSON.stringify({ choices: [], usage })}`,
          'data: [DONE]',
          '',
        ].join('\n\n')
      );
    },
  };
}

async function send(world: WorkloadWorld, endpoint: string, limits: DataTable) {
  const given = limits.rowsHash();
  const clock = new Clock();
  let done = false;
  const running = runBenchmark(
    world.benchmark!,
    {
      endpoint,
      model: 'local',
      concurrency: Number(given['concurrency']),
      rate: Number(given['rate']),
      most: Number(given['requests'] ?? 1000),
      context: Number(given['context'] ?? 1_000_000),
      allowExternal: given['allow external'] === 'yes',
    },
    answering(world, clock)
  )
    .then((run) => (world.run = run))
    .catch((error: Error) => (world.failure = error.message))
    .finally(() => (done = true));
  await clock.drive(() => done);
  await running;
}
When('it is sent to {string} with:', send);

Then('the endpoint got {int} request(s)', (world, count: number) => {
  expect(endpointOf(world).sent).toHaveLength(count);
});
Then('at most {int} request(s) ran at once', (world, count: number) => {
  expect(endpointOf(world).most).toBe(count);
});
Then('they began at these seconds: {string}', (world, seconds: string) => {
  expect(
    endpointOf(world)
      .sent.map(({ at }) => at / 1000)
      .join(' ')
  ).toBe(seconds);
});
Then('the run reports:', (world, expected: DataTable) => {
  for (const [name, text] of Object.entries(expected.rowsHash()))
    expect([name, world.run![name as 'sent']]).toEqual([name, Number(text)]);
});
Then('it is refused with {string}', (world, code: string) => {
  expect(world.failure).toBe(code);
});

const prompts = new WeakMap<WorkloadWorld, string[]>();
Given('the made-up prompts of:', (world, table: DataTable) => {
  prompts.set(
    world,
    table
      .hashes()
      .map((row) =>
        syntheticPrompt(
          Number(row['session']),
          Number(row['epoch']),
          Number(row['tokens'])
        )
      )
  );
});
Then(
  'prompt {int} begins with all of prompt {int}',
  (world, longer: number, shorter: number) => {
    const made = prompts.get(world)!;
    expect(made[longer - 1]!.startsWith(made[shorter - 1]!)).toBe(true);
  }
);
Then(
  'prompts {int} and {int} differ within their first {int} words',
  (world, a: number, b: number, count: number) => {
    const [first, second] = [a, b].map((index) =>
      prompts.get(world)![index - 1]!.split(' ').slice(0, count).join(' ')
    );
    expect(first).not.toBe(second!);
  }
);
