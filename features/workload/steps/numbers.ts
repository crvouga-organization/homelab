import { expect } from 'bun:test';
import {
  buckets,
  durations,
  overlap,
  total,
  union,
  type Interval,
} from '../../../src/workload/intervals';
import { grown, slotsFor, waits, quantile } from '../../../src/workload/queue';
import { fact, type Fact } from '../../../src/workload/schema';
import {
  quantileHeld,
  summarize,
  summarizeTime,
} from '../../../src/workload/statistics';
import { WorkloadStore } from '../../../src/workload/store';
import type { DataTable } from '../../support/gherkin';
import { workload } from './world';

/** Rules that hold for any input, tried on made-up ones. Each is compared with
 * the slow, obvious way to the same answer. The seed is the number of the
 * try, so a failure can be repeated. */
const { Then } = workload;

type Random = (below: number) => number;
function random(seed: number): Random {
  let state = (seed + 1) * 0x9e3779b1;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
}
const intervals = (next: Random, count: number): Interval[] =>
  Array.from({ length: count }, () => {
    const start = next(200);
    return [start, start + 1 + next(60)] as const;
  });
const LENGTH = 300;

Then(
  'for {int} made-up schedules the concurrency at every instant is a plain count',
  (_world, tries: number) => {
    for (let seed = 0; seed < tries; seed++) {
      const next = random(seed);
      const found = intervals(next, next(30));
      const steps = overlap(found);
      const held = new Map<number, number>();
      let sum = 0;
      for (let at = 0; at < LENGTH; at++) {
        const count = found.filter(
          ([from, to]) => from <= at && at < to
        ).length;
        held.set(count, (held.get(count) ?? 0) + 1);
        sum += count;
      }
      expect(durations(steps, [0, LENGTH])).toEqual(
        [...held]
          .sort(([a], [b]) => a - b)
          .map(([value, ms]) => ({ value, ms }))
      );
      const means = buckets(steps, [0, LENGTH], 50);
      expect(means.reduce((a, b) => a + b, 0) * 50).toBeCloseTo(sum, 6);
      const covered = Array.from({ length: LENGTH }, (_, at) => at).filter(
        (at) => found.some(([from, to]) => from <= at && at < to)
      );
      expect(total(union(found))).toBe(covered.length);
    }
  }
);

Then(
  'for {int} made-up samples every percentile is the one a sorted list gives',
  (_world, tries: number) => {
    for (let seed = 0; seed < tries; seed++) {
      const next = random(seed);
      const samples = Array.from({ length: 1 + next(60) }, () => ({
        value: next(40),
        ms: next(5),
      }));
      const spread = samples
        .flatMap(({ value, ms }) => Array<number>(ms).fill(value))
        .sort((a, b) => a - b);
      const at = (share: number) =>
        spread[Math.max(0, Math.ceil(share * spread.length) - 1)]!;
      const byTime = summarizeTime(samples);
      const plain = summarize(spread);
      if (!spread.length) {
        expect([byTime, plain]).toEqual([null, null]);
        continue;
      }
      for (const [name, share] of [
        ['median', 0.5],
        ['p90', 0.9],
        ['p95', 0.95],
        ['p99', 0.99],
        ['max', 1],
      ] as const) {
        expect([seed, name, byTime![name]]).toEqual([seed, name, at(share)]);
        expect(plain![name]).toBe(at(share));
        expect(
          quantileHeld(
            Float64Array.from(samples, ({ value }) => value),
            Float64Array.from(samples, ({ ms }) => ms),
            share
          )
        ).toBe(at(share));
      }
      expect(byTime!.mean).toBeCloseTo(plain!.mean, 9);
    }
  }
);

Then(
  'for {int} made-up queues no request waits while a slot is free, and one slot fewer misses the target',
  (_world, tries: number) => {
    for (let seed = 0; seed < tries; seed++) {
      const next = random(seed);
      const arrivals = Array.from({ length: 1 + next(40) }, () => ({
        at: next(100),
        service: 1 + next(30),
      })).sort((a, b) => a.at - b.at || a.service - b.service);
      const slots = 1 + next(5);
      const waited = waits(arrivals, slots);
      const runs = arrivals.map(({ at, service }, index): Interval => [
        at + waited[index]!,
        at + waited[index]! + service,
      ]);
      arrivals.forEach(({ at }, index) => {
        if (!waited[index]) return;
        // The instant before it started, every slot was taken.
        const before = at + waited[index]! - 1;
        expect(
          runs.filter(([from, to]) => from <= before && before < to)
        ).toHaveLength(slots);
      });
      const load = grown(arrivals, 2);
      const target = { wait: 3, share: 0.9 };
      const enough = slotsFor(load, target);
      expect(quantile(waits(load, enough), 0.9)).toBeLessThanOrEqual(3);
      if (enough > 1)
        expect(quantile(waits(load, enough - 1), 0.9)).toBeGreaterThan(3);
    }
  }
);

function madeUp(next: Random): Fact {
  const key = String(next(6));
  const session = `s${next(3)}`;
  const start = 1000 + next(50);
  if (next(2))
    return fact.parse({
      kind: 'tool',
      key,
      session,
      source: 'claude',
      name: 'Bash',
      category: 'shell',
      start,
      startBasis: 'observed',
      end: next(3) ? start + next(20) : null,
      failed: next(2) ? next(2) === 1 : null,
      added: next(2) ? next(9) : null,
      removed: null,
    });
  const known = next(4) > 0;
  return fact.parse({
    kind: 'request',
    key,
    session,
    source: 'claude',
    model: 'm',
    effort: null,
    start: known ? start : null,
    startBasis: known ? 'observed' : null,
    first: null,
    end: start + 1 + next(20),
    calls: 1,
    uncached: next(100),
    cached: next(100),
    cacheWrite: 0,
    output: next(100),
    reasoning: null,
    context: next(100),
    cost: null,
  });
}

Then(
  'for {int} made-up histories any order and any repetition of the facts gives the same store',
  (_world, tries: number) => {
    const dump = (facts: Fact[]) => {
      const store = new WorkloadStore(':memory:');
      for (const entry of facts) store.put(entry, 'worker-one');
      const found = JSON.stringify(store.dump());
      store.close();
      return found;
    };
    for (let seed = 0; seed < tries; seed++) {
      const next = random(seed);
      const facts = Array.from({ length: 2 + next(12) }, () => madeUp(next));
      const mixed = [...facts, ...facts]
        .map((entry) => ({ entry, order: next(1e6) }))
        .sort((a, b) => a.order - b.order)
        .map(({ entry }) => entry);
      expect([seed, dump(mixed)]).toEqual([seed, dump(facts)]);
    }
  }
);

Then(
  'samples of {string} have these figures:',
  (_world, values: string, expected: DataTable) => {
    const summary = summarize(values.split(' ').map(Number))!;
    for (const [name, figure] of Object.entries(expected.rowsHash()))
      expect([name, summary[name as 'mean']]).toEqual([name, Number(figure)]);
  }
);
