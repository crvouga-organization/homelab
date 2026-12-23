import { spawn } from 'node:child_process';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { fleet } from '../fleet-config';
import { shellQuote } from '../ssh';
import {
  hostKeyAlias,
  sshOptionArgs,
  SSH_SESSION,
  SSH_TRANSPORT,
} from '../ssh-connection';
import { REQUEST_GLOBAL } from './collect/entry';
import type { CollectRequest } from './schema';

/** Runs the collector on a machine and yields the lines it writes. The whole
 * program travels over standard input: nothing is installed or left there. */
export type Transport = (request: CollectRequest) => AsyncIterable<string>;

export async function bundleCollector(): Promise<string> {
  const result = await Bun.build({
    entrypoints: [
      fileURLToPath(new URL('./collect/entry.ts', import.meta.url)),
    ],
    target: 'bun',
    minify: true,
  });
  if (!result.success || !result.outputs[0])
    throw new Error('WORKLOAD_COLLECTOR_BUILD');
  return result.outputs[0].text();
}

/** The lowest CPU priority, so that collecting never competes with work. */
const PROGRAM = ['nice', '-n', '19'];

type Options = [string, string][];

/** Reached by what fleet.json declares, never by an alias of this machine's
 * own ~/.ssh/config. The pinned host key is handed over with the command, so
 * no file is written for it. */
function declared(machine: string): { host: string; options: Options } {
  const { manager } = fleet;
  if (machine === manager.id && manager.network)
    return {
      host: manager.network.tailscaleName,
      options: [['User', manager.network.user]],
    };
  const worker = fleet.workers.find((entry) => entry.id === machine);
  if (!worker?.network) return { host: worker?.ssh ?? machine, options: [] };
  const { hostKey, tailscaleName, user, sshPort } = worker.network;
  const pinned: Options = hostKey
    ? [
        ['HostKeyAlias', hostKeyAlias(worker.id)],
        ['UserKnownHostsFile', '/dev/null'],
        ['GlobalKnownHostsFile', '/dev/null'],
        [
          'KnownHostsCommand',
          `/bin/echo ${hostKeyAlias(worker.id)} ${hostKey}`,
        ],
      ]
    : [];
  return {
    host: tailscaleName,
    options: [...pinned, ['User', user], ['Port', String(sshPort)]],
  };
}

export function collectorCommand(machine: string, local: string): string[] {
  if (machine === local) return [...PROGRAM, process.execPath, 'run', '-'];
  const { host, options } = declared(machine);
  return [
    'ssh',
    '-T',
    '-a',
    ...sshOptionArgs([...options, ...SSH_TRANSPORT, ...SSH_SESSION]),
    host,
    [...PROGRAM, 'bun', 'run', '-'].map(shellQuote).join(' '),
  ];
}

export function collectorTransport(source: string, local: string): Transport {
  return async function* (request) {
    const [program, ...rest] = collectorCommand(request.machine, local);
    const child = spawn(program!, rest, { stdio: ['pipe', 'pipe', 'ignore'] });
    const failed = new Promise<number>((resolve) => {
      child.on('error', () => resolve(-1));
      child.on('close', (code) => resolve(code ?? -1));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(
      `globalThis.${REQUEST_GLOBAL}=${JSON.stringify(request)};\n${source}`
    );
    const unpacked = child.stdout.pipe(createGunzip());
    // A cut stream ends early; the missing `done` line tells.
    unpacked.on('error', () => unpacked.destroy());
    try {
      yield* createInterface({ input: unpacked, crlfDelay: Infinity });
    } finally {
      child.kill();
    }
    if ((await failed) !== 0) throw new Error('WORKLOAD_COLLECTOR_FAILED');
  };
}
