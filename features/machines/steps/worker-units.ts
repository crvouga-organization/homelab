import type { MachineClass } from '../../../src/machine/machine-class';
import { unitsCheck } from '../../../src/worker-units';
import { commandLine } from '../../support/answers';
import { failed, succeeded } from '../../support/commands';
import type { DataTable } from '../../support/gherkin';
import { machines, type MachinesWorld } from './world';

const { Given, When } = machines;

const HOUR = 3600;
const uptimes = new WeakMap<MachinesWorld, number>();

const asked = (manager: string) =>
  commandLine(`systemctl ${manager === 'user' ? '--user ' : ''}show …`);

Given('a worker that started {int} hours ago', (world, hours: number) => {
  uptimes.set(world, hours * HOUR);
  world.commands.answer(
    commandLine('cat /proc/uptime'),
    succeeded(`${hours * HOUR}.25 1234567.89\n`)
  );
  for (const manager of ['worker', 'user'])
    world.commands.answer(asked(manager), succeeded());
});

/** When a unit became active, as systemd prints it: microseconds after the
 * boot, and 0 for one that never did. */
function activeAt(world: MachinesWorld, written: string): number {
  if (written === 'never') return 0;
  const [, count, unit] = /^(\d+) (minute|hour)s? ago$/.exec(written) ?? [];
  if (!count) throw new Error(`Not a time: ${written}`);
  const ago = Number(count) * (unit === 'hour' ? HOUR : 60);
  return ((uptimes.get(world) ?? 0) - ago) * 1e6;
}

Given(
  'systemd lists these units of the {word}:',
  (world, manager: string, table: DataTable) => {
    const blocks = table.hashes().map((row) => {
      const unit = row['unit'] ?? '';
      return [
        `Id=${unit}`,
        `ActiveState=${row['state']}`,
        // Only a service counts its restarts.
        ...(unit.endsWith('.service') ? [`NRestarts=${row['restarts']}`] : []),
        `ActiveEnterTimestampMonotonic=${activeAt(world, row['became active'] ?? '')}`,
      ].join('\n');
    });
    world.commands.answer(
      asked(manager),
      succeeded(`${blocks.join('\n\n')}\n`)
    );
  }
);

Given('systemd does not list the units of the {word}', (world, manager) => {
  world.commands.answer(asked(manager), failed());
});

When('the units of a {word} worker are checked', async (world, machine) => {
  world.checks = [
    await unitsCheck(world.commands.run, machine as MachineClass),
  ];
});
