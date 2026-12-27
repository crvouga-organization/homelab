import { findT3 } from './t3/cli';
import { resolveVaultConfig, usesVault } from './vault-config';
import { fleet as definition } from './fleet-config';
import { managedConnectOrigin } from './definition';
import { workerReadiness } from './worker-readiness';
import { record } from './config';
import { serviceAuth } from './service-auth';
import { launcherCheck } from './workstation-checks';
import { toolchainChecks } from './toolchain-checks';
import { workerSelection } from '../bootstrap/worker-tools';
import { githubChecks } from './github/checks';
import { secretsProvider, vaultStatus } from './secrets';
import type { Capability, Check, Runner, CommandResult } from './types';

export async function authCheck(
  capability: Capability,
  run: Runner,
  root: string,
  nodeId?: string
): Promise<Check[]> {
  if (capability === 'worker') return workerReadiness(run, nodeId, root);
  if (capability === 't3') return t3Checks(run, nodeId);
  if (capability === 'services') return serviceAuth(run);
  if (capability === 'workstation') return [await launcherCheck(run)];
  if (capability === 'github')
    return githubChecks(run, {
      definition,
      ...(nodeId === undefined ? {} : { node: nodeId }),
      secret: secretsProvider(definition.secrets, {
        run: async (argv) => {
          const result = await run(argv, { timeoutMs: 20_000 });
          return result.ok ? result.stdout : null;
        },
      }),
    });
  if (capability === 'toolchain')
    return toolchainChecks(
      root,
      run,
      definition.workers.some((node) => node.id === nodeId)
        ? workerSelection(definition, nodeId)
        : undefined
    );
  return basicAuth(capability, run, root);
}

async function basicAuth(
  capability: 'vault' | 'vscode',
  run: Runner,
  root: string
): Promise<Check[]> {
  const spec = {
    vault: {
      command: [
        'vault',
        'token',
        'lookup',
        '-format=json',
        `-address=${usesVault() ? resolveVaultConfig().addr : ''}`,
      ],
      action:
        'Authenticate to the configured Vault on this node. Do not copy a token from another computer.',
    },
    vscode: {
      command: ['code', '--list-extensions'],
      action:
        'Install the VS Code CLI on PATH and ms-vscode-remote.remote-ssh in the local editor profile.',
    },
  }[capability];
  const result = await run(spec.command, {
    cwd: root,
    timeoutMs: 15_000,
  });
  const extensions = result.stdout.toLowerCase().split(/\s+/);
  const ok =
    result.ok &&
    (capability !== 'vscode' ||
      extensions.includes('ms-vscode-remote.remote-ssh'));
  if (!ok && capability === 'vault' && usesVault()) {
    // A session that does not answer is a lapsed one only when Vault itself
    // answers; its status needs no login (`secretsLogin` in src/secrets.ts).
    const { addr } = resolveVaultConfig();
    if (!(await run(vaultStatus(addr), { cwd: root, timeoutMs: 15_000 })).ok)
      return [
        {
          id: 'auth:vault',
          status: 'fail',
          summary: 'VAULT_UNREACHABLE',
          remedy: {
            action: `Vault at ${addr} does not answer this node, or is sealed; a login or a new token does not help. On this node, vault status -address=${addr} says which: no answer is the network between them (the tailnet, DNS, the address under secrets in the fleet configuration) or a Vault that is not running; "Sealed true" is a Vault to unseal.`,
          },
        },
      ];
  }
  return [
    {
      id: `auth:${capability}`,
      status: ok ? 'pass' : 'fail',
      summary: ok
        ? `${capability} check succeeded in this process context.`
        : `${capability} check failed (${result.reason}); no credential output retained.`,
      ...(ok ? {} : { remedy: { action: spec.action } }),
    },
  ];
}

async function t3Checks(run: Runner, nodeId?: string): Promise<Check[]> {
  const t3 = await t3Executable(run);
  const config = await run([t3, 'status', '--json']);
  const worker =
    nodeId === undefined
      ? undefined
      : definition.workers.find((entry) => entry.id === nodeId);
  const privateOnly = worker !== undefined && !managedConnectOrigin(worker);
  const checks: Check[] = [t3Settings(config, privateOnly)];
  const live = await run([t3, 'environment', 'list', '--json']);
  checks.push({
    id: 't3:api',
    status: live.ok ? 'pass' : 'fail',
    summary: live.ok
      ? 'Local T3 API answered a read-only environment listing; peer connectivity is not inferred.'
      : 'Local T3 API did not answer the environment listing.',
    ...(!live.ok
      ? {
          remedy: {
            action:
              'Check t3 service status and t3 status. Inspect linked peers in T3 Settings → Connections; relink only with operator approval.',
          },
        }
      : {}),
  });
  if (nodeId === undefined)
    checks.push({
      id: 't3:end-to-end',
      status: 'skip',
      summary:
        'Relay traversal and remote peer authorization require an operator connection test; local settings are not proof.',
    });
  return checks;
}

async function t3Executable(run: Runner): Promise<string> {
  const found = await run(['sh', '-c', findT3], { timeoutMs: 5000 });
  const path = found.ok ? (found.stdout.trim().split('\n').pop() ?? '') : '';
  return /^\/[\x21-\x7e]+$/.test(path) ? path : 't3';
}

function t3Settings(config: CommandResult, privateOnly: boolean): Check {
  const fallback: Check = {
    id: 't3:settings',
    status: 'fail',
    summary: 'T3 settings unavailable or unsupported CLI response.',
    remedy: {
      action:
        'Check t3 status --json on this node for the Connect enabled and revoked settings.',
    },
  };
  try {
    const data: unknown = JSON.parse(config.stdout);
    if (config.ok && record(data) && record(data['connect'])) {
      const { enabled, revoked } = data['connect'];
      if (revoked === true)
        return {
          id: 't3:settings',
          status: 'fail',
          summary: 'T3 Connect authorization was revoked.',
          remedy: {
            action: privateOnly
              ? 'Review the revocation in T3 Connections and verify the manager’s private link with t3:paired-access. No additional tunnel is required.'
              : 'Review the revocation with the operator and restore authorization for the intended T3 Connect route.',
          },
        };
      if (revoked !== false || typeof enabled !== 'boolean') return fallback;
      if (!enabled && !privateOnly)
        return {
          id: 't3:settings',
          status: 'fail',
          summary: 'Required T3 Connect route is disabled.',
          remedy: {
            action:
              'Review t3 status and restore the required Connect route in T3 Connections. Check the configured t3ConnectOrigin on managed workers.',
          },
        };
      return {
        id: 't3:settings',
        status: 'pass',
        summary: enabled
          ? 'T3 Connect enabled and not marked revoked (settings only).'
          : 'Connect is disabled for a private worker. The manager checks authorization separately with t3:paired-access.',
      };
    }
  } catch {}
  return fallback;
}
