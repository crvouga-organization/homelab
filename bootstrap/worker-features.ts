import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { allowsWorkload } from './worker-workloads';

/** What a worker is built with beyond the base that every worker has. */
export interface WorkerFeatures {
  /** Docker: its packages, service, group membership, CLI and clean-up. */
  containers: boolean;
}

/** A fleet that names no feature gets containers. */
export const DEFAULT_FEATURES: WorkerFeatures = {
  containers: true,
};

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The first field of a `features` block that breaks its rule, with what
 * it expects; null when the block is valid. */
export function featuresFault(
  value: unknown
): { field: string; expected: string } | null {
  if (!record(value)) return { field: '', expected: 'an object' };
  const unknown = Object.keys(value).find((key) => key !== 'containers');
  if (unknown !== undefined) return { field: unknown, expected: 'containers' };
  if ('containers' in value && typeof value['containers'] !== 'boolean')
    return { field: 'containers', expected: 'true or false' };
  return null;
}

function over(base: WorkerFeatures, block: unknown): WorkerFeatures {
  return record(block) && typeof block['containers'] === 'boolean'
    ? { containers: block['containers'] }
    : base;
}

/** The features of one worker: the defaults, then the fleet-wide
 * `worker.features`, then the worker's own `features`, in that order.
 * Read from the plain document, so the bootstrap needs no fleet code.
 */
export function workerFeatures(
  definition: unknown,
  node?: string
): WorkerFeatures {
  if (!record(definition)) return DEFAULT_FEATURES;
  const policy = record(definition['worker']) ? definition['worker'] : {};
  const workers: unknown[] = Array.isArray(definition['workers'])
    ? definition['workers']
    : [];
  const own = workers
    .filter(record)
    .find((entry) => node !== undefined && entry['id'] === node);
  // A dedicated inference worker needs no Docker engine. Keep the fleet's
  // defaults for builds and infrastructure, and respect an explicit feature
  // on this machine (for example, a containerised local runtime).
  const inherited =
    allowsWorkload(definition, node, 'development') ||
    allowsWorkload(definition, node, 'ci') ||
    allowsWorkload(definition, node, 'infrastructure')
      ? over(DEFAULT_FEATURES, policy['features'])
      : { containers: false };
  return over(inherited, own?.['features']);
}

/** The features of this worker in the fleet configuration converge
 * installed; the defaults when there is none yet.
 */
export function installedFeatures(
  node: string | undefined,
  home: string = homedir()
): WorkerFeatures {
  const path = join(home, '.config/homelab/fleet.json');
  if (!existsSync(path)) return DEFAULT_FEATURES;
  try {
    return workerFeatures(JSON.parse(readFileSync(path, 'utf8')), node);
  } catch {
    return DEFAULT_FEATURES;
  }
}
