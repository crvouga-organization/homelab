import { readFile } from 'node:fs/promises';
import { installedT3 } from '../../bootstrap/t3-release';
import { liveServerVersion } from '../platform/t3-service';
import { sshArgs } from '../ssh';
import type { Check, FleetNode, Runner } from '../types';

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;

/** Compare the running release with the locally verified nightly. */
export function versionCheck(
  running: string | null,
  target: string,
  where: string,
  install: string
): Check {
  const observed = running?.trim() ?? '';
  if (!VERSION.test(observed) || !target)
    return {
      id: 't3:version',
      status: 'warn',
      summary: 'T3_VERSION_UNKNOWN',
      remedy: {
        action: `Fleet could not read the running T3 version on ${where}. Check the T3 service and rerun converge.`,
      },
    };
  if (observed !== target)
    return {
      id: 't3:version',
      status: 'warn',
      summary: 'T3_VERSION_SKEW',
      remedy: {
        action: `T3 on ${where} runs ${observed}; the selected nightly is ${target}. ${install}`,
      },
    };
  return {
    id: 't3:version',
    status: 'pass',
    summary: `T3 on ${where} runs ${target}, the selected nightly.`,
  };
}

export async function workerVersion(
  node: FleetNode | string,
  run: Runner
): Promise<Check> {
  // A worker pulling the deployment measures its own server locally.
  const local = typeof node === 'string';
  return versionCheck(
    (await liveServerVersion(run, local ? [] : sshArgs(node))) ?? null,
    installedT3()?.version ?? '',
    `worker ${local ? node : node.id}`,
    'Run converge for that worker: it installs the latest T3 server.'
  );
}

/** Where T3 on macOS reads its administrator policy. */
export const MACOS_POLICY = '/Library/Application Support/T3Code/policy.json';

/** `t3:updates`: T3's own updater is off by the fleet's policy, so it changes
 * through the fleet updater.
 */
export async function updatesCheck(
  policyPath: string,
  stage: string
): Promise<Check> {
  let mode: unknown;
  try {
    const policy = JSON.parse(await readFile(policyPath, 'utf8')) as {
      limits?: { updates?: { mode?: unknown } };
    };
    mode = policy.limits?.updates?.mode;
  } catch {
    mode = undefined;
  }
  return mode === 'off'
    ? {
        id: 't3:updates',
        status: 'pass',
        summary: 'T3’s own updater is off by the fleet’s policy.',
      }
    : {
        id: 't3:updates',
        status: 'fail',
        summary: 'T3_UPDATES_UNMANAGED',
        remedy: {
          action: `T3 on this machine may update itself independently of the fleet updater. Stage the fleet's policy once, as an administrator: ${stage}`,
        },
      };
}
