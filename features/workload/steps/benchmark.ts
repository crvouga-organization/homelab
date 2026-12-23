import { expect } from 'bun:test';
import { benchmark, type Profile } from '../../../src/workload/benchmark';
import { openScope } from '../../../src/workload/report';
import {
  runBenchmark,
  shareOf,
  wordsPerToken,
  type RunnerServices,
} from '../../../src/workload/runner';
import { Prompts, type Prompted } from '../../../src/workload/prompts';
import { sweep } from '../../../src/workload/sweep';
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
      header.map((name) =>
        name === 'base'
          ? request.base
            ? `${request.base.stream} + ${request.base.tokens}`
            : '-'
          : String(request[name as 'at'] ?? '-')
      )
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
  /** What `/metrics` answers, in turn. */
  metrics: string[];
  /** How its tokenizer counts. */
  perWord: number;
  template: number;
}
const endpoints = new WeakMap<WorkloadWorld, Endpoint>();
const endpointOf = (world: WorkloadWorld): Endpoint => {
  const found = endpoints.get(world) ?? {
    sent: [],
    most: 0,
    metrics: [],
    perWord: 1,
    template: 0,
  };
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
      if (init.method === 'GET') {
        const text = endpoint.metrics.shift();
        return new Response(text ?? '', { status: text ? 200 : 404 });
      }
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
      const words = prompt ? prompt.split(' ').length : 0;
      const usage = {
        prompt_tokens: Math.round(words * endpoint.perWord) + endpoint.template,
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

/** Runs something against the endpoint until it is done. */
async function driven<T>(
  world: WorkloadWorld,
  start: (services: RunnerServices) => Promise<T>
): Promise<T | undefined> {
  const clock = new Clock();
  let done = false;
  let result: T | undefined;
  const running = start(answering(world, clock))
    .then((value) => (result = value))
    .catch((error: Error) => (world.failure = error.message))
    .finally(() => (done = true));
  await clock.drive(() => done);
  await running;
  return result;
}

function optionsOf(endpoint: string, limits: DataTable) {
  const given = limits.rowsHash();
  return {
    endpoint,
    model: 'local',
    concurrency: Number(given['concurrency']),
    rate: Number(given['rate'] ?? 1000),
    most: Number(given['requests'] ?? 1000),
    context: Number(given['context'] ?? 1_048_576),
    replicas: Number(given['replicas'] ?? 1),
    allowExternal: given['allow external'] === 'yes',
  };
}

async function send(world: WorkloadWorld, endpoint: string, limits: DataTable) {
  const run = await driven(world, (services) =>
    runBenchmark(world.benchmark!, optionsOf(endpoint, limits), services)
  );
  if (run) world.run = run;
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
    expect([
      name,
      name
        .split('.')
        .reduce<unknown>(
          (value, key) => (value as Record<string, unknown>)[key],
          world.run
        ),
    ]).toEqual([name, text === '-' ? null : Number(text)]);
});
Then('it is refused with {string}', (world, code: string) => {
  expect(world.failure).toBe(code);
});

Given(
  'the endpoint counts {float} tokens a word and {int} for its template',
  (world, perWord: number, template: number) => {
    Object.assign(endpointOf(world), { perWord, template });
  }
);
Given('the engine says of itself:', (world, texts: DataTable) => {
  const columns = texts.hashes();
  for (const when of ['before', 'after'])
    endpointOf(world).metrics.push(
      columns.map((row) => `${row['metric']} ${row[when]}`).join('\n')
    );
});

const words = new WeakMap<WorkloadWorld, number>();
When('its words are counted', async (world) => {
  const found = await driven(world, (services) =>
    wordsPerToken(
      optionsOf('http://127.0.0.1/v1', { rowsHash: () => ({}) } as DataTable),
      services
    )
  );
  words.set(world, found!);
});
Then('{float} words make a token', (world, count: number) => {
  expect(words.get(world)).toBeCloseTo(count, 6);
});

const cells = new WeakMap<WorkloadWorld, Awaited<ReturnType<typeof sweep>>>();
When('{string} is swept with:', async (world, endpoint: string, limits) => {
  const found = await driven(world, (services) =>
    sweep(optionsOf(endpoint, limits as DataTable), services, 1)
  );
  if (found) cells.set(world, found);
});
Then('the sweep ran these cells:', (world, expected: DataTable) => {
  expect(
    cells
      .get(world)!
      .map(({ context, concurrency, skipped }) => [
        String(context / 1024),
        String(concurrency),
        skipped ?? 'ran',
      ])
  ).toEqual(expected.rows());
});
Then(
  'each prompt was sent twice, the second time {int} tokens longer',
  (world, more: number) => {
    const { sent } = endpointOf(world);
    for (let index = 0; index < sent.length; index += 2) {
      const [first, second] = [sent[index]!.prompt, sent[index + 1]!.prompt];
      expect(second.startsWith(first)).toBe(true);
      expect(second.split(' ').length - first.split(' ').length).toBe(more);
    }
  }
);

const prompts = new WeakMap<WorkloadWorld, string[]>();
Given('the made-up prompts of:', (world, table: DataTable) => {
  const requests = table.hashes().map((row): Prompted => {
    const [stream, tokens] = (row['begins with'] ?? '-').split(' + ');
    return {
      session: Number(row['session']),
      epoch: Number(row['epoch']),
      prompt: Number(row['tokens']),
      base: tokens ? { stream: stream!, tokens: Number(tokens) } : null,
    };
  });
  const made = new Prompts(requests);
  prompts.set(
    world,
    requests.map((request) => made.of(request))
  );
});
Then(
  'prompts {int} and {int} share exactly their first {int} words',
  (world, a: number, b: number, count: number) => {
    const [first, second] = [a, b].map((index) =>
      prompts.get(world)![index - 1]!.split(' ')
    );
    expect(first!.slice(0, count)).toEqual(second!.slice(0, count));
    // Words repeat by chance; ten in a row do not.
    expect(first!.slice(count, count + 10)).not.toEqual(
      second!.slice(count, count + 10)
    );
  }
);
Then(
  'one of {int} replicas gets the sessions {string}',
  (world, replicas: number, sessions: string) => {
    const mine = shareOf(world.benchmark!.requests, replicas);
    expect([...new Set(mine.map(({ session }) => session))].join(' ')).toBe(
      sessions
    );
  }
);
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
