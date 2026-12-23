import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { SAMPLE_FIELDS, type FactOf, type SampleField } from '../schema';
import type { Emit } from './files';
import { list, row } from './names';

/** Pressure stall information sysstat recorded, through its own exporter. */

export type Run = (command: string[]) => string | null;

export const runTool: Run = (command) => {
  const result = spawnSync(command[0]!, command.slice(1), {
    encoding: 'utf8',
    timeout: 20_000,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, LC_ALL: 'C' },
  });
  return result.status === 0 ? result.stdout : null;
};

const reading = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

export function emptySample(
  machine: string,
  source: 'sysstat' | 'beszel',
  span: number
): Omit<FactOf<'sample'>, 'key' | 'at'> {
  return {
    kind: 'sample',
    machine,
    source,
    span,
    ...(Object.fromEntries(
      SAMPLE_FIELDS.map((field) => [field, null])
    ) as Record<SampleField, null>),
  };
}

function pressure(value: unknown, machine: string): FactOf<'sample'> | null {
  const entry = row(value);
  const stamp = row(entry['timestamp']);
  const psi = row(entry['psi']);
  const at = Date.parse(`${stamp['date']}T${stamp['time']}Z`);
  const span = Number(stamp['interval']);
  if (stamp['tz'] !== 'UTC' || !Number.isFinite(at)) return null;
  // Around a reboot sysstat writes an interval that wrapped below zero.
  if (!(span >= 1 && span <= 86_400)) return null;
  const some = (resource: string) => reading(row(psi[resource])['some_avg']);
  return {
    ...emptySample(machine, 'sysstat', Math.round(span)),
    key: `sysstat:${machine}:${at}`,
    at,
    cpuPressure: some('psi-cpu'),
    memoryPressure: some('psi-mem'),
    ioPressure: some('psi-io'),
  };
}

/** Returns how many files were read; null when sysstat is not here. */
export function sysstat(
  machine: string,
  emit: Emit,
  { run = runTool, directory = '/var/log/sysstat' } = {}
): number | null {
  if (!existsSync(directory)) return null;
  const files = readdirSync(directory)
    .filter((file) => /^sa\d{2,8}$/.test(file))
    .sort();
  let read = 0;
  for (const file of files) {
    const output = run([
      'sadf',
      '-j',
      join(directory, file),
      '--',
      '-q',
      'PSI',
    ]);
    if (output === null) continue;
    read++;
    const hosts = list(row(row(JSON.parse(output))['sysstat'])['hosts']);
    for (const host of hosts)
      for (const entry of list(row(host)['statistics'])) {
        const sample = pressure(entry, machine);
        if (sample) emit(sample);
      }
  }
  return read;
}
