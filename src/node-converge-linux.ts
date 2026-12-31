import { convergeChat } from './chat';
import { allowsWorkload } from '../bootstrap/worker-workloads';
import { convergeSingletons } from './anchor';
import {
  convergeObservabilityAgent,
  convergeObservabilityHub,
  retireObservability,
} from './monitoring/observability';
import { convergeInferenceOrigin } from './inference-origin';
import { workerVersion } from './t3/version';
import { workerClientSettings } from './t3/client-settings';
import { existsSync } from 'node:fs';
import { workerReadiness } from './worker-readiness';
import { runAnsible } from './platform/ansible';
import { runAnsibleWithReceipt } from './platform/ansible-receipt';
import {
  BASELINE_RECEIPT,
  baselineServicesActive,
  ubuntuBaseline,
} from './platform/ubuntu-baseline';
import {
  loadedT3Policy,
  stageT3Policy,
  stablePath,
  stableWorkspace,
} from './platform/t3-policy';
import { verifyUbuntuBoot } from './platform/ubuntu-verify';
import { verifyResourceSafety } from './platform/resource-verify';
import { convergeT3Route, T3_ROUTE } from './platform/t3-route';
import { IDES } from './ide';
import { enabled, settingsChecks } from './ide/orchestrate';
import { idesOf } from './ide/definition';
import { fleet, secretVia } from './fleet-config';
import { hasWorkerRunners } from './github/policy';
import { convergeAccountPassword } from './account-password';
import { disposableStorage, rebootsWhileBusy } from './definition';
import { managedT3 } from '../bootstrap/native-t3';
import {
  convergeT3Service,
  runningVersionCheck,
  t3StartedAt,
  t3Unit,
} from './platform/t3-service';
import { upsHost, upsShared } from './ups';
import { featuresCheck, presentParts, workerFeatures } from './worker-features';
import { headlessCheck } from './platform/headless';
import { toolchainChecks } from './toolchain-checks';
import policy from '../ansible/ubuntu/policy.json';
import { userInfo } from 'node:os';
import { resolve } from 'node:path';
import { auditUbuntu } from './platform/ubuntu-audit';
import { detectMachineClass } from './machine/machine-class';
import { convergeGitIdentity } from './git-identity';
import { workerSelection } from '../bootstrap/worker-tools';
import { workerExposure } from './exposure';
import { agentSessionLimit } from './agent-session-limit';
import { attempt, configureWorkstation } from './node-converge-shared';
import { loginServer } from './tailnet-control';
import { tailscaleConfiguration } from './tailscale-configuration';
import type { Check, Runner } from './types';

/** Ubuntu worker convergence: Ansible owns OS policy, services and recovery; the
 * native T3 owner runs only after the baseline passes.
 */
