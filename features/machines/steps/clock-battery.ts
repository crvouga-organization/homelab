import { clockBatteryCheck } from '../../../src/clock-battery';
import type { PowerLossTest } from '../../../src/definition';
import type { MachineClass } from '../../../src/machine/machine-class';
import { failed, succeeded } from '../../support/commands';
import { machines, type MachinesWorld } from './world';

const { Given, When } = machines;

const tests = new WeakMap<MachinesWorld, PowerLossTest>();

/** A start in the words of the kernel, as `journalctl --output=cat` gives them. */
function said(start: string): string {
  const seconds = Date.parse(start) / 1000;
  const time = start.replace('Z', '');
  return `rtc_cmos 00:01: setting system clock to ${time} UTC (${seconds})\n`;
}

Given(
  'the clock of a worker said this at its starts: {string}',
  (world, starts: string) => {
    world.commands.answer(
      'sudo -n journalctl --quiet --output=cat --grep=setting system clock to _TRANSPORT=kernel',
      // journalctl fails when it finds nothing.
      starts ? succeeded(starts.split(', ').map(said).join('')) : failed()
    );
  }
);

Given(
  'fleet.json records a power-loss test of that worker on {string}',
  (world, date: string) => {
    tests.set(world, { date });
  }
);

When(
  'the clock battery of a {word} worker is checked',
  async (world, machine: string) => {
    world.checks = [
      await clockBatteryCheck(
        world.commands.run,
        machine as MachineClass,
        tests.get(world)
      ),
    ];
  }
);
