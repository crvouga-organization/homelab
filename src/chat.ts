import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { chatModels } from './chat-models';
import type { FleetDefinition } from './definition';
import { runAnsible } from './platform/ansible';
import { singletonHost } from './topology';
import type { Check, Runner } from './types';

/** The private chat: Open WebUI on the worker `services.chat.node` names,
 * beside the models it talks to. It is on the tailnet only and reads the
 * fleet's metrics through Grafana, without a credential of its own. */

const CHECK = 'chat:service';
const CONTAINER = 'homelab-chat';
const PORTS = {
  chat_port: 11437,
  chat_metrics_port: 11438,
  chat_route_port: 8445,
};
/** The worker's own origin, and the credential its playbook installed. */
const ORIGIN = {
  port: 11436,
  keyFile: '.local/share/homelab/inference-edge/edge-origin-token',
};
const GRAFANA_PORT = 3000;

type ChatFleet = Pick<
  FleetDefinition,
  'anchor' | 'manager' | 'services' | 'workers'
>;

/** Where people on the tailnet open the chat, or null in a fleet without. */
export function chatUrl(definition: ChatFleet): string | null {
  const node = definition.services.chat?.node;
  const network = definition.workers.find(
    (entry) => entry.id === node
  )?.network;
  return network
    ? `https://${network.tailscaleName}:${PORTS.chat_route_port}`
    : null;
}

export async function convergeChat(
  root: string,
  node: string,
  definition: FleetDefinition,
  run: Runner
): Promise<Check[]> {
  const url = chatUrl(definition);
  if (definition.services.chat?.node !== node || !url) return retire(root, run);
  const api = definition.services.chat.api ?? ORIGIN;
  const result = await runAnsible(run, 'chat.yml', {
    cwd: resolve(root, 'ansible/chat'),
    input: JSON.stringify({
      ...PORTS,
      chat_url: url,
      chat_models: chatModels(definition.services, node),
      chat_origin_port: api.port,
      chat_origin_token_file: join(homedir(), api.keyFile),
      chat_grafana_url: `https://${singletonHost(definition).tailscaleName}:${GRAFANA_PORT}`,
    }),
    timeoutMs: 900_000,
  });
  return [
    result.ok
      ? {
          id: CHECK,
          status: 'pass',
          summary: `The private chat answers on the tailnet at ${url}.`,
        }
      : {
          id: CHECK,
          status: 'warn',
          required: false,
          summary: 'CHAT_INCOMPLETE',
          remedy: {
            action:
              'The private chat did not start. On this worker, read docker logs homelab-chat and docker logs homelab-chat-metrics, check that homelab-inference-origin.service runs, that the key file of services.chat.api exists if you set one, and that no other route holds tailnet port 8445, then run converge.',
          },
        },
  ];
}

/** Silent on a worker that never ran the chat. */
async function retire(root: string, run: Runner): Promise<Check[]> {
  const found = await run(['docker', 'container', 'inspect', CONTAINER]);
  if (!found.ok) return [];
  const result = await runAnsible(run, 'chat-retire.yml', {
    cwd: resolve(root, 'ansible/chat'),
    input: JSON.stringify(PORTS),
    timeoutMs: 120_000,
  });
  return [
    result.ok
      ? {
          id: CHECK,
          status: 'pass',
          summary:
            'The private chat is stopped on this worker and its conversations are kept.',
        }
      : {
          id: CHECK,
          status: 'warn',
          required: false,
          summary: 'CHAT_RETIREMENT_FAILED',
          remedy: {
            action:
              'The private chat still runs on a worker that no longer hosts it. Remove the containers homelab-chat and homelab-chat-metrics, then run converge.',
          },
        },
  ];
}