export async function convergeLinux(
  root: string,
  target: {
    node: string;
    revision: string;
    restartBusy?: boolean;
    clientSettings?: string;
    /** The pull agent, not a person waiting on the result. */
    pull?: boolean;
  },
  run: Runner
): Promise<Check[]> {
  const { node, pull } = target;
  const restartBusy = target.restartBusy === true;
  const audit = await auditUbuntu(run);
  if (!audit.supported || !audit.passwordlessSudo)
    return [
      {
        id: 'ubuntu:prerequisites',
        status: 'fail',
        summary: audit.supported
          ? 'SUDO_AUTHORIZATION_REQUIRED'
          : 'UBUNTU_BASELINE_MISMATCH',
        remedy: {
          action:
            'Authorize designated-user sudo through the manager enrollment flow; unsupported releases require an explicit migration.',
        },
      },
    ];
  const checks: Check[] = [];
  checks.push(
    ...(await attempt('tailscale:configuration', async () => [
      await applyTailscale(root, node, run, pull),
    ]))
  );
  const features = workerFeatures(fleet, node);
  // Screen sharing needed the desktop session, which no worker has now: a
  // worker that shared its screen retires it before the firewall changes.
  if (existsSync('/etc/systemd/system/homelab-rdp-credential.service')) {
    const user = userInfo();
    const retired = await runAnsible(
      run,
      resolve(root, 'ansible/ubuntu/retire-screen-sharing.yml'),
      {
        input: JSON.stringify({
          development_user: user.username,
          development_uid: user.uid,
          development_home: user.homedir,
        }),
        timeoutMs: 120_000,
      }
    );
    if (!retired.ok)
      return [
        ...checks,
        {
          id: 'worker:screen-sharing-policy',
          status: 'fail',
          summary: 'RDP_RETIREMENT_FAILED',
          remedy: {
            action:
              'Restore the enrolled user session and rerun converge before changing the firewall.',
          },
        },
      ];
  }
  const before = await presentParts(run, userInfo().username, features);
  const { baseline, verified } = await baselineStep(root, run, node, pull);
  checks.push(...baseline, ...verified);
  checks.push(
    featuresCheck(
      features,
      await presentParts(run, userInfo().username, features),
      before
    )
  );
  // The singleton services need the baseline's Docker and nothing after it;
  // an inference origin needs only the baseline.
  if (!baseline.some((check) => check.status === 'fail'))
    checks.push(
      ...(await attempt('beszel:hub', () =>
        convergeSingletons(root, node, fleet, run)
      )),
      ...(await attempt('observability', () =>
        convergeObservabilityOnWorker(root, node, fleet, run)
      )),
      ...(await attempt('inference:origin', () =>
        convergeInferenceOrigin(root, node, fleet, { run })
      )),
      ...(await attempt('chat:service', () =>
        convergeChat(root, node, fleet, run)
      ))
    );
  checks.push(
    ...(await t3AfterBaseline(root, { ...target, baseline, run, restartBusy }))
  );
  checks.push(
    ...(await attempt('workstation:configuration', () =>
      configureWorkstation(root, run, node)
    ))
  );
  if (allowsWorkload(fleet, node, 'development')) {
    checks.push(
      ...(await attempt('git:configuration', () =>
        convergeGitIdentity(root, fleet.git, run)
      ))
    );
    checks.push(
      ...(await attempt('worker:account-password', async () => [
        await convergeAccountPassword(
          root,
          userInfo().username,
          secretVia(run),
          run
        ),
      ]))
    );
  }
  checks.push(
    ...(await attempt('worker:readiness', () => workerReadiness(run, node)))
  );
  checks.push(
    ...(await toolchainChecks(root, run, workerSelection(fleet, node)))
  );
  return checks;
}

/** Applies the baseline (skipped on an unchanged, verified receipt), then
 * measures boot and resource policy. Self-healing: if a skipped baseline's
 * effective policy no longer verifies, the baseline is applied in full and
 * measured again in the same run.
 */
async function baselineStep(
  root: string,
  run: Runner,
  node: string,
  pull?: boolean
): Promise<{ baseline: Check[]; verified: Check[] }> {
  const { machine } = await detectMachineClass(run);
  const measure = async () => [
    ...(await attempt('ubuntu:boot-policy', () =>
      verifyUbuntuBoot(userInfo().username, run, machine)
    )),
    ...(await attempt('ubuntu:resource-safety', () =>
      verifyResourceSafety(userInfo().homedir, run)
    )),
    // A desktop that came back (a package that pulled it in) reapplies the
    // baseline, which removes it again.
    ...(await attempt('worker:headless', async () => [
      await headlessCheck(run),
    ])),
  ];
  let cached = false;
  let baseline = await attempt('ubuntu:baseline', async () => {
    await stableWorkspace(root);
    const applied = await applyBaseline({
      root,
      run,
      force: false,
      node,
      pull,
    });
    cached = applied.cached;
    return applied.checks;
  });
  let verified = await measure();
  if (cached && verified.some((check) => check.status === 'fail')) {
    baseline = await attempt('ubuntu:baseline', async () => {
      return (await applyBaseline({ root, run, force: true, node, pull }))
        .checks;
    });
    verified = await measure();
  }
  return { baseline, verified };
}

