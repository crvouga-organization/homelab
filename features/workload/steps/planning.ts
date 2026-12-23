import { expect } from 'bun:test';
import { judge, readEngine, readMetrics } from '../../../src/workload/engine';
import { cacheSize, cachesOf } from '../../../src/workload/memory';
import { speedOf } from '../../../src/workload/replay';
import {
  promptSeconds,
  simulate,
  streamSpeed,
  type Engine,
  type Plan,
  type Replay,
  type Speed,
} from '../../../src/workload/simulate';
import type { TracedRequest } from '../../../src/workload/trace';
import type { DataTable } from '../../support/gherkin';
import { assumptionsOf } from './facts';
import { workload, type WorkloadWorld } from './world';

/** Memory, replays and engines: numbers in, numbers out. */
const { Given, When, Then } = workload;

export const rounded = (value: number | null) =>
  value === null ? '-' : String(Number(value.toPrecision(5)));

Then('the KV cache takes:', (world, expected: DataTable) => {
  const assumptions = assumptionsOf(world);
  const found = expected.hashes().map((row) => {
    const model = assumptions.models.find(({ name }) => name === row['model'])!;
    const cache = cachesOf(model, assumptions).find(
      ({ name }) => name === row['cache']
    )!;
    const size = cacheSize(model, cache);
    return {
      model: row['model'],
      cache: row['cache'],
      formula: rounded(size.formula),
      engine: rounded(size.engine),
      planned: rounded(size.planned),
      'per request (MiB)': rounded(size.perSequence / 2 ** 20),
    };
  });
  expect(found).toEqual(expected.hashes() as typeof found);
});
Then('each recent model names the commit it was read from', (world) => {
  const recent = assumptionsOf(world).models.filter(({ checked }) => checked);
  expect(recent.length).toBeGreaterThan(0);
  for (const { revision, caches, variants } of recent) {
    expect(revision).toMatch(/^[0-9a-f]{40}$/);
    if (!caches) continue;
    for (const variant of variants)
      expect(variant.revision).toMatch(/^[0-9a-f]{40}$/);
  }
});

interface Scene {
  engine: Engine;
  requests: TracedRequest[];
  replay?: Replay;
}
const scenes = new WeakMap<WorkloadWorld, Scene>();
export const sceneOf = (world: WorkloadWorld): Scene => {
  const known = scenes.get(world) ?? {
    engine: {
      cacheTokens: 1000,
      sequenceTokens: 0,
      longest: 1000,
      maxSequences: 64,
      speed: { decode: [[1, 10]], prefill: [[1, 100]] },
    },
    requests: [],
  };
  scenes.set(world, known);
  return known;
};
const points = (text: string): [number, number][] =>
  text.split(', ').map((point) => {
    const [at, speed] = point.split(': ').map(Number);
    return [at!, speed!];
  });

Given('replicas that:', (world, about: DataTable) => {
  const given = about.rowsHash();
  const { engine } = sceneOf(world);
  const set = (name: string, use: (text: string) => void) => {
    if (given[name] !== undefined) use(given[name]);
  };
  set('hold tokens', (text) => {
    engine.cacheTokens = Number(text);
    engine.longest = Number(text);
  });
  set('run at once', (text) => (engine.maxSequences = Number(text)));
  set('need besides for each', (text) => {
    engine.sequenceTokens = Number(text);
    engine.longest = engine.cacheTokens - Number(text);
  });
  set('take besides for each token of context', (text) => {
    engine.speed = { ...engine.speed, context: Number(text) };
  });
  set('take at most', (text) => (engine.longest = Number(text)));
  set(
    'write',
    (text) => (engine.speed = { ...engine.speed, decode: points(text) })
  );
  set(
    'read',
    (text) => (engine.speed = { ...engine.speed, prefill: points(text) })
  );
});
Given('this work:', (world, table: DataTable) => {
  sceneOf(world).requests = table.hashes().map((row): TracedRequest => {
    const [stream, tokens] = (row['base'] ?? '-').split(' + ');
    return {
      session: Number(row['session']),
      parent: null,
      at: Number(row['at']) * 1000,
      delay:
        row['delay'] && row['delay'] !== '-'
          ? Number(row['delay']) * 1000
          : null,
      prompt: Number(row['prompt']),
      cached: 0,
      epoch: Number(row['epoch'] ?? 0),
      base: tokens ? { stream: stream!, tokens: Number(tokens) } : null,
      warm: 0,
      output: Number(row['output']),
      reasoning: null,
      service: Number(row['recorded'] ?? 1) * 1000,
    };
  });
});
When(
  '{int} replica(s) with {string} routing carry/carries it',
  (world, replicas: number, routing: Plan['routing']) => {
    const scene = sceneOf(world);
    scene.replay = simulate(scene.requests, scene.engine, {
      replicas,
      routing,
      order: 'arrival',
    })!;
  }
);
When(
  '{int} replica(s) carry/carries it, the longest cached prefix first',
  (world, replicas: number) => {
    const scene = sceneOf(world);
    scene.replay = simulate(scene.requests, scene.engine, {
      replicas,
      routing: 'cache-aware',
      order: 'prefix',
    })!;
  }
);
Then('the replay says:', (world, expected: DataTable) => {
  const { replay } = sceneOf(world);
  for (const [name, text] of Object.entries(expected.rowsHash())) {
    const value = name
      .split('.')
      .reduce<unknown>(
        (part, key) => (part as Record<string, unknown>)[key],
        replay
      );
    expect([name, rounded(value as number)]).toEqual([name, text]);
  }
});
Then(
  'for {int} made-up workloads every request is served once and no cache is overfull',
  (_world, count: number) => {
    let state = 7;
    const random = (most: number) => {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0;
      return (state >>> 8) % most;
    };
    for (let round = 0; round < count; round++) {
      const requests = Array.from({ length: 60 }, (_, index): TracedRequest => {
        const session = random(8);
        return {
          session,
          parent: null,
          at: index * random(2000),
          delay: random(3000),
          prompt: 1 + random(700),
          cached: 0,
          epoch: random(2),
          base:
            session % 3
              ? { stream: `f${session % 2}`, tokens: 1 + random(400) }
              : null,
          warm: 0,
          output: 1 + random(200),
          reasoning: null,
          service: 1000,
        };
      }).sort((a, b) => a.at - b.at);
      const engine: Engine = {
        cacheTokens: 1000 + random(1500),
        sequenceTokens: random(50),
        longest: 900,
        maxSequences: 1 + random(6),
        speed: {
          decode: [
            [1, 50],
            [4, 120],
          ],
          prefill: [[100, 900]],
        },
      };
      for (const routing of [
        'cache-aware',
        'session',
        'round-robin',
      ] as const) {
        const replay = simulate(requests, engine, {
          replicas: 1 + random(3),
          routing,
          order: random(2) ? 'prefix' : 'arrival',
        })!;
        expect(replay.requests).toBe(60);
        expect(replay.peakCache).toBeLessThanOrEqual(1);
        expect(replay.hitRate).toBeLessThan(1);
        expect(replay.queue!.max).toBeGreaterThanOrEqual(0);
      }
    }
  }
);

