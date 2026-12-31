import type { FleetDefinition } from './definition';

/** Fleet topology: one singleton manager (the human's machine) and stateless
 * Linux workers. The singleton services, what must run exactly once and
 * always, have one host: the worker `anchor` names, or the manager of a fleet
 * without one. Every other worker only consumes them and can be turned off,
 * replaced or re-imaged at will. */
export type Role = 'manager' | 'worker';

export function roleOf(definition: FleetDefinition, id: string): Role | null {
  if (definition.manager.id === id) return 'manager';
  return definition.workers.some((entry) => entry.id === id) ? 'worker' : null;
}

/** The machine every singleton service runs on. */
export function singletonHost(definition: FleetDefinition): {
  id: string;
  tailscaleName: string;
} {
  const { anchor, manager, workers } = definition;
  if (anchor === undefined)
    return { id: manager.id, tailscaleName: manager.network.tailscaleName };
  const network = workers.find((entry) => entry.id === anchor)?.network;
  if (!network) throw new Error('ANCHOR_NOT_DECLARED');
  return { id: anchor, tailscaleName: network.tailscaleName };
}

/** Whether this fleet's monitoring hub runs on the machine `id`. */
export function hostsHub(
  definition: Pick<FleetDefinition, 'anchor' | 'manager' | 'services'>,
  id: string
): boolean {
  return (
    definition.services.monitoring.enabled !== false &&
    (definition.anchor ?? definition.manager.id) === id
  );
}

/** Whether this fleet runs Beszel beside Grafana. */
export function runsBeszel(
  definition: Pick<FleetDefinition, 'services'>
): boolean {
  const { enabled, beszel } = definition.services.monitoring;
  return enabled !== false && beszel !== false;
}

/** The dashboard people are shown: Beszel's public name while it runs, else
 * Grafana's, else none. */
export function publicDashboardUrl(
  definition: Pick<FleetDefinition, 'services'>
): string | null {
  const { publicUrl, observabilityPublicUrl } = definition.services.monitoring;
  return runsBeszel(definition) ? publicUrl : (observabilityPublicUrl ?? null);
}

/** Private Beszel hub URL on the host of the singleton services; agents never
 * use the public name. */
export function hubUrl(definition: FleetDefinition): string {
  return `https://${singletonHost(definition).tailscaleName}:${definition.services.monitoring.hubPort}`;
}

/** Normalizes a macOS LocalHostName / hostname to a fleet ID for identity checks. */
export function hostId(hostname: string): string {
  return hostname
    .toLowerCase()
    .replace(/\.local$/, '')
    .replace(/[^a-z0-9-]/g, '-');
}
