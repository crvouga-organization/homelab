import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { allowsWorkload } from './worker-workloads';

/** Every worker is headless: T3 runs as the pinned native server, a lingering
 * user service, and the machine boots to multi-user.target with no display
 * manager or desktop (docs/worker-contract.md). `session` is still accepted
 * in fleet.json, with its one value, so a configuration that names it keeps
 * working; `desktop` is refused.
 */
export const SESSIONS = ['headless'] as const;

/** What a worker is built with beyond the base that every worker has. */
export interface WorkerFeatures {
  /** Docker: its packages, service, group membership, CLI and clean-up. */
  containers: boolean;
}

/** A fleet that names no feature gets containers. */
export const DEFAULT_FEATURES: WorkerFeatures = {
  containers: true,
};

/** Named sets of features. `editing` is a worker for remote code editing by
 * agents: no containers and only the base tools (it adds no tool profile).
 */
export const PRESETS = {
  editing: { containers: false },
} as const satisfies Record<string, WorkerFeatures>;
export type Preset = keyof typeof PRESETS;

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The first field of a `features` block that breaks its rule, with what
 * it expects; null when the block is valid. */
export function featuresFault(
  value: unknown
): { field: string; expected: string } | null {
  if (!record(value)) return { field: '', expected: 'an object' };
  const expected: Record<string, string> = {
    preset: `one of ${Object.keys(PRESETS).join(', ')}`,
    containers: 'true or false',
    session: `${SESSIONS.join(', ')}: every worker is headless`,
  };
  const unknown = Object.keys(value).find((key) => !(key in expected));
  if (unknown !== undefined)
    return { field: unknown, expected: 'preset, containers or session' };
  const valid: Record<string, (item: unknown) => boolean> = {
    preset: (item) => typeof item === 'string' && Object.hasOwn(PRESETS, item),
    containers: (item) => typeof item === 'boolean',
    session: (item) => (SESSIONS as readonly unknown[]).includes(item),
  };
  const field = Object.keys(value).find((key) => !valid[key]!(value[key]));
  return field === undefined ? null : { field, expected: expected[field]! };
}

/** One block over the features before it: its preset, then its own fields. */
function over(base: WorkerFeatures, block: unknown): WorkerFeatures {
  if (!record(block)) return base;
  const preset =
    typeof block['preset'] === 'string' &&
    Object.hasOwn(PRESETS, block['preset'])
      ? PRESETS[block['preset'] as Preset]
      : {};
  return {
    ...base,
    ...preset,
    ...(typeof block['containers'] === 'boolean'
      ? { containers: block['containers'] }
      : {}),
  };
}

/** The features of one worker: the defaults, then the fleet-wide
 * `worker.features`, then the worker's own `features`, each with its preset
 * first. Read from the plain document, so the bootstrap needs no fleet code.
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