Then(
  'a speed that writes {string} gives one of {int} streams {float} tokens a second',
  (_world, decode: string, streams: number, speed: number) => {
    expect(
      streamSpeed({ decode: points(decode), prefill: [] }, streams)
    ).toBeCloseTo(speed, 6);
  }
);
Then(
  'a speed that reads {string} takes {float} s for {int} tokens of which {int} are cached',
  (
    _world,
    prefill: string,
    seconds: number,
    prompt: number,
    cached: number
  ) => {
    expect(
      promptSeconds({ decode: [], prefill: points(prefill) }, prompt, cached)
    ).toBeCloseTo(seconds, 6);
  }
);

const speeds = new WeakMap<WorkloadWorld, Speed | null>();
When(
  'speeds for prompts of about {int} tokens come from:',
  (world, usual: number, table: DataTable) => {
    const number = (text: string | undefined) =>
      text === undefined || text === '-' ? null : Number(text);
    speeds.set(
      world,
      speedOf(
        table.hashes().map((row) => ({
          hardware: 'a',
          model: 'b',
          precision: 'c',
          concurrency: number(row['at once']),
          promptTokens: number(row['prompt']),
          decode: number(row['decode']),
          prefill: number(row['prefill']),
        })),
        usual
      )
    );
  }
);
Then('it writes {string} and reads {string}', (world, decode, prefill) => {
  const text = (list: Speed['decode']) =>
    list.map(([at, speed]) => `${at}: ${speed}`).join(', ');
  const speed = speeds.get(world)!;
  expect([text(speed.decode), text(speed.prefill)]).toEqual([
    decode as string,
    prefill as string,
  ]);
});
Then('there is no speed', (world) => {
  expect(speeds.get(world)).toBeNull();
});

Then(
  'the engine {string} is {string} because {string}',
  (_world, line: string, rules: string, reason: string) => {
    const found = judge(line.split(' '));
    expect(found.rules).toBe(rules as 'verified');
    if (reason === '-') expect(found.reasons).toEqual([]);
    else expect(found.reasons.join('; ')).toContain(reason);
  }
);
Then('a machine that prints this has:', (_world, text: string) => {
  const [output, expected] = text.split('\n---\n');
  const { gpus, used, rules, reasons } = readEngine(output!);
  expect(
    [
      `gpus ${gpus.map(({ name }) => name).join(', ') || 'none'}`,
      `used ${used === null ? 'unknown' : used}`,
      `rules ${rules}`,
      ...reasons,
    ].join('\n')
  ).toBe(expected!);
  expect(JSON.stringify(reasons)).not.toContain('secret');
});
Then('metrics are read:', (_world, text: string) => {
  const [output, expected] = text.split('\n---\n');
  expect(
    Object.entries(readMetrics(output!))
      .flatMap(([name, value]) => (value === null ? [] : [`${name} ${value}`]))
      .join('\n')
  ).toBe(expected!);
});
