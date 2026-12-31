import type { FleetDefinition } from './definition';
import {
  convergeAnchorHub,
  followHub,
  retireAnchorHub,
} from './monitoring/anchor-hub';
import {
  convergeConnector,
  retireWorkerAgent,
} from './monitoring/retire-beszel';
import { hostsHub, runsBeszel } from './topology';
import type { Check, Runner } from './types';

/** The anchor is the one always-on worker that hosts every singleton service:
 * what must run exactly once, and while the manager sleeps. fleet.json names
 * it (`anchor`), beside the canary, and nothing else names a host.
 *
 * It converges its services itself, on every pull, with its own secrets
 * login. It is otherwise a worker like the others, and as replaceable: a
 * singleton restores its state from off-machine storage when it finds none.
 * A singleton service is added here, never to the manager.
 */
interface Singleton {
  /** Whether this fleet runs the service on the machine `node`. */
  hosted: (definition: FleetDefinition, node: string) => boolean;
  /** Brings the service to its declared state and measures it. */
  converge: (
    root: string,
    definition: FleetDefinition,
    run: Runner
  ) => Promise<Check[]>;
  /** Stops what an earlier anchor left running; silent where there is none. */
  retire: (root: string, run: Runner) => Promise<Check[]>;
}

const SINGLETONS: Singleton[] = [
  {
    hosted: hostsHub,
    converge: convergeAnchorHub,
    retire: retireAnchorHub,
  },
];

export function isAnchor(
  definition: Pick<FleetDefinition, 'anchor'>,
  node: string
): boolean {
  return definition.anchor === node;
}

/** A worker's part in the singleton services: the anchor converges them, any
 * other worker stops those it no longer hosts, and each one's monitoring
 * agent follows the hub.
 */
export async function convergeSingletons(
  root: string,
  node: string,
  definition: FleetDefinition,
  run: Runner
): Promise<Check[]> {
  if (!runsBeszel(definition))
    return withoutBeszel(root, node, definition, run);
  const checks: Check[] = [];
  for (const service of SINGLETONS)
    checks.push(
      ...(service.hosted(definition, node)
        ? await service.converge(root, definition, run)
        : await service.retire(root, run))
    );
  checks.push(...(await followHub(root, definition, run)));
  return checks;
}

/** Beszel's part in a fleet that does not run it: gone from every machine.
 * The anchor's connector stays, because Grafana is published through it. */
async function withoutBeszel(
  root: string,
  node: string,
  definition: FleetDefinition,
  run: Runner
): Promise<Check[]> {
  const publishes = hostsHub(definition, node);
  const checks = await retireAnchorHub(root, run, { keepConnector: publishes });
  if (definition.services.monitoring.enabled === false) return checks;
  return [
    ...checks,
    ...(publishes ? await convergeConnector(root, definition, run) : []),
    ...(await retireWorkerAgent(root, run)),
  ];
}