async function applyBaseline({
  root,
  run,
  force,
  node,
  pull,
}: {
  root: string;
  run: Runner;
  force: boolean;
  node: string;
  pull?: boolean | undefined;
}): Promise<{ cached: boolean; checks: Check[] }> {
  const user = userInfo();
  const features = workerFeatures(fleet, node);
  const runners = hasWorkerRunners(fleet, node);
  const development = allowsWorkload(fleet, node, 'development');
  const ups = upsHost(fleet, node);
  const ubuntu = resolve(root, 'ansible/ubuntu');
  return ubuntuBaseline(
    run,
    resolve(ubuntu, 'baseline.yml'),
    {
      cwd: ubuntu,
      input: JSON.stringify({
        // A push waits for the result, so it waits out unattended updates
        // holding the package lock; the pull retries in two minutes and
        // keeps the short wait.
        apt_lock_timeout_seconds: pull
          ? policy.aptLockTimeoutSeconds
          : policy.aptLockLongTimeoutSeconds,
        development_source: stablePath(root),
        development_user: user.username,
        development_uid: user.uid,
        development_home: user.homedir,
        worker_node_id: node,
        // The web profile brings headless Chromium (tasks/browser.yml).
        worker_tool_profiles: workerSelection(fleet, node).profiles,
        // What the firewall opens beyond the tailnet (tasks/firewall.yml).
        worker_exposure: workerExposure(fleet, node).policy,
        // What the declared features leave out (tasks/features.yml).
        worker_containers: features.containers,
        // 0: no limit declared, so its unit is removed
        // (tasks/agent-session-limit.yml).
        worker_agent_session_limit: agentSessionLimit(fleet, node) ?? 0,
        // The disk GC's policy (tasks/resources.yml, storage.disposable).
        fleet_storage_disposable: disposableStorage(fleet),
        fleet_storage_target_used_percent: fleet.storage?.targetUsedPercent,
        // Whether an overdue reboot may end agent turns (tasks/updates.yml).
        fleet_reboot_while_busy: rebootsWhileBusy(fleet),
        actions_runners: runners,
        worker_development: development,
        // Empty: this worker runs on no UPS (tasks/ups.yml).
        worker_ups_host: ups ?? '',
        worker_ups_shared: upsShared(fleet, node),
      }),
    },
    {
      name: BASELINE_RECEIPT,
      sources: [ubuntu, resolve(root, 'ansible/github')],
      force,
      verify: () =>
        baselineServicesActive(run, {
          features,
          runners,
          development,
          ups: ups !== null,
        }),
    }
  );
}

/** A worker that was never logged in joins under its declared ID when the
 * seed or the bootstrap left it a single-use key; the key carries the fleet's
 * tag. A failed play is reported by the code it stopped on.
 */
async function applyTailscale(
  root: string,
  node: string,
  run: Runner,
  pull?: boolean
): Promise<Check> {
  const ubuntu = resolve(root, 'ansible/ubuntu');
  const running = async () => {
    const status = await run(['tailscale', 'status', '--json']);
    return (
      status.ok &&
      (JSON.parse(status.stdout) as { BackendState?: unknown }).BackendState ===
        'Running'
    );
  };
  const tailscale = await runAnsibleWithReceipt(
    run,
    'tailscale.yml',
    {
      cwd: ubuntu,
      timeoutMs: 300_000,
      input: JSON.stringify({
        apt_lock_timeout_seconds: pull
          ? policy.aptLockTimeoutSeconds
          : policy.aptLockLongTimeoutSeconds,
        tailnet_hostname: node,
        tailnet_login_server: loginServer(fleet.tailnet) ?? '',
      }),
    },
    { name: 'ubuntu-tailscale', sources: [ubuntu], verify: running }
  );
  return tailscaleConfiguration(tailscale, running);
}

async function convergeT3(
  root: string,
  node: string,
  run: Runner,
  {
    restartBusy,
    clientSettings,
  }: { restartBusy: boolean; clientSettings?: string }
): Promise<Check[]> {
  const artifact = managedT3();
  const startedAt = await t3StartedAt(run);
  const checks = await convergeT3Service(artifact, run, {
    prepare: async () => {
      const staged = await stageT3Policy(root, artifact.path, run, {
        node,
        restartBusy,
      });
      return staged.status === 'pass' ? [] : [staged];
    },
    install: () => installT3Headless(root, artifact.path, run, restartBusy),
  });
  const serviceReady = checks.some(
    (check) => check.id === 't3:service' && check.status === 'pass'
  );
  if (!serviceReady) return checks;
  if (clientSettings)
    checks.push(await workerClientSettings(clientSettings, run));
  if (checks.every((check) => check.status === 'pass'))
    checks.push(
      await loadedT3Policy(artifact.path, run, {
        restarted: startedAt !== (await t3StartedAt(run)),
      })
    );
  // Settings are watched by T3: providers, names and the profile apply
  // without a restart.
  checks.push(
    ...(await settingsChecks(enabled(idesOf(fleet), IDES), {
      id: node,
      workspace: root,
      apply: true,
      run,
    }))
  );
  const version = await runningVersionCheck(run, userInfo().uid, Date.now());
  checks.push(version, await workerVersion(node, run));
  if (version.status !== 'fail')
    checks.push(
      ...(await convergeT3Route(run, () => publishT3Route(root, run)))
    );
  checks.push(...(await enableWorkerRecovery(root, run)));
  return checks;
}

