import type { Load, Machine, Sample } from './machines';
import { table, type Cell, type Table } from './metrics';
import type { SampleField } from './schema';

/** Why tasks waited for the disk. Under memory pressure the kernel drops
 * files from memory that are read again at once; the disk is then busy, but
 * the memory is short. */
const SEVERE = 30;
const PRESSED = 10;
/** Mean I/O pressure a number of agents may bring. */
const BEARABLE = 20;
const STEPS = [1, 3, 6, 10, 15, 25];
const HOUR = 3600;

const mean = (samples: Sample[], field: SampleField): number | null => {
  let [total, seconds] = [0, 0];
  for (const sample of samples) {
    const value = sample[field];
    if (value === null) continue;
    total += value * sample.span;
    seconds += sample.span;
  }
  return seconds ? total / seconds : null;
};

const hours = (samples: Sample[]) =>
  samples.reduce((total, { span }) => total + span, 0) / HOUR;

/** The fewest agents with which the pressure is more than bearable. */
function limit(samples: Sample[], agents: Load): number | null {
  const known = samples.filter(({ ioPressure }) => ioPressure !== null);
  for (const step of STEPS) {
    const above = known.filter((sample) => agents.mean(sample) >= step);
    if (hours(above) < 1) return null;
    if ((mean(above, 'ioPressure') ?? 0) >= BEARABLE) return step;
  }
  return null;
}

function verdict(
  memory: number | null,
  read: number | null,
  write: number | null
): [cause: string, action: string] {
  if ((memory ?? 0) >= 0.5)
    return [
      'short memory: files are dropped and read again',
      'Fewer agents and heavy jobs at once here, or more RAM. A faster disk hides it at best.',
    ];
  if (read !== null && write !== null && write > read)
    return ['writes', 'Find the writer with pidstat -d.'];
  return [
    'reads, with memory to spare',
    'Find the reader with pidstat -d: a large database or repeated scans.',
  ];
}

export function pressureTable(machines: Machine[], window: string): Table {
  return table({
    id: 'machine_io',
    title: 'Times tasks waited for the disk',
    window,
    sources: ['beszel', 'sysstat'],
    columns: [
      'Machine',
      `Hours at ${SEVERE}% or more`,
      'Highest (%)',
      `Share of it with memory pressure over ${PRESSED}%`,
      'Active agents then',
      'Active agents otherwise',
      'Disk read then (B/s)',
      'Disk read otherwise (B/s)',
      'Memory then (%)',
      'Agents it takes, at least',
      'Points to',
      'What helps',
    ],
    rows: machines.flatMap(({ name, samples, loads }): Cell[][] => {
      const known = samples.filter(({ ioPressure }) => ioPressure !== null);
      const severe = known.filter(({ ioPressure }) => ioPressure! >= SEVERE);
      if (!severe.length) return [];
      const spans = severe.map(
        ({ at, span }) => [at - span * 1000, at] as const
      );
      const within = ({ at }: Sample) =>
        spans.some(([from, to]) => at > from && at <= to);
      const then = samples.filter(within);
      const otherwise = samples.filter((sample) => !within(sample));
      const agents = (group: Sample[]) =>
        group.length
          ? group.reduce(
              (total, sample) => total + loads.agents.mean(sample),
              0
            ) / group.length
          : null;
      const pressed =
        hours(
          severe.filter(
            ({ memoryPressure }) => (memoryPressure ?? 0) >= PRESSED
          )
        ) / hours(severe);
      const [read, write] = [mean(then, 'read'), mean(then, 'write')];
      return [
        [
          name,
          hours(severe),
          Math.max(...severe.map(({ ioPressure }) => ioPressure!)),
          pressed,
          agents(severe),
          agents(known.filter((sample) => !within(sample))),
          read,
          mean(otherwise, 'read'),
          mean(then, 'memory'),
          limit(samples, loads.agents),
          ...verdict(pressed, read, write),
        ],
      ];
    }),
    note: `Pressure is the share of the time some task waited. “Agents it takes” is the fewest at once with which the mean I/O pressure is ${BEARABLE}% or more. The cause follows from what was high at the same time; it is not proof.`,
  });
}
