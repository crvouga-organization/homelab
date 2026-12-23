import { expect } from 'bun:test';
import {
  hybrid,
  REASONS,
  type Gate,
  type Hybrid,
} from '../../../src/workload/hybrid';
import {
  accountsOf,
  needed,
  peakWeek,
} from '../../../src/workload/subscriptions';
import type { TracedRequest } from '../../../src/workload/trace';
import type { DataTable } from '../../support/gherkin';
import { assumptionsOf } from './facts';
import { rounded, sceneOf } from './planning';
import { workload, type WorkloadWorld } from './world';

/** Local GPUs with the cloud behind them, and what that leaves to pay. */
const { Given, When, Then } = workload;

const gates = new WeakMap<WorkloadWorld, Gate>();
const runs = new WeakMap<WorkloadWorld, Hybrid>();

Given('a gate that:', (world, about: DataTable) => {
  const given = about.rowsHash();
  const number = (name: string, usual: number) =>
    given[name] === undefined ? usual : Number(given[name]);
  gates.set(world, {
    gpus: 1,
    most: number('lets in at once', 64),
    patience: number('lets wait (s)', 0),
    reading: number('lets read (s)', 1000),
    commitment: number('commits of the cache', 1),
  });
});
When(
  '{int} GPU(s) with the cloud behind carry/carries it',
  (world, gpus: number) => {
    const { requests, engine } = sceneOf(world);
    runs.set(world, hybrid(requests, engine, { ...gates.get(world)!, gpus }));
  }
);
When(
  '{int} GPU(s) carry/carries it, trusted with session {int} alone',
  (world, gpus: number, session: number) => {
    const { requests, engine } = sceneOf(world);
    const gate = { ...gates.get(world)!, gpus };
    const trusted = (index: number) => requests[index]!.session === session;
    runs.set(world, hybrid(requests, engine, gate, trusted));
  }
);
Then('the requests went:', (world, expected: DataTable) => {
  const { went, cold } = runs.get(world)!;
  const found = sceneOf(world).requests.map(({ session, at }, index) => ({
    session: String(session),
    at: String(at / 1000),
    went: REASONS[went[index]!]!,
    cold: cold[index] ? 'yes' : 'no',
  }));
  expect(found).toEqual(expected.hashes() as typeof found);
});
Then('of the local requests:', (world, expected: DataTable) => {
  const run = runs.get(world)!;
  for (const [name, text] of Object.entries(expected.rowsHash())) {
    const value = name
      .split('.')
      .reduce<unknown>(
        (part, key) => (part as Record<string, unknown>)[key],
        run
      );
    expect([name, rounded(value as number)]).toEqual([name, text]);
  }
});
Then(
  'for {int} made-up workloads every request goes somewhere and nothing waits longer than allowed',
  (_world, count: number) => {
    let state = 11;
    const random = (most: number) => {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0;
      return (state >>> 8) % most;
    };
    for (let round = 0; round < count; round++) {
      const requests = Array.from(
        { length: 80 },
        (_, index): TracedRequest => ({
          session: random(12),
          parent: null,
          at: index * random(2000),
          delay: random(400_000),
          prompt: 1 + random(20_000),
          cached: 0,
          epoch: random(2),
          base: null,
          warm: 0,
          output: 1 + random(200),
          reasoning: null,
          service: 1 + random(5000),
        })
      ).sort((a, b) => a.at - b.at);
      const patience = random(10);
      const run = hybrid(
        requests,
        {
          cacheTokens: 30_000 + random(60_000),
          sequenceTokens: random(500),
          longest: 25_000,
          maxSequences: 8,
          resumable: 8 + random(4),
          speed: {
            decode: [
              [1, 50],
              [4, 120],
            ],
            prefill: [[100, 9000]],
            context: random(3) * 1e-7,
          },
        },
        {
          gpus: 1 + random(3),
          most: 1 + random(8),
          patience,
          reading: 1 + random(10),
          commitment: 1,
        }
      );
      const local = run.went.filter((went) => !went).length;
      expect(run.queue?.count ?? 0).toBe(local);
      expect(run.queue?.max ?? 0).toBeLessThanOrEqual(patience + 1e-6);
      expect(run.busy).toBeLessThanOrEqual(1 + 1e-9);
      run.cold.forEach((cold, index) => {
        if (cold) expect(run.went[index]).toBeGreaterThan(0);
      });
    }
  }
);

Then(
  'a dearest week of {float} dollars with {float} headroom needs:',
  (world, week: number, headroom: number, expected: DataTable) => {
    const { subscriptions } = assumptionsOf(world);
    const found = expected.hashes().map(({ provider }) => {
      const accounts = accountsOf(
        subscriptions,
        provider === 'all' ? undefined : provider
      );
      const left = accounts && needed(accounts, week, headroom);
      return {
        provider: provider!,
        kept: rounded(left?.kept ?? null),
        short: rounded(left?.short ?? null),
        'saved (USD)': rounded(left?.savedUsd ?? null),
      };
    });
    expect(found).toEqual(expected.hashes() as typeof found);
  }
);
Then(
  'days that cost {string} have a dearest week of {float}',
  (_world, days: string, week: number) => {
    expect(peakWeek(Float64Array.from(days.split(' '), Number))).toBe(week);
  }
);
