import { expect } from 'bun:test';
import { parseDefinition } from '../../../src/definition';
import { upsCheck, upsHost, upsShared } from '../../../src/ups';
import { failed, succeeded } from '../../support/commands';
import { exampleFleet } from '../../support/fleet';
import { machines, type MachinesWorld } from './world';

const { Given, When, Then } = machines;

const NOW = Date.parse('2026-12-29T12:00:00Z');
const REPORT = 'cat /run/homelab-ups/status.json';

/** What a scenario arranges, and what a worker is told about its UPS. */
interface Ups {
  fed: string[];
  asked: string | null;
  answers: boolean;
  /** As ups.py leaves it (ansible/ubuntu/tests/test_ups.py). */
  report: Record<string, unknown>;
}
const states = new WeakMap<MachinesWorld, Ups>();
const at = (world: MachinesWorld): Ups => {
  const state = states.get(world) ?? {
    fed: [],
    asked: null,
    answers: false,
    report: {},
  };
  states.set(world, state);
  return state;
};
const leave = (world: MachinesWorld, report: Record<string, unknown>) => {
  at(world).report = report;
  world.commands.answer(REPORT, succeeded(JSON.stringify(report)));
};

Given(
  'a UPS plugged into {string} that feeds {string}',
  (world, plugged: string, fed: string) => {
    at(world).fed = fed.split(', ');
    expect(at(world).fed).toContain(plugged);
  }
);
When('{string} is told about its UPS', (world, id: string) => {
  const state = at(world);
  const written = exampleFleet();
  for (const worker of written['workers'] as Record<string, unknown>[])
    if (state.fed.includes(worker['id'] as string))
      worker['ups'] = 'worker-two';
  const fleet = parseDefinition(written);
  state.asked = upsHost(fleet, id);
  state.answers = upsShared(fleet, id);
});
Then('it asks {string} what the UPS says', (world, asked: string) => {
  expect(at(world).asked ?? 'nobody').toBe(asked);
});
Then(/^it (answers|does not answer) other workers$/, (world, does: string) => {
  expect(at(world).answers).toBe(does === 'answers');
});

/** `OL CHRG, battery 100%, 2550 s left, load 31%`, or how long it said
 * nothing. */
Given(
  'the UPS said {string} to the guard of a worker',
  (world, says: string) => {
    const number = (pattern: RegExp) => {
      const found = pattern.exec(says)?.[1];
      return found === undefined ? null : Number(found);
    };
    const silent = number(/^nothing for (\d+) seconds$/);
    leave(world, {
      sampledAt: NOW / 1000 - 15,
      unseenSeconds: silent ?? 0,
      ups:
        silent === null
          ? {
              flags: says.split(',')[0]!.split(' '),
              charge: number(/battery (\d+)%/),
              seconds: number(/(\d+) s left/),
              load: number(/load (\d+)%/),
            }
          : null,
      state: {},
    });
  }
);
Given('the guard paused the work of the worker', (world) => {
  leave(world, {
    ...at(world).report,
    state: { paused: { since: 1000, units: ['docker.service'] } },
  });
});
Given(/^the guard of a worker left (.+)$/, (world, what: string) => {
  if (what === 'no report') world.commands.answer(REPORT, failed());
  else if (what === 'a report that is damaged')
    world.commands.answer(REPORT, succeeded('{"sampledAt": 17'));
  else {
    const minutes = Number(/^a report of (\d+) minutes ago$/.exec(what)![1]);
    leave(world, {
      sampledAt: NOW / 1000 - minutes * 60,
      unseenSeconds: 0,
      ups: { flags: ['OL'], charge: 100, seconds: 3600, load: 20 },
      state: {},
    });
  }
});
When('the UPS of the worker is checked', async (world) => {
  world.checks = [await upsCheck(world.commands.run, 'worker-one', NOW)];
});
When('the UPS of a worker that declares none is checked', async (world) => {
  world.checks = [await upsCheck(world.commands.run, undefined, NOW)];
});
