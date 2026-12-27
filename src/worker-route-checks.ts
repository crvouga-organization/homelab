import { workerUplink, workerDns } from './worker-uplink';
import { record } from './config';
import { sshArgs } from './ssh';
import type { Check, Runner } from './types';

const SSH_MARKER = 'homelab-ssh-ready';
const IDENTITY = '/.well-known/t3/environment';

type ProbeResult = 'pass' | 'fail' | 'timeout' | 'unavailable';

const PROBES = {
  'tailscale:reachability': {
    label: 'Tailnet reachability',
    action:
      'Check that Tailscale is running on the manager and worker and that the worker is visible to the manager.',
  },
  'ssh:command-readiness': {
    label: 'SSH command readiness',
    action:
      'Check the pinned host key, unattended SSH authentication and remote shell startup.',
  },
  't3:private-https': {
    label: 'Private T3 HTTPS',
    action: 'Check the worker’s private Serve route, TLS and T3 listener.',
  },
  't3:connect-https': {
    label: 'Managed T3 Connect',
    action:
      'Check the configured t3ConnectOrigin and the worker’s existing managed link and authorization in T3 Code.',
  },
} as const;

type ProbeId = keyof typeof PROBES;

async function measure(
  id: ProbeId,
  probe?: () => Promise<ProbeResult>
): Promise<Check> {
  const start = performance.now();
  let result: ProbeResult = 'unavailable';
  if (probe) {
    try {
      result = await probe();
    } catch {
      result = 'fail';
    }
  }
  const { label, action } = PROBES[id];
  return {
    id,
    status:
      result === 'pass' ? 'pass' : result === 'unavailable' ? 'skip' : 'fail',
    result,
    ...(probe ? { durationMs: Math.round(performance.now() - start) } : {}),
    summary: `${label}: ${result}.`,
    ...(result === 'pass' ? {} : { remedy: { action } }),
  };
}

async function command(
  run: Runner,
  argv: string[],
  timeoutMs: number,
  evaluate: (stdout: string) => ProbeResult
): Promise<ProbeResult> {
  const result = await run(argv, { timeoutMs });
  if (result.reason === 'missing') return 'unavailable';
  if (result.reason === 'timeout') return 'timeout';
  return result.ok ? evaluate(result.stdout) : 'fail';
}

function application(run: Runner, origin: string, expected?: string) {
  return command(
    run,
    [
      'curl',
      '--disable',
      '--silent',
      '--noproxy',
      '*',
      '--write-out',
      '\n%{http_code}',
      origin + IDENTITY,
    ],
    10_000,
    (output) => {
      const separator = output.lastIndexOf('\n');
      const status = output.slice(separator + 1);
      if (status === '401' || status === '403') return 'unavailable';
      if (status !== '200') return 'fail';
      const identity: unknown = JSON.parse(output.slice(0, separator));
      return record(identity) &&
        typeof identity['environmentId'] === 'string' &&
        identity['environmentId'].length > 0 &&
        typeof identity['serverVersion'] === 'string' &&
        identity['serverVersion'].length > 0 &&
        (expected === undefined || identity['environmentId'] === expected)
        ? 'pass'
        : 'fail';
    }
  );
}

function connectRoute(
  run: Runner,
  origin?: string,
  identity?: string
): Promise<Check> | Check {
  const id = 't3:connect-https';
  if (!origin)
    return {
      id,
      status: 'skip',
      required: false,
      result: 'unavailable',
      summary:
        'Private access only. No additional T3 Connect origin is configured.',
    };
  if (!identity)
    return {
      id,
      status: 'skip',
      result: 'unavailable',
      summary:
        'The configured T3 Connect route has no enrolled environment to verify.',
      remedy: {
        action:
          'Verify the worker’s T3 environment and enroll its identity before checking t3ConnectOrigin.',
      },
    };
  return measure(id, () => application(run, origin, identity));
}

export function workerRouteChecks(
  worker: {
    id: string;
    ssh: string;
    tailnetTarget?: string;
    privateOrigin?: string;
    t3ConnectOrigin?: string;
    t3EnvironmentId?: string;
  },
  run: Runner
): Promise<Check[]> {
  const { tailnetTarget, privateOrigin, t3ConnectOrigin, t3EnvironmentId } =
    worker;
  return Promise.all([
    measure(
      'tailscale:reachability',
      tailnetTarget
        ? () =>
            command(
              run,
              ['tailscale', 'ping', '--c=1', '--timeout=5s', tailnetTarget],
              8_000,
              (output) => (/^pong from /im.test(output) ? 'pass' : 'fail')
            )
        : undefined
    ),
    measure('ssh:command-readiness', () =>
      command(
        run,
        [
          ...sshArgs(worker, { readOnly: true }),
          `printf '%s\\n' '${SSH_MARKER}'`,
        ],
        10_000,
        (output) =>
          output.split(/\r?\n/).includes(SSH_MARKER) ? 'pass' : 'fail'
      )
    ),
    measure(
      't3:private-https',
      privateOrigin
        ? () => application(run, privateOrigin, t3EnvironmentId)
        : undefined
    ),
    connectRoute(run, t3ConnectOrigin, t3EnvironmentId),
    workerUplink(worker, run),
    workerDns(worker, run),
  ]);
}
