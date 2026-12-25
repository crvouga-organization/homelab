import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import policy from '../ansible/ubuntu/policy.json';
import { workerFeatures } from './worker-features';
import { currentId } from './worker-renames';
import { allowsWorkload } from './worker-workloads';

/** A worker installs only this declared subset; every version still comes from mise.lock. */
export function workerTools<T>(
  tools: Record<string, T>,
  selected: unknown,
  /** False on a worker without containers: docker-cli is then not required. */
  containers = true
): Record<string, T> {
  if (typeof selected === 'string') selected = selected.split(',');
  if (
    !Array.isArray(selected) ||
    !selected.length ||
    new Set(selected).size !== selected.length ||
    !selected.every(
      (key) => typeof key === 'string' && Object.hasOwn(tools, key)
    ) ||
    ![
      'bun',
      'node',
      'gh',
      'python',
      'uv',
      ...(containers ? ['docker-cli'] : []),
      'vault',
    ].every((key) => selected.includes(key))
  )
    throw new Error(
      'Invalid worker tool profile: all required tools need authoritative mise pins.'
    );
  return Object.fromEntries(
    selected.map((key: string) => [key, tools[key]!])
  ) as Record<string, T>;
}

/** Named tool sets a fleet adds to its workers on top of the base set
 * (`worker_tools`). Each is `worker_profile_<name>` under [vars] in
 * mise.toml; every version still comes from mise.lock.
 */
export const TOOL_PROFILES = ['web', 'go', 'rust', 'jvm'] as const;
export type ToolProfile = (typeof TOOL_PROFILES)[number];

/** What a fleet configuration adds to one worker's base tools: profiles and
 * single tools, each already pinned in mise.toml.
 */
export interface ToolSelection {
  profiles: string[];
  tools: string[];
  /** False when the worker's `containers` feature is off: the base tools
   * then leave out the Docker CLI. Absent means on. */
  containers?: boolean;
}
export const NO_SELECTION: ToolSelection = { profiles: [], tools: [] };

const list = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** CPU origins can build ik_llama.cpp for a model added after converge.
 * An accelerated origin can also declare a CPU model with that engine. */
function buildsInferenceEngine(
  definition: Record<string, unknown>,
  node?: string
): boolean {
  const services = definition['services'];
  const inference = record(services) ? services['inference'] : undefined;
  const nodes = record(inference) ? inference['nodes'] : undefined;
  const origin = node && record(nodes) ? nodes[node] : undefined;
  if (!record(origin)) return false;
  const models = origin['models'];
  return (
    origin['backend'] === 'cpu' ||
    (Array.isArray(models) &&
      models.some(
        (model: unknown) => record(model) && model['engine'] === 'ik_llama.cpp'
      ))
  );
}

/** Profiles (including web and its browser) and extra tools belong to the
 * development account. CI runs under a separate, sandboxed account. Keep the
 * shared management tools and the configured secrets reader on every worker.
 */
export function workerSelection(
  definition: unknown,
  node?: string
): ToolSelection {
  if (!record(definition)) return NO_SELECTION;
  const policy = record(definition['worker']) ? definition['worker'] : {};
  const { containers } = workerFeatures(definition, node);
  if (!allowsWorkload(definition, node, 'development')) {
    const secrets = definition['secrets'];
    const tools: string[] = [];
    if (record(secrets) && secrets['provider'] === 'sops') tools.push('sops');
    if (
      allowsWorkload(definition, node, 'inference') &&
      buildsInferenceEngine(definition, node)
    )
      tools.push('cmake');
    return {
      profiles: [],
      tools,
      ...(containers ? {} : { containers }),
    };
  }
  const workers: unknown[] = Array.isArray(definition['workers'])
    ? definition['workers']
    : [];
  const own = workers
    .filter(record)
    .filter((entry) => node !== undefined && entry['id'] === node)
    .flatMap((entry) => list(entry['toolProfiles']));
  return {
    profiles: [...new Set([...list(policy['toolProfiles']), ...own])],
    tools: [...new Set(list(policy['tools']))],
    ...(containers ? {} : { containers }),
  };
}

/** The selection of the fleet configuration converge installed on this
 * machine; none when there is no configuration yet.
 */
export function installedSelection(
  node: string | undefined,
  home: string = homedir()
): ToolSelection {
  const path = join(home, '.config/homelab/fleet.json');
  if (!existsSync(path)) return NO_SELECTION;
  try {
    const configuration: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return workerSelection(
      configuration,
      node === undefined ? node : currentId(configuration, node)
    );
  } catch {
    return NO_SELECTION;
  }
}

/** The tools of one worker: the base set, then each selected profile's, then
 * the single tools, in that order and each once. A profile mise.toml does not
 * declare, or a tool it does not pin, is refused.
 */
export function workerToolset<T>(
  tools: Record<string, T>,
  vars: Record<string, unknown>,
  selection: ToolSelection = NO_SELECTION
): Record<string, T> {
  const names = (value: unknown) =>
    typeof value === 'string' ? value.split(',').filter(Boolean) : [];
  const containers = selection.containers !== false;
  // Without containers the Docker CLI is not a base tool (CONTAINER_TOOLS).
  const base = names(vars['worker_tools']).filter(
    (tool) => containers || !CONTAINER_TOOLS.includes(tool)
  );
  const added = selection.profiles.flatMap((profile) => {
    const declared = vars[`worker_profile_${profile}`];
    if (typeof declared !== 'string' || !declared)
      throw new Error(
        `Unknown worker tool profile "${profile}". Choose from ${TOOL_PROFILES.join(', ')}.`
      );
    return names(declared);
  });
  for (const tool of selection.tools)
    if (!Object.hasOwn(tools, tool))
      throw new Error(
        `The worker tool "${tool}" has no pin in homelab's mise.toml. Ask for it in an issue.`
      );
  return workerTools(
    tools,
    [...new Set([...base, ...added, ...selection.tools])],
    containers
  );
}

/** The base tools that belong to the `containers` feature
 * (`features.containers.tools` in ansible/ubuntu/policy.json). */
export const CONTAINER_TOOLS: string[] = policy.features.containers.tools;

/** `--profiles web,go --tools fd` for the doctor and the setup. */
export function selectionArguments(selection: ToolSelection): string[] {
  return [
    ...(selection.profiles.length
      ? ['--profiles', selection.profiles.join(',')]
      : []),
    ...(selection.tools.length ? ['--tools', selection.tools.join(',')] : []),
    ...(selection.containers === false ? ['--no-containers'] : []),
  ];
}

/** The selection named by `--profiles` and `--tools`. */
export function parseSelectionArguments(argv: string[]): ToolSelection {
  const value = (flag: string) => {
    const index = argv.indexOf(flag);
    return index < 0
      ? []
      : (argv[index + 1] ?? '').split(',').filter((item) => item.length > 0);
  };
  return {
    profiles: value('--profiles'),
    tools: value('--tools'),
    ...(argv.includes('--no-containers') ? { containers: false } : {}),
  };
}
