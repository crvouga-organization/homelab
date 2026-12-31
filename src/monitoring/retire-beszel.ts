import { userInfo } from 'node:os';
import { resolve } from 'node:path';
import macos from '../../ansible/macos/policy.json';
import type { FleetDefinition } from '../definition';
import { runAnsible } from '../platform/ansible';
import type { Check, Runner } from '../types';
import { tunnelToken } from './hub';

/** What converge does in a fleet that says `services.monitoring.beszel:
 * false`: each machine loses its agent, and the anchor its hub. Each step is
 * silent once there is nothing left to retire. */

const retired = (summary: string): Check => ({
  id: 'beszel:service',
  status: 'pass',
  summary,
});

async function retireAgent(
  root: string,
  playbook: string,
  run: Runner
): Promise<Check[]> {
  const result = await runAnsible(run, playbook, {
    cwd: resolve(root, 'ansible/monitoring'),
    input: '{}',
    timeoutMs: 120_000,
  });
  return result.ok
    ? [retired('This fleet no longer runs Beszel: its agent is removed.')]
    : [
        {
          id: 'beszel:service',
          status: 'warn',
          summary: 'BESZEL_AGENT_RETIREMENT_FAILED',
          remedy: {
            action:
              'The Beszel agent still runs although this fleet no longer uses it. It does no harm; the next converge tries again.',
          },
        },
      ];
}

export async function retireWorkerAgent(
  root: string,
  run: Runner
): Promise<Check[]> {
  const unit = await run(['systemctl', 'cat', 'beszel-agent.service']);
  return unit.ok ? retireAgent(root, 'agent-retire.yml', run) : [];
}

export async function retireManagerAgent(
  root: string,
  run: Runner,
  uid: number = userInfo().uid
): Promise<Check[]> {
  const loaded = await run([
    '/bin/launchctl',
    'print',
    `gui/${uid}/${macos.beszelDaemon}`,
  ]);
  return loaded.ok ? retireAgent(root, 'agent-retire-darwin.yml', run) : [];
}

/** Grafana's public name is served by the connector the Beszel hub came
 * with, so the anchor keeps it running without the hub. */
export async function convergeConnector(
  root: string,
  definition: FleetDefinition,
  run: Runner
): Promise<Check[]> {
  if (!definition.services.monitoring.observabilityPublicUrl) return [];
  const token = await tunnelToken(run);
  const result = await runAnsible(run, 'connector.yml', {
    cwd: resolve(root, 'ansible/monitoring'),
    input: JSON.stringify(token ? { connector_token: token } : {}),
    timeoutMs: 180_000,
  });
  return result.ok
    ? []
    : [
        {
          id: 'observability:public-endpoint',
          status: 'fail',
          summary: 'OBSERVABILITY_CONNECTOR_INCOMPLETE',
          remedy: {
            action:
              'The Cloudflare connector that publishes Grafana was not started. Read docker logs personal-beszel-cloudflared-1 on the anchor and check that the secret monitoring-tunnel-token is readable there, then run converge.',
          },
        },
      ];
}
