import { currentId } from './worker-renames';

/** Permissions, independent of the hardware a worker reports. Also read by
 * the bootstrap before any dependencies are installed. */
export const WORKLOADS = [
  'development',
  'ci',
  'inference',
  'infrastructure',
] as const;
export type Workload = (typeof WORKLOADS)[number];

const record = (item: unknown): item is Record<string, unknown> =>
  item !== null && typeof item === 'object' && !Array.isArray(item);

/** The existing rental marker also constrains credentials, the canary and the anchor. */
export function isEphemeralGpuWorker(worker: unknown): boolean {
  const labels = record(worker) ? worker['labels'] : undefined;
  return record(labels) && labels['role'] === 'ephemeral-gpu';
}

export function workloadsFor(worker: unknown): readonly Workload[] {
  if (!record(worker)) return WORKLOADS;
  const requested = worker['workloads'];
  if (requested !== undefined)
    return WORKLOADS.filter(
      (name) => Array.isArray(requested) && requested.includes(name)
    );
  if (isEphemeralGpuWorker(worker)) return ['inference'];
  return WORKLOADS;
}

export function allowsWorkload(
  definition: unknown,
  node: string | undefined,
  workload: Workload
): boolean {
  const workers = record(definition) ? definition['workers'] : undefined;
  const id = node === undefined ? undefined : currentId(definition, node);
  const worker: unknown =
    Array.isArray(workers) && id !== undefined
      ? workers.find((item: unknown) => record(item) && item['id'] === id)
      : undefined;
  return workloadsFor(worker).includes(workload);
}
