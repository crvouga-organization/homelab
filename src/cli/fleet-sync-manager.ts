import { inferenceNodes } from '../inference';
import { inferenceAdmission } from '../workload-policy';
import { anchorWatches, readJobs } from '../anchor-jobs/record';
import { pullStore } from '../pull/store';
import { connection } from '../state/connection';
import { blocking, type Check, type Runner } from '../types';
import { sshArgs } from '../ssh';
import { readParked } from '../state/workers';
import {
  disposableStorage,
  sshTarget,
  type FleetDefinition,
} from '../definition';
import type { ManagerNode } from '../manager-sync';
import { attempt } from '../node-converge-shared';
import { toolchainChecks } from '../toolchain-checks';
import { installedT3 } from '../../bootstrap/t3-release';
import { versionCheck } from '../t3/version';
import { liveServerVersion } from '../platform/t3-service';
import { loopbackOrigin } from '../t3/local-rpc';
import { convergeManagerHub } from '../monitoring/manager-hub';
import {
  convergeManagerObservability,
  installManagerObservability,
} from '../monitoring/observability';
import { handOver } from '../monitoring/handover';
import { retireManagerAgent } from '../monitoring/retire-beszel';
import { hostsHub, runsBeszel } from '../topology';
import { enrollManagerMonitoring } from './fleet-sync-monitoring';
import { installConfig, secretVia } from '../fleet-config';
import { IDES } from '../ide';
import { enabled, managerChecks } from '../ide/orchestrate';
import { idesOf } from '../ide/definition';
import { convergeGitIdentity, gitChecks } from '../git-identity';
import { stableWorkspace } from '../platform/t3-policy';
import { launcherCheck } from '../workstation-checks';
import { ansibleCommand } from '../platform/ansible';
import { runAnsibleWithReceipt } from '../platform/ansible-receipt';
import macos from '../../ansible/macos/policy.json';
import { scheduleIntervals } from '../schedule-check';
import { managerRunnerGroupCheck } from '../github/runners';
import { convergeGithub } from '../github/converge';
import { PACKAGE_ROOT } from '../package-info';
import { managerHealth } from '../manager-health';
import { holdManagerVault } from './fleet-sync-vault';
import { existsSync, readFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import {
  MACOS_MANAGER,
  managerHost,
  type ManagerHost,
} from '../platform/manager-host';
import { join } from 'node:path';

/** The manager converges itself locally (never over SSH) before any worker:
 * it must be the declared manager and stay awake on AC power. Without an
 * anchor it hosts the singleton services (the Beszel hub); with one it hands
 * them over.
 */
export async function convergeManager(
  definition: FleetDefinition,
  input: {
    revision: string;
    apply: boolean;
    workspace: string;
    /** Told the step that starts now, in words a progress line shows. */
    progress?: (step: string) => void;
  },
  run: Runner
): Promise<ManagerNode> {
  const started = Date.now();
  const id = definition.manager.id;
  const host = managerHost(definition.manager.os);
  const checks: Check[] = [];
  const say = (label: string) => input.progress?.(label);
  say('Checking that this is the manager');
  const [identity] = await timed(() => managerIdentity(id, run, host));
  checks.push(identity!);
  if (identity!.status === 'pass') {
    // Launchers and scheduled jobs on the manager read the installed copy.
    if (input.apply) {
      installConfig();
      // The public launcher and scheduled jobs need current even without T3.
      await stableWorkspace(input.workspace);
      say('Applying the manager playbook');
      checks.push(
        ...(await timed(() => convergeManagerPolicy(run, definition, host)))
      );
    }
    say('Measuring power, boot recovery, Docker, Vault, IDEs and health');
    checks.push(...(await managerMeasures(definition, input, run, host)));
    if (input.apply) {
      say('Converging Git and GitHub');
      checks.push(...(await managerGit(definition, input.workspace, run)));
    }
    if (input.apply && definition.services.monitoring.enabled !== false) {
      say('Converging the monitoring hub');
      const hub = await timed(() =>
        hostsHub(definition, id)
          ? convergeManagerHub(input.workspace, definition, run)
          : handOver(input.workspace, definition, run)
      );
      checks.push(...hub);
      // The manager is always a monitored system on its own hub.
      if (!runsBeszel(definition))
        checks.push(...(await retireManagerAgent(input.workspace, run)));
      else if (!hub.some(blocking)) {
        say('Enrolling the manager in monitoring');
        checks.push(
          ...(await timed(() =>
            enrollManagerMonitoring(definition, input.workspace, run)
          ))
        );
      }
      // VictoriaMetrics + Grafana, native: the hub on the manager when
      // there is no anchor, and the manager's own exporter either way.
      say('Converging observability');
      checks.push(
        ...(await attempt('observability', async () => [
          ...(hostsHub(definition, id) && definition.anchor === undefined
            ? await convergeManagerObservability(
                input.workspace,
                definition,
                run
              )
            : []),
          ...(await installManagerObservability(
            input.workspace,
            definition,
            run
          )),
        ]))
      );
    }
  }
  return {
    node: id,
    role: 'manager',
    checks,
    reachability: 'online',
    desiredRevision: input.revision,
    appliedRevision:
      input.apply && !checks.some(blocking) ? input.revision : null,
    durationMs: Date.now() - started,
  };
}

/** One step's checks, each saying how long the step took. */
async function timed(work: () => Promise<Check | Check[]>): Promise<Check[]> {
  const began = Date.now();
  const found = [await work()].flat();
  const phaseDurationMs = Date.now() - began;
  return found.map((check) => ({ phaseDurationMs, ...check }));
}

/** Steps that do not depend on each other, run side by side; their checks
 * in the order the steps are written, whichever ended first.
 */
async function together(
  steps: (() => Promise<Check | Check[]>)[]
): Promise<Check[]> {
  return (await Promise.all(steps.map(timed))).flat();
}

/** What is measured of the manager itself: each reads or holds something of
 * its own (power settings, the boot recovery job, Docker, an IDE, the
 * disk), so they run side by side once the Vault session is held.
 */
async function managerMeasures(
  definition: FleetDefinition,
  input: { apply: boolean; workspace: string },
  run: Runner,
  host: ManagerHost
): Promise<Check[]> {
  const id = definition.manager.id;
  // The Vault session comes first and alone: later steps read secrets with
  // it. Its renewal job is a launch agent: macOS managers only.
  const vault =
    host.platform === 'macOS'
      ? await timed(() =>
          attempt('manager:vault-renewal', () =>
            holdManagerVault(run, { apply: input.apply, root: PACKAGE_ROOT })
          )
        )
      : [];
  const rest = await together([
    () => managerPower(run, input.workspace, host),
    () =>
      managerBootRecovery(run, input.workspace, host, {
        monitoring: hostsHub(definition, id),
      }),
    ...(hostsHub(definition, id) ? [() => managerDocker(run)] : []),
    // Each enabled IDE: its settings, pinned version and policy. Orca and
    // Paradev answer nothing here; remoteMeshChecks measures them after the
    // workers, when every machine can register every other machine.
    () =>
      managerChecks(enabled(idesOf(definition), IDES), {
        id,
        workspace: input.workspace,
        apply: input.apply,
        run,
      }),
    () => managerHealth(run),
    () => managerRunnerGroupCheck(definition, input.apply),
  ]);
  rest.push(
    ...(await toolchainChecks(
      input.workspace,
      run,
      undefined,
      hostsHub(definition, id)
    ))
  );
  if (idesOf(definition).includes('t3')) {
    const origin = await loopbackOrigin();
    rest.push({
      ...versionCheck(
        origin ? ((await liveServerVersion(run, [], origin)) ?? null) : null,
        installedT3()?.version ?? '',
        'the manager',
        'T3 on the manager updates itself: install its pending update from the app when its active turns finish.'
      ),
      id: 't3:running-version',
    });
  }
  return [...vault, ...rest];
}

/** The Git identity, then what reads it: git asks gh for the token through
 * the helper git.yml declares, so these three keep their order.
 */
async function managerGit(
  definition: FleetDefinition,
  workspace: string,
  run: Runner
): Promise<Check[]> {
  const identity = await timed(() =>
    attempt('git:configuration', () =>
      convergeGitIdentity(workspace, definition.git, run)
    )
  );
  const { git } = definition;
  const checked = git ? await timed(() => gitChecks(git, run)) : [];
  // The same GitHub sign-in as every worker, or only a check of a person's
  // own login when the configuration names one.
  const github = await timed(() =>
    attempt('github:sync', async () => [
      await convergeGithub(workspace, run, undefined, {
        secrets: secretVia(run),
        role: 'manager',
      }),
    ])
  );
  return [...identity, ...checked, ...github];
}

function playbookPassed(cached: boolean): Check {
  return cached
    ? {
        id: 'manager:playbook',
        status: 'pass',
        summary:
          'The manager playbook is unchanged since it was last applied, and its postconditions hold.',
        reused: 'receipt',
      }
    : {
        id: 'manager:playbook',
        status: 'pass',
        summary: 'The manager playbook was checked, then applied.',
      };
}

/** converge runs only on the declared manager. */
export async function managerIdentity(
  id: string,
  run: Runner,
  host: ManagerHost = MACOS_MANAGER,
  platform: NodeJS.Platform = process.platform
): Promise<Check> {
  const local = (await host.localHostName(run)) ?? '';
  return local === id
    ? {
        id: 'manager:identity',
        status: 'pass',
        summary: `This machine is the declared fleet manager (${id}).`,
      }
    : {
        id: 'manager:identity',
        status: 'fail',
        summary: 'FLEET_NOT_MANAGER',
        remedy: {
          action:
            platform === 'darwin'
              ? `Run converge on the manager (${id}). Workers are never controlled from another worker; change the manager only by editing manager in fleet.json and moving its singleton services.`
              : `This machine runs ${platform}, and the manager is always a macOS machine. Run converge on the manager (${id}), or from a worker that can SSH to it.`,
        },
      };
}

/** Workers depend on the manager's services, so it never sleeps on AC power.
 * Measures every setting `ansible/macos/manager.yml` declares, from the same
 * policy file the playbook applies. A setting pmset does not list on AC power
 * is one this Mac does not have (a virtual Mac has no womp): the playbook
 * skips it, so it is not applicable here either.
 */
export async function managerPower(
  run: Runner,
  workspace = '.',
  host: ManagerHost = MACOS_MANAGER
): Promise<Check> {
  const { drifted, notApplicable } = await host.powerDrift(run);
  return drifted.length === 0
    ? {
        id: 'manager:power',
        status: 'pass',
        summary:
          notApplicable.length === 0
            ? 'The manager never sleeps on AC power.'
            : `The manager never sleeps on AC power; not applicable on this Mac: ${notApplicable.join(' ')}.`,
      }
    : {
        id: 'manager:power',
        status: 'fail',
        summary: drifted.includes('sleep')
          ? 'MANAGER_SLEEPS_ON_POWER'
          : `MANAGER_POWER_POLICY_DRIFT ${drifted.join(' ')}`,
        remedy: {
          action: `Workers lose the Beszel hub while the manager sleeps. Grant the manager its power settings once, as an administrator; every converge then applies the policy with no prompt: cd ${workspace} && ${ansibleCommand().join(' ')} -e user=$(id -un) -K ansible/macos/manager-privilege.yml`,
        },
      };
}

/** After a power cut the manager comes back by itself: the machine starts
 * again, a user session exists for its per-user services, and the container
 * engine that hosts the hub starts with it. A FileVault Mac
 * waits for a person; that is reported as a warning with its consequence.
 */
export async function managerBootRecovery(
  run: Runner,
  workspace = '.',
  host: ManagerHost = MACOS_MANAGER,
  { home = homedir(), monitoring = true } = {}
): Promise<Check> {
  const items = await host.bootRecovery(run, home, monitoring);
  const failing = items.filter((entry) => entry.status === 'fail');
  const warning = items.filter((entry) => entry.status === 'warn');
  if (!failing.length && !warning.length)
    return {
      id: 'manager:boot-recovery',
      status: 'pass',
      summary: 'The manager comes back by itself after a power cut or reboot.',
    };
  const named = failing.length ? failing : warning;
  return {
    id: 'manager:boot-recovery',
    status: failing.length ? 'fail' : 'warn',
    summary: `MANAGER_BOOT_RECOVERY_INCOMPLETE ${named.map((entry) => entry.item).join(' ')}`,
    remedy: {
      action: [
        ...[...failing, ...warning].map((entry) => entry.detail),
        host.bootRemedy(workspace),
      ].join(' '),
    },
  };
}

/** The receipt of the manager's own playbook, beside the workers' ones. */
export const MANAGER_RECEIPT = 'macos-manager';

type ManagerPolicy = Pick<
  FleetDefinition,
  'manager' | 'storage' | 'github' | 'services' | 'workers' | 'anchor' | 'ides'
>;

function inferenceInput({ services, workers, manager }: ManagerPolicy) {
  if (!services.inference || services.inference.gateway) return undefined;
  const { catalog, cloudflare } = services.inference;
  const nodes = inferenceNodes(services.inference);
  const parked = readParked();
  const active = Object.entries(nodes).filter(
    ([id]) => id === manager.id || !Object.hasOwn(parked, id)
  );
  return {
    catalog,
    ...(cloudflare ? { cloudflare } : {}),
    nodes: Object.fromEntries(
      active.map(([id, node]) => {
        if (id === manager.id) return [id, { ...node, ssh: null }];
        const worker = workers.find((entry) => entry.id === id)!;
        const ssh = sshArgs({ id, ssh: sshTarget(worker) });
        return [id, { ...node, ...inferenceAdmission(worker), ssh }];
      })
    ),
  };
}

function managerPlaybookInput(
  definition: ManagerPolicy
): Record<string, unknown> {
  return {
    fleet_inference: inferenceInput(definition),
    ...(!hostsHub(definition, definition.manager.id)
      ? { fleet_monitoring_enabled: false }
      : {}),
    fleet_t3_enabled: idesOf(definition).includes('t3'),
    fleet_watch_minutes: scheduleIntervals(definition.manager).watchMinutes,
    fleet_placement: definition.manager.placement,
    // The disk GC's policy (storage.disposable in fleet.json).
    fleet_storage_disposable: disposableStorage(definition),
    fleet_storage_target_used_percent: definition.storage?.targetUsedPercent,
  };
}

/** The manager playbook's postconditions, in the order a receipt rechecks them.
 * The old runner listener must stay unloaded. Workers run the static count.
 */
async function managerPolicyHolds(
  run: Runner,
  host: ManagerHost,
  uid: number,
  {
    monitoring,
    watches,
    t3,
  }: { monitoring: boolean; watches: boolean; t3: boolean }
): Promise<boolean> {
  if (
    !monitoring &&
    (await jobLoaded(run, uid, macos.dockerDesktop.loginAgent))
  )
    return false;
  if ((await host.powerDrift(run)).drifted.length !== 0) return false;
  if ((await launcherCheck(run)).status !== 'pass') return false;
  if ((await watchLoaded(run, uid)) !== watches) return false;
  if ((await jobLoaded(run, uid, 'dev.homelab.t3-update')) !== t3) return false;
  if (!(await jobLoaded(run, uid, macos.diskGc.label))) return false;
  if (!(await jobLoaded(run, uid, macos.worktreeReaper.label))) return false;
  if (!(await jobLoaded(run, uid, macos.buildPressure.label))) return false;
  // A loaded listener is the old balancer. Converge removes it.
  if (await jobLoaded(run, uid, macos.actionsRunners.label)) return false;
  return true;
}

async function tunnelCredentials(run: Runner) {
  const read = secretVia(run);
  const account = await read('inference-cloudflare-account');
  const token = await read('inference-cloudflare-token');
  if (
    !account ||
    !/^[a-f0-9]{32}$/.test(account) ||
    !token ||
    !/^[A-Za-z0-9._~-]{20,512}$/.test(token)
  )
    return null;
  return { account, token };
}

/** Whether the notify job belongs on the manager: in a fleet without an
 * anchor always, and in one with an anchor only while the job an earlier
 * release installed waits for the anchor to take the work over.
 */
async function managerWatches(
  run: Runner,
  { anchor }: ManagerPolicy,
  uid: number,
  anchorAtWork: () => Promise<boolean>
): Promise<boolean> {
  if (!anchor) return true;
  return (await watchLoaded(run, uid)) && !(await anchorAtWork());
}

async function anchorIsAtWork(definition: ManagerPolicy): Promise<boolean> {
  const store = pullStore(connection().bucket);
  const jobs = store && (await readJobs(store).catch(() => null));
  return anchorWatches(jobs, definition, new Date());
}

async function managerVariables(
  run: Runner,
  definition: ManagerPolicy,
  watches: boolean
) {
  const variables = managerPlaybookInput(definition);
  if (!watches) variables['fleet_watch_enabled'] = false;
  if (definition.services.inference?.cloudflare) {
    const credentials = await tunnelCredentials(run);
    if (!credentials) return null;
    variables['inference_cloudflare'] = credentials;
  }
  if (definition.services.inference?.credentials === 'provider') {
    const read = secretVia(run);
    const token = await read('inference-token');
    const admin = await read('inference-admin');
    const valid = /^[A-Za-z0-9._~-]{32,256}$/;
    if (
      !token ||
      !admin ||
      !valid.test(token) ||
      !valid.test(admin) ||
      token === admin
    )
      return null;
    variables['inference_keys'] = {
      'inference-token': token,
      'inference-admin': admin,
    };
  }
  return variables;
}

/** On every applying sync the manager applies `ansible/macos/manager.yml`
 * like a worker applies its baseline: in check mode first, then for real,
 * with a receipt that skips an unchanged playbook while its postconditions
 * hold, and a full re-apply at least once a day. It never asks for a
 * password: what needs root goes through the grant manager-privilege.yml
 * installs once, and the playbook skips it without the grant.
 */
export async function convergeManagerPolicy(
  run: Runner,
  definition: ManagerPolicy,
  host: ManagerHost = MACOS_MANAGER,
  {
    root = PACKAGE_ROOT,
    home,
    scratch,
    receipts,
    uid = userInfo().uid,
    now,
    anchorAtWork = () => anchorIsAtWork(definition),
  }: {
    root?: string;
    home?: string;
    scratch?: string;
    receipts?: string;
    uid?: number;
    now?: number;
    /** Whether the fleet's anchor watches it; tests replace it. */
    anchorAtWork?: () => Promise<boolean>;
  } = {}
): Promise<Check> {
  if (host.platform !== 'macOS')
    return {
      id: 'manager:playbook',
      status: 'not-applicable',
      summary: 'The manager playbook is for a macOS manager.',
    };
  const watches = await managerWatches(run, definition, uid, anchorAtWork);
  const variables = await managerVariables(run, definition, watches);
  if (!variables)
    return {
      id: 'manager:playbook',
      status: 'fail',
      summary: 'INFERENCE_CREDENTIALS_INVALID',
      remedy: {
        action:
          'Check the configured inference credentials and, when publishing, the Cloudflare account ID and tunnel read token in the manager secrets provider.',
      },
    };
  const result = await runAnsibleWithReceipt(
    run,
    join(root, 'ansible/macos/manager.yml'),
    {
      cwd: join(root, 'ansible/macos'),
      timeoutMs: 300_000,
      input: JSON.stringify(variables),
    },
    {
      name: MANAGER_RECEIPT,
      // The disk GC job runs the workers' collector with their policy.
      sources: [
        join(root, 'ansible/macos'),
        join(root, 'ansible/inference'),
        join(root, 'ansible/ubuntu/disk-gc.py'),
        join(root, 'ansible/ubuntu/worktree-reaper.py'),
        join(root, 'ansible/ubuntu/policy.json'),
      ],
      checkFirst: true,
      verify: async () =>
        (await managerPolicyHolds(run, host, uid, {
          monitoring: hostsHub(definition, definition.manager.id),
          t3: idesOf(definition).includes('t3'),
          watches,
        })) && (await inferenceHolds(run, definition, uid, home ?? homedir())),
      ...(receipts ? { directory: receipts } : {}),
      ...(scratch ? { scratch } : {}),
      ...(now === undefined ? {} : { now }),
    }
  );
  return result.ok
    ? playbookPassed(result.cached)
    : playbookFailed(result.stage === 'check', root);
}

function playbookFailed(checking: boolean, root: string): Check {
  return {
    id: 'manager:playbook',
    status: 'fail',
    summary: checking
      ? 'MANAGER_PLAYBOOK_CHECK_FAILED'
      : 'MANAGER_PLAYBOOK_FAILED',
    remedy: {
      action: `Run the playbook in check mode on the manager and read the failing task: ${ansibleCommand().join(' ')} --check --diff ${join(root, 'ansible/macos/manager.yml')}. Nothing in it needs a password; what needs root comes from the one grant (manager-privilege.yml).`,
    },
  };
}

async function inferenceHolds(
  run: Runner,
  { services: { inference } }: ManagerPolicy,
  uid: number,
  home: string
): Promise<boolean> {
  if (!inference) return true;
  const served = !inference.gateway;
  if (
    served &&
    existsSync(join(home, '.local/share/homelab/inference/pending'))
  )
    return false;
  return (await jobLoaded(run, uid, 'dev.homelab.inference')) === served;
}

/** Whether launchd holds the notify job manager.yml installs. Reads only. */
export async function watchLoaded(run: Runner, uid: number): Promise<boolean> {
  return jobLoaded(run, uid, macos.fleetWatch.label);
}

/** Whether launchd holds a job of the user. Reads only. */
async function jobLoaded(
  run: Runner,
  uid: number,
  label: string
): Promise<boolean> {
  return (
    await run(['/bin/launchctl', 'print', `gui/${uid}/${label}`], {
      timeoutMs: 10_000,
    })
  ).ok;
}

/** The Docker Desktop release `mise.toml` pins, as the engine names itself. */
export function pinnedDockerDesktop(root = PACKAGE_ROOT): string {
  const { vars } = Bun.TOML.parse(
    readFileSync(join(root, 'mise.toml'), 'utf8')
  ) as { vars: Record<string, string> };
  return `Docker Desktop ${vars['docker_desktop_version']} (${vars['docker_desktop_build']})`;
}

/** The manager's services run in Docker Desktop, which no playbook installs
 * and which updates itself: the pinned release is measured, and a different
 * one warns instead of failing the run.
 */
export async function managerDocker(
  run: Runner,
  pinned = pinnedDockerDesktop()
): Promise<Check> {
  const result = await run(
    ['docker', 'version', '--format', '{{.Server.Platform.Name}}'],
    { timeoutMs: 20_000 }
  );
  const observed = result.ok ? result.stdout.trim() : '';
  if (observed === pinned)
    return {
      id: 'manager:docker',
      status: 'pass',
      summary: `The manager runs the pinned ${pinned}.`,
    };
  return {
    id: 'manager:docker',
    status: 'warn',
    summary: observed
      ? 'MANAGER_DOCKER_DESKTOP_DRIFT'
      : 'MANAGER_DOCKER_DESKTOP_UNOBSERVED',
    remedy: {
      action: `The manager's services are tested on ${pinned}. Install that release and turn off its automatic updates, or expect differences; converge does not install or replace Docker Desktop.`,
    },
  };
}
