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

export function workloadsFor(worker: unknown): readonly Workload[] {
  if (!record(worker)) return WORKLOADS;
  const requested = worker['workloads'];
  if (requested !== undefined)
    return WORKLOADS.filter(
      (name) => Array.isArray(requested) && requested.includes(name)
    );
  const labels = worker['labels'];
  if (record(labels) && labels['role'] === 'ephemeral-gpu')
    return ['inference'];
  return WORKLOADS;
}

export function allowsWorkload(
  definition: unknown,
  node: string | undefined,
  workload: Workload
): boolean {
  const workers = record(definition) ? definition['workers'] : undefined;
  const worker: unknown =
    Array.isArray(workers) && node !== undefined
      ? workers.find((item: unknown) => record(item) && item['id'] === node)
      : undefined;
  return workloadsFor(worker).includes(workload);
}
