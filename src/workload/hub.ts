import type { HubRequest } from '../monitoring/enroll';
import { row, list, name } from './collect/names';
import { emptySample } from './collect/host';
import type { FactOf } from './schema';

/** Beszel's own record of each machine, over the API its dashboard uses.
 * The hub averages old samples into longer ones and drops the short ones, so
 * every resolution is read and the report uses the finest there is. */
const SPANS: Record<string, number> = {
  '1m': 60,
  '10m': 600,
  '20m': 1200,
  '120m': 7200,
  '480m': 28_800,
};
const PAGE = 500;

const number = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;
const at = (value: unknown, index: number): number | null =>
  number(list(value)[index]);

/** The hottest sensor that can be a temperature. */
function hottest(value: unknown): number | null {
  const readings = Object.values(row(value)).filter(
    (entry): entry is number =>
      typeof entry === 'number' && entry > 0 && entry < 130
  );
  return readings.length ? Math.max(...readings) : null;
}

/** The card with the most memory: a chip in the processor is not the one
 * that would run a model. */
function card(value: unknown) {
  const [gpu] = Object.values(row(value))
    .map(row)
    .sort((a, b) => (number(b['mt']) ?? 0) - (number(a['mt']) ?? 0));
  if (!gpu) return {};
  const [used, total] = [number(gpu['mu']), number(gpu['mt'])];
  return {
    gpu: number(gpu['u']),
    gpuMemory: used !== null && total ? (used / total) * 100 : null,
    gpuPower: number(gpu['p']),
  };
}

export function hubSample(
  machine: string,
  type: string,
  record: unknown
): FactOf<'sample'> | null {
  const { created, stats: raw } = row(record);
  const instant = Date.parse(String(created).replace(' ', 'T'));
  const span = SPANS[type];
  if (!Number.isFinite(instant) || !span) return null;
  const stats = row(raw);
  return {
    ...emptySample(machine, 'beszel', span),
    key: `beszel:${machine}:${type}:${instant}`,
    at: instant,
    cpu: number(stats['cpu']),
    memory: number(stats['mp']),
    swap: number(stats['su']),
    disk: number(stats['dp']),
    read: at(stats['dio'], 0),
    write: at(stats['dio'], 1),
    sent: at(stats['b'], 0),
    received: at(stats['b'], 1),
    temperature: hottest(stats['t']),
    load: at(stats['la'], 2),
    ...card(stats['g']),
  };
}

/** Reads the samples the hub has of the given machines since an instant. */
export async function hubSamples(
  request: HubRequest,
  machines: string[],
  since: (machine: string, type: string) => number
): Promise<FactOf<'sample'>[]> {
  const systems = list(
    row(
      await request(
        '/api/collections/systems/records?perPage=500&fields=id,name'
      )
    )['items']
  ).map(row);
  const found: FactOf<'sample'>[] = [];
  for (const system of systems) {
    const machine = name(system['name']);
    const id = name(system['id']);
    if (!machine || !id || !machines.includes(machine)) continue;
    for (const type of Object.keys(SPANS)) {
      const from = new Date(since(machine, type))
        .toISOString()
        .replace('T', ' ');
      const filter = encodeURIComponent(
        `system="${id}" && type="${type}" && created>"${from}"`
      );
      for (let page = 1; ; page++) {
        const items = list(
          row(
            await request(
              `/api/collections/system_stats/records?filter=${filter}&sort=created&perPage=${PAGE}&page=${page}&skipTotal=1&fields=created,stats`
            )
          )['items']
        );
        for (const item of items) {
          const sample = hubSample(machine, type, item);
          if (sample) found.push(sample);
        }
        if (items.length < PAGE) break;
      }
    }
  }
  return found;
}
