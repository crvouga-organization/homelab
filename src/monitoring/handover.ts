import { resolve } from 'node:path';
import type { FleetDefinition } from '../definition';
import { runAnsible } from '../platform/ansible';
import type { Check, Runner } from '../types';
import { grantWorkerSecrets } from '../worker-credentials';
import { failure } from './hub';
import { fleetAccount } from './hub-access';
import { LOCAL_HUB, type HubLogin } from './hub-viewer';
import { tailscaleCommand } from './manager-hub';

/** The manager's part in a fleet with an anchor: it grants the anchor the
 * secrets of the services it hosts, and gives up a hub it still runs after
 * one last off-machine backup, which the anchor restores. A manager that
 * runs no hub has nothing to give.
 */
export async function handOver(
  root: string,
  definition: FleetDefinition,
  run: Runner,
  options: {
    account?: () => Promise<HubLogin | null>;
    tailscale?: string | null;
  } = {}
): Promise<Check[]> {
  const granted = await grantWorkerSecrets(definition, run);
  if (granted.some((check) => check.status === 'fail')) return granted;
  const running = await run(
    [
      'curl',
      '-fsS',
      '--max-time',
      '5',
      '-o',
      '/dev/null',
      `${LOCAL_HUB}/api/health`,
    ],
    { timeoutMs: 10_000 }
  );
  if (!running.ok) return granted;
  const account = await (options.account ?? fleetAccount)();
  const cli =
    options.tailscale === undefined ? tailscaleCommand() : options.tailscale;
  if (!definition.services.monitoring.backups || !account || !cli)
    return [...granted, ...refused()];
  const result = await runAnsible(run, 'hub-handover-darwin.yml', {
    cwd: resolve(root, 'ansible/monitoring'),
    input: JSON.stringify({
      beszel_fleet_identity: account.identity,
      beszel_fleet_password: account.password,
      beszel_tailscale_cli: cli,
    }),
    timeoutMs: 600_000,
  });
  return [
    ...granted,
    ...(result.ok
      ? [
          {
            id: 'beszel:hub',
            status: 'pass' as const,
            summary: `The manager backed its hub up and stopped it; the anchor ${definition.anchor} restores and runs it.`,
          },
        ]
      : refused()),
  ];
}

const refused = (): Check[] =>
  failure(
    'BESZEL_HUB_HANDOVER_INCOMPLETE',
    'The hub on the manager was not backed up off the machine and handed to the anchor, and its data is kept. Declare services.monitoring.backups with its secrets, log the manager in to Vault, connect Tailscale, then run converge.'
  );