async function publishT3Route(root: string, run: Runner): Promise<boolean> {
  const result = await runAnsible(run, 't3-route.yml', {
    cwd: resolve(root, 'ansible/ubuntu'),
    input: JSON.stringify({ t3_route_target: T3_ROUTE.proxy }),
    timeoutMs: 60_000,
  });
  return result.ok;
}

/** A worker's T3: the verified server the toolchain installed, as a lingering
 * user service (t3-headless.yml). */
export async function installT3Headless(
  root: string,
  server: string,
  run: Runner,
  restartBusy: boolean
): Promise<boolean> {
  const user = userInfo();
  const ubuntu = resolve(root, 'ansible/ubuntu');
  const unit = t3Unit();
  const result = await runAnsibleWithReceipt(
    run,
    resolve(ubuntu, 't3-headless.yml'),
    {
      cwd: ubuntu,
      timeoutMs: 600_000,
      input: JSON.stringify({
        development_source: stablePath(root),
        development_user: user.username,
        development_uid: user.uid,
        development_home: user.homedir,
        t3_server_path: server,
        t3_restart_busy: restartBusy,
      }),
    },
    {
      name: 'ubuntu-t3-headless',
      sources: [ubuntu],
      // A stopped or disabled server reruns the play, which starts it.
      verify: async () =>
        (await run(['systemctl', '--user', 'is-enabled', '--quiet', unit]))
          .ok &&
        (await run(['systemctl', '--user', 'is-active', '--quiet', unit])).ok &&
        (
          await run([
            'systemctl',
            '--user',
            'is-enabled',
            '--quiet',
            'homelab-t3-update.timer',
          ])
        ).ok &&
        (
          await run([
            'systemctl',
            '--user',
            'is-active',
            '--quiet',
            'homelab-t3-update.timer',
          ])
        ).ok,
    }
  );
  return result.ok;
}

async function t3AfterBaseline(
  root: string,
  context: {
    node: string;
    baseline: Check[];
    run: Runner;
    restartBusy: boolean;
    clientSettings?: string;
  }
): Promise<Check[]> {
  const { node, baseline, run } = context;
  if (baseline.some((check) => check.status !== 'pass'))
    return [
      {
        id: 't3:prerequisites',
        status: 'skip',
        summary: 'T3_BASELINE_PREREQUISITES_REQUIRED',
        remedy: {
          action:
            'Complete the designated-user baseline and lingering policy before changing native service lifecycle. Existing service state is preserved.',
        },
      },
    ];
  return attempt('t3:service', () => convergeT3(root, node, run, context));
}

async function enableWorkerRecovery(
  root: string,
  run: Runner
): Promise<Check[]> {
  const user = userInfo();
  const ubuntu = resolve(root, 'ansible/ubuntu');
  const result = await runAnsibleWithReceipt(
    run,
    resolve(ubuntu, 'recovery.yml'),
    {
      cwd: root,
      timeoutMs: 60_000,
      input: JSON.stringify({
        development_source: stablePath(root),
        development_user: user.username,
        development_uid: user.uid,
        development_home: user.homedir,
        t3_unit: t3Unit(),
      }),
    },
    {
      name: 'ubuntu-recovery',
      sources: [ubuntu],
      verify: async () =>
        (
          await run([
            'systemctl',
            '--user',
            'is-active',
            '--quiet',
            'personal-worker-recovery.timer',
          ])
        ).ok,
    }
  );
  return [
    {
      id: 'worker:service-recovery',
      status: result.ok ? 'pass' : 'fail',
      summary: result.ok
        ? `T3 recovery enabled: a stopped server is started and an unresponsive one restarted after three failed one-minute health checks.`
        : 'WORKER_RECOVERY_SETUP_FAILED',
    },
  ];
}

/** The anchor converges the observability hub itself; every worker runs its
 * exporters; a former anchor retires its hub, keeping its data. */
export async function convergeObservabilityOnWorker(
  root: string,
  node: string,
  definition: typeof fleet,
  run: Runner
): Promise<Check[]> {
  if (definition.services.monitoring.enabled === false) return [];
  if (definition.anchor === node)
    return [
      ...(await convergeObservabilityHub(root, definition, run)),
      ...(await convergeObservabilityAgent(root, definition, node, run)),
    ];
  if (definition.anchor !== undefined && definition.anchor !== node) {
    // A worker that used to host the hub retires it; exporters stay.
    const retired = await retireObservability(root, run);
    return [
      ...retired,
      ...(await convergeObservabilityAgent(root, definition, node, run)),
    ];
  }
  return convergeObservabilityAgent(root, definition, node, run);
}
