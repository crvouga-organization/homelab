/** A renamed worker, as fleet.json says it: `renamedFrom` on the worker names
 * the id it had before. Until its pull has rewritten its own unit the worker
 * still calls itself by the old id, so everything that is told an id by a
 * worker (or tells one) goes through here. Reads the raw configuration, which
 * the bootstrap has before any dependency is installed.
 */
export interface Rename {
  from: string;
  to: string;
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const parsed = (configuration: unknown): unknown => {
  if (typeof configuration !== 'string') return configuration;
  try {
    return JSON.parse(configuration);
  } catch {
    return null;
  }
};

/** The renames a configuration (or its text) declares. */
export function renames(configuration: unknown): Rename[] {
  const value = parsed(configuration);
  const workers = record(value) ? value['workers'] : null;
  return (Array.isArray(workers) ? workers : []).flatMap((entry) =>
    record(entry) &&
    typeof entry['id'] === 'string' &&
    typeof entry['renamedFrom'] === 'string'
      ? [{ from: entry['renamedFrom'], to: entry['id'] }]
      : []
  );
}

/** The id the configuration knows a machine by, given the one it uses. */
export const currentId = (configuration: unknown, id: string): string =>
  renames(configuration).find(({ from }) => from === id)?.to ?? id;

/** Every id one machine goes by: the declared one first. */
export function idsOf(configuration: unknown, id: string): string[] {
  const to = currentId(configuration, id);
  return [
    to,
    ...renames(configuration)
      .filter((rename) => rename.to === to)
      .map(({ from }) => from),
  ];
}

/** A configuration with one worker renamed wherever it names it, and with the
 * rename declared on the worker. One that is renamed already stays as it is.
 */
export function renameWorker<T>(configuration: T, { from, to }: Rename): T {
  if (!record(configuration)) return configuration;
  // As JSON, which it is: the loaded configuration is a proxy, and those have
  // no structured clone.
  const next = JSON.parse(JSON.stringify(configuration)) as Record<
    string,
    unknown
  >;
  const workers = Array.isArray(next['workers']) ? next['workers'] : [];
  for (const worker of workers) {
    if (!record(worker)) continue;
    if (worker['id'] === from) {
      worker['id'] = to;
      worker['renamedFrom'] = from;
    }
    if (worker['ups'] === from) worker['ups'] = to;
  }
  for (const part of ['canary', 'anchor'])
    if (next[part] === from) next[part] = to;
  const manager = next['manager'];
  const placement = record(manager) ? manager['placement'] : null;
  if (record(placement) && placement['worker'] === from)
    placement['worker'] = to;
  const services = next['services'];
  const inference = record(services) ? services['inference'] : null;
  if (record(inference) && record(inference['nodes']))
    inference['nodes'] = Object.fromEntries(
      Object.entries(inference['nodes']).map(([id, node]) => [
        id === from ? to : id,
        node,
      ])
    );
  if (record(inference) && Array.isArray(inference['placements']))
    for (const rule of inference['placements']) {
      if (
        record(rule) &&
        record(rule['assigned']) &&
        Object.hasOwn(rule['assigned'], from)
      ) {
        rule['assigned'][to] = rule['assigned'][from];
        delete rule['assigned'][from];
      }
    }
  return next as T;
}
