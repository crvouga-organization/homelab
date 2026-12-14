import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { parseDefinition, type FleetDefinition } from '../definition';
import { definitionSource, fleetJson } from '../fleet-config';
import { managerHost } from '../platform/manager-host';
import { makeReport, renderReport, reportExitCode } from '../report';
import { runCommand } from '../runner';
import { connection } from '../state/connection';
import { managerHolder } from '../state/holder';
import { stateRoot } from '../state/paths';
import { refresh, standing, type StateContext } from '../state/sync';
import type { Check, Runner } from '../types';
import type { CommandOutcome } from './contracts';

export interface FleetRestoreOptions {
  dryRun?: boolean;
  json?: boolean;
}

export interface FleetRestoreServices {
  run: Runner;
  env: NodeJS.ProcessEnv;
  home: string;
  holder?: string | null;
}

/** What a replacement manager gets back, in the order it is restored. */
export const RESTORES = [
  {
    what: 'Fleet state (roster, approved revision, configuration last applied)',
    how: 'Downloaded from the bucket by this command.',
  },
  {
    what: 'Machine policy, toolchain and checkouts',
    how: 'Rebuilt from Git by homelab converge.',
  },
  {
    what: 'CLI proxy state (provider logins, keys, Tailscale identity)',
    how: 'Restored from its encrypted snapshots by homelab proxy install (vault secrets provider only).',
  },
  {
    what: 'Monitoring hub',
    how: 'Recreated by homelab converge with its accounts and systems; metric history is lost.',
  },
  {
    what: 'T3 Code provider accounts',
    how: 'Sign in to each provider in T3 Code on the replacement manager.',
  },
];

const check = (
  id: string,
  ok: boolean,
  [pass, failure, action, missing = 'fail']: [
    string,
    string,
    string,
    ('fail' | 'warn')?,
  ]
): Check =>
  ok
    ? { id, status: 'pass', summary: pass }
    : { id, status: missing, summary: failure, remedy: { action } };

function definition(services: FleetRestoreServices): FleetDefinition | null {
  const source = definitionSource(services.env, services.home);
  if (source.kind !== 'file' || !existsSync(source.path)) return null;
  try {
    return parseDefinition(JSON.parse(readFileSync(source.path, 'utf8')));
  } catch {
    return null;
  }
}

/** Check the machine before installing Litestream or accepting a download. */
async function prerequisites(
  services: FleetRestoreServices,
  context: StateContext
): Promise<Check[]> {
  const fleet = definition(services);
  const checks: Check[] = [
    check('restore:configuration', fleet !== null, [
      'The project’s fleet.json is found and valid.',
      'No valid fleet.json was found.',
      'Run this from the project that holds your fleet.json, after git clone and npm ci.',
    ]),
    check('restore:bucket', context.bucket !== null, [
      'The bucket is named, with credentials for it.',
      'No bucket is configured.',
      `Name it under "state" in ${fleetJson(services.env, services.home)} and pass HOMELAB_BUCKET_ACCESS_KEY_ID and HOMELAB_BUCKET_SECRET_ACCESS_KEY.`,
    ]),
  ];
  const host = fleet && managerHost(fleet.manager.os);
  const [name, git, tailscale, docker] = await Promise.all([
    host?.localHostName(services.run),
    services.run(['git', '--version']),
    services.run(['tailscale', 'status', '--json']),
    services.run(['docker', 'version']),
  ]);
  if (fleet && host) {
    checks.push(
      check('restore:host-name', name === fleet.manager.id, [
        `This machine’s local host name is the manager’s id (${fleet.manager.id}).`,
        `This machine’s local host name is not the manager’s id (${fleet.manager.id}).`,
        host.platform === 'macOS'
          ? `Set it: sudo scutil --set LocalHostName ${fleet.manager.id}`
          : `Set it: sudo hostnamectl set-hostname ${fleet.manager.id}`,
      ])
    );
  }
  checks.push(
    check('restore:git', git.ok, [
      'Git is installed.',
      'Git is not installed.',
      'Install Git; converge installs everything else.',
    ])
  );
  checks.push(
    check(
      'restore:tailscale',
      tailscale.ok && /"BackendState":\s*"Running"/.test(tailscale.stdout),
      [
        'This machine is signed in to the tailnet.',
        'This machine is not signed in to the tailnet.',
        'Sign in to Tailscale and approve the device: that is a person’s.',
        'warn',
      ]
    )
  );
  checks.push(
    check('restore:container-engine', docker.ok, [
      'The container engine answers.',
      'The container engine does not answer.',
      'Install and start Docker Desktop; the proxy and the hub run in it.',
      'warn',
    ])
  );
  return checks;
}

/** Brings a replacement manager back from the bucket: `--dry-run` verifies
 * every prerequisite and lists what would be restored, changing nothing.
 */
export async function fleetRestore(
  options: FleetRestoreOptions,
  services: FleetRestoreServices = {
    run: runCommand,
    env: process.env,
    home: homedir(),
    holder: managerHolder(process.env),
  }
): Promise<CommandOutcome> {
  const reached = connection(services.env, services.home);
  const context: StateContext = {
    root: stateRoot(services.env, services.home),
    bucket: reached.bucket,
    run: services.run,
    holder: services.holder ?? null,
  };
  const checks = await prerequisites(services, context);
  const done: string[] = [];
  if (context.bucket) {
    // Check and adopt one snapshot under the same lock. A forced pull after
    // a separate check could discard changes made between the two commands.
    const apply =
      !options.dryRun && !checks.some((entry) => entry.status === 'fail');
    const stands = apply
      ? (await refresh(context)).standing
      : await standing(context);
    checks.splice(
      2,
      0,
      check(
        'restore:state',
        stands === 'bucket-ahead' || stands === 'in-sync',
        [
          'The bucket answers and holds the fleet state.',
          `The fleet state cannot be restored from the bucket: it stands "${stands}".`,
          stands === 'unreachable'
            ? 'Check mise and the bucket credentials. A dry run needs the pinned Litestream already installed. With mise available, recover installs it on first use.'
            : 'See the state:replica remedy of homelab state. Use state --restore --timestamp for a corrupt replica.',
        ]
      )
    );
    if (apply && stands === 'in-sync') {
      checks.push({
        id: 'restore:applied',
        status: 'pass',
        summary:
          'This machine holds the fleet state from the bucket. Run homelab converge (it may need --take-over while the old manager’s lease runs), then homelab proxy install.',
      });
      done.push('Restored the fleet state from the bucket.');
    }
  }
  const data = {
    ...makeReport('recover', [{ node: 'manager', checks }]),
    dryRun: options.dryRun === true,
    restores: RESTORES,
  };
  return {
    exitCode: reportExitCode(data, false),
    data,
    text: [
      ...done,
      renderReport(data),
      '',
      'Recovery steps in order:',
      ...RESTORES.map(
        (entry, index) => `${index + 1}. ${entry.what}: ${entry.how}`
      ),
    ].join('\n'),
  };
}
