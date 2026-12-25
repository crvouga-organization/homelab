import { createSign } from 'node:crypto';
import ubuntu from '../../ansible/ubuntu/policy.json';
import {
  sshTarget,
  type FleetDefinition,
  type MachineDefinition,
} from '../definition';
import { fleet, secret as fleetSecret } from '../fleet-config';
import { runCommand } from '../runner';
import type { SecretsProvider } from '../secrets';
import { unreadSecretCode } from '../secrets-blocked';
import { sshArgs } from '../ssh';
import type { Check, Runner } from '../types';
import { githubPolicy, hasWorkerRunners, type GithubRunners } from './policy';

/** Between the global namespace, the namespace, the machine and the index. */
const RUNNER_SEPARATOR = '--';

/** GitHub accepts a runner name of at most 64 characters. */
const RUNNER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const HELPER_ERRORS = new Set([
  'RUNNER_INSTALL_MISSING',
  'RUNNER_PRIVILEGE',
  'RUNNER_START_FAILED',
  'RUNNER_REQUEST',
]);

const API = 'https://api.github.com';

export interface WorkerRunnerFailure {
  worker: string;
  code: string;
}

/** What `homelab runners` reports. A registration token never appears here. */
export interface RunnerReport {
  ok: boolean;
  dryRun?: boolean;
  /** Set only when the fleet does not declare runners. */
  declared?: false;
  code?: string;
  organization?: string;
  namespace?: string;
  count?: number;
  runners?: { worker: string; names: string[] }[];
  failed?: WorkerRunnerFailure[];
}

export interface RunnerHooks {
  definition?: FleetDefinition;
  run?: Runner;
  secret?: SecretsProvider;
  /** Replaces token minting. Called only when a runner is not registered yet.
   * A dry run never calls it. The private key is not sent to a worker.
   */
  mint?: (
    policy: GithubRunners,
    privateKey: string
  ) => Promise<{ token: string } | null>;
  fetch?: typeof fetch;
  /** Ensure this worker only. */
  only?: string;
}

interface Assignment {
  worker: MachineDefinition;
  names: string[];
  labels: string[];
}

/** `{global}--{namespace}--{machine}--{n}`, or null when it would not be a
 * GitHub runner name. A part cannot contain `--`.
 */
function runnerName(
  globalNamespace: string,
  namespace: string,
  machine: string,
  nth: number
): string | null {
  const parts = [globalNamespace, namespace, machine, String(nth)];
  if (parts.some((part) => part.includes(RUNNER_SEPARATOR))) return null;
  const name = parts.join(RUNNER_SEPARATOR);
  return RUNNER_NAME.test(name) ? name : null;
}

function labelsFor(policy: GithubRunners, machine: string): string[] {
  const labels = [...policy.labels];
  if (!labels.includes(machine)) labels.push(machine);
  return labels;
}

function assignments(
  policy: GithubRunners,
  definition: FleetDefinition,
  only?: string
): Assignment[] | { code: 'RUNNER_NAME' } {
  const workers = definition.workers.filter(
    (worker) =>
      (only === undefined || worker.id === only) &&
      hasWorkerRunners(definition, worker.id)
  );
  const planned: Assignment[] = [];
  for (const worker of workers) {
    const names: string[] = [];
    for (let nth = 1; nth <= policy.count; nth += 1) {
      const name = runnerName(
        policy.globalNamespace,
        policy.name,
        worker.id,
        nth
      );
      if (!name) return { code: 'RUNNER_NAME' };
      names.push(name);
    }
    planned.push({ worker, names, labels: labelsFor(policy, worker.id) });
  }
  return planned;
}

function reportOf(
  policy: GithubRunners,
  planned: Assignment[],
  dryRun: boolean
): RunnerReport {
  return {
    ok: true,
    ...(dryRun ? { dryRun: true } : {}),
    organization: policy.organization,
    namespace: policy.name,
    count: policy.count,
    runners: planned.map((item) => ({
      worker: item.worker.id,
      names: item.names,
    })),
  };
}

/** The names converge would register. It reads no key and contacts no one. */
export function planRunners(hooks: RunnerHooks = {}): RunnerReport {
  const definition = hooks.definition ?? fleet;
  const policy = githubPolicy(definition).runners;
  if (!policy) return { ok: true, declared: false, dryRun: true };
  const planned = assignments(policy, definition, hooks.only);
  if ('code' in planned) return { ok: false, code: planned.code, dryRun: true };
  return reportOf(policy, planned, true);
}

function appJwt(
  clientId: string,
  privateKey: string,
  now = Date.now()
): string | null {
  try {
    const header = Buffer.from(
      JSON.stringify({ alg: 'RS256', typ: 'JWT' })
    ).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        iat: Math.floor(now / 1000) - 60,
        exp: Math.floor(now / 1000) + 9 * 60,
        iss: clientId,
      })
    ).toString('base64url');
    const sign = createSign('RSA-SHA256');
    sign.update(`${header}.${payload}`);
    sign.end();
    const signature = sign.sign(privateKey).toString('base64url');
    return `${header}.${payload}.${signature}`;
  } catch {
    return null;
  }
}

async function postToken(
  url: string,
  authorization: string,
  fetchImpl: typeof fetch
): Promise<string | null> {
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      signal: AbortSignal.timeout(30_000),
      headers: {
        Authorization: authorization,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'homelab',
      },
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { token?: unknown };
    return typeof body.token === 'string' && body.token ? body.token : null;
  } catch {
    return null;
  }
}

/** An organisation registration token. It is not the App private key. */
async function registrationTokens(
  policy: GithubRunners,
  privateKey: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ token: string } | null> {
  const jwt = appJwt(policy.app.clientId, privateKey);
  if (!jwt) return null;
  const access = await postToken(
    `${API}/app/installations/${policy.app.installationId}/access_tokens`,
    `Bearer ${jwt}`,
    fetchImpl
  );
  if (!access) return null;
  const token = await postToken(
    `${API}/orgs/${policy.organization}/actions/runners/registration-token`,
    `Bearer ${access}`,
    fetchImpl
  );
  return token ? { token } : null;
}

async function installationAccess(
  policy: GithubRunners,
  privateKey: string,
  fetchImpl: typeof fetch
): Promise<string | null> {
  const jwt = appJwt(policy.app.clientId, privateKey);
  if (!jwt) return null;
  return postToken(
    `${API}/app/installations/${policy.app.installationId}/access_tokens`,
    `Bearer ${jwt}`,
    fetchImpl
  );
}

async function githubJson(
  url: string,
  access: string,
  fetchImpl: typeof fetch,
  init: RequestInit = {}
): Promise<unknown> {
  const response = await fetchImpl(url, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      Authorization: `Bearer ${access}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'homelab',
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...init.headers,
    },
  });
  if (!response.ok) return null;
  if (response.status === 204) return {};
  return response.json();
}

interface RunnerGroup {
  id: number;
  name: string;
  visibility?: string;
}

async function selectedGroup(
  policy: GithubRunners,
  access: string,
  fetchImpl: typeof fetch
): Promise<RunnerGroup | null> {
  const listed = (await githubJson(
    `${API}/orgs/${policy.organization}/actions/runner-groups`,
    access,
    fetchImpl
  )) as { runner_groups?: RunnerGroup[] } | null;
  const found = listed?.runner_groups?.find(
    (item) => item.name === policy.group
  );
  if (!found) {
    const created = (await githubJson(
      `${API}/orgs/${policy.organization}/actions/runner-groups`,
      access,
      fetchImpl,
      {
        method: 'POST',
        body: JSON.stringify({ name: policy.group, visibility: 'selected' }),
      }
    )) as RunnerGroup | null;
    return created?.id ? created : null;
  }
  if (found.visibility === 'selected') return found;
  const updated = await githubJson(
    `${API}/orgs/${policy.organization}/actions/runner-groups/${found.id}`,
    access,
    fetchImpl,
    { method: 'PATCH', body: JSON.stringify({ visibility: 'selected' }) }
  );
  return updated ? found : null;
}

async function repositoryIds(
  policy: GithubRunners,
  access: string,
  fetchImpl: typeof fetch
): Promise<number[] | null> {
  const ids: number[] = [];
  for (const repository of policy.repositories) {
    const found = (await githubJson(
      `${API}/repos/${repository}`,
      access,
      fetchImpl
    )) as { id?: number } | null;
    if (!found?.id) return null;
    ids.push(found.id);
  }
  return ids;
}

/** Create the declared group if needed and keep it to the declared
 * repositories. A hand-widened group is narrowed back. */
export async function ensureRunnerGroup(
  policy: GithubRunners,
  privateKey: string,
  fetchImpl: typeof fetch = fetch
): Promise<boolean> {
  const access = await installationAccess(policy, privateKey, fetchImpl);
  if (!access) return false;
  const group = await selectedGroup(policy, access, fetchImpl);
  if (!group) return false;
  const ids = await repositoryIds(policy, access, fetchImpl);
  if (!ids) return false;
  const set = await githubJson(
    `${API}/orgs/${policy.organization}/actions/runner-groups/${group.id}/repositories`,
    access,
    fetchImpl,
    {
      method: 'PUT',
      body: JSON.stringify({ selected_repository_ids: ids }),
    }
  );
  return set !== null;
}

/** The manager's group check: reads the App key, then measures the group. */
export async function managerRunnerGroupCheck(
  policy: GithubRunners,
  secret: SecretsProvider = fleetSecret,
  fetchImpl: typeof fetch = fetch
): Promise<Check> {
  const privateKey = await secret('github-runners-app-key');
  if (!privateKey) {
    const code = await unreadSecretCode(secret, 'GITHUB_RUNNERS_KEY_MISSING');
    return {
      id: 'runners:group-access',
      status: 'fail',
      summary: code,
      remedy: {
        action:
          'Put the GitHub App private key in the secrets provider under github-runners-app-key, then run converge.',
      },
    };
  }
  return checkRunnerGroup(policy, privateKey, fetchImpl);
}

/** Read-only: the group is selected and names exactly the declared repositories. */
export async function checkRunnerGroup(
  policy: GithubRunners,
  privateKey: string,
  fetchImpl: typeof fetch = fetch
): Promise<Check> {
  const id = 'runners:group-access';
  const access = await installationAccess(policy, privateKey, fetchImpl);
  if (!access)
    return {
      id,
      status: 'fail',
      summary: 'RUNNERS_GROUP_UNREADABLE',
      remedy: {
        action:
          'The GitHub App could not read runner groups. Give it organization_self_hosted_runners and run converge.',
      },
    };
  const listed = (await githubJson(
    `${API}/orgs/${policy.organization}/actions/runner-groups`,
    access,
    fetchImpl
  )) as { runner_groups?: RunnerGroup[] } | null;
  const group = listed?.runner_groups?.find(
    (item) => item.name === policy.group
  );
  if (!group || group.visibility !== 'selected')
    return {
      id,
      status: 'fail',
      summary: 'RUNNERS_GROUP_WIDE',
      remedy: {
        action:
          'Run homelab converge: it creates the declared runner group and limits it to github.runners.repositories.',
      },
    };
  const repos = (await githubJson(
    `${API}/orgs/${policy.organization}/actions/runner-groups/${group.id}/repositories`,
    access,
    fetchImpl
  )) as { repositories?: { full_name?: string }[] } | null;
  const held = (repos?.repositories ?? [])
    .map((item) => item.full_name)
    .filter((name): name is string => Boolean(name))
    .sort();
  const wanted = [...policy.repositories].sort();
  if (held.join('\n') !== wanted.join('\n'))
    return {
      id,
      status: 'fail',
      summary: 'RUNNERS_GROUP_REPOSITORIES',
      remedy: {
        action:
          'Run homelab converge: it narrows the runner group back to the declared repositories.',
      },
    };
  return {
    id,
    status: 'pass',
    summary: `The runner group ${policy.group} serves ${wanted.join(', ')}.`,
  };
}

function helperCode(stdout: string): string | null {
  try {
    const parsed = JSON.parse(stdout) as {
      ok?: boolean;
      error?: string;
      configure?: boolean;
    };
    if (parsed.ok === true) return '';
    if (parsed.configure === true) return 'configure';
    if (parsed.error && HELPER_ERRORS.has(parsed.error)) return parsed.error;
    return 'RUNNER_APPLY_FAILED';
  } catch {
    return null;
  }
}

function helperMissing(stderr: string): boolean {
  return (
    stderr.includes(ubuntu.actionsRunner.helper) &&
    /not found|No such file/i.test(stderr)
  );
}

async function ensureOnWorker(
  policy: GithubRunners,
  assignment: Assignment,
  token: string | undefined,
  run: Runner
): Promise<string | null> {
  const result = await run(
    [
      ...sshArgs({
        id: assignment.worker.id,
        ssh: sshTarget(assignment.worker),
      }),
      'sudo',
      '-n',
      '/usr/bin/python3',
      ubuntu.actionsRunner.helper,
    ],
    {
      input: JSON.stringify({
        op: 'ensure',
        url: `https://github.com/${policy.organization}`,
        ...(token ? { token } : {}),
        labels: assignment.labels,
        group: policy.group,
        runners: assignment.names.map((name, index) => ({
          index: String(index + 1),
          name,
        })),
      }),
      timeoutMs: 180_000,
    }
  );
  const code = helperCode(result.stdout);
  if (code === '') return null;
  if (code) return code;
  if (!result.ok && helperMissing(result.stderr))
    return 'RUNNER_HELPER_MISSING';
  return 'RUNNER_APPLY_FAILED';
}

interface Applied {
  ensured: Assignment[];
  /** Workers that still need a registration. Empty when every one is up. */
  configure: Assignment[];
  /** Workers that failed. One offline worker never stops the rest. */
  failed: WorkerRunnerFailure[];
}

/** `token` is omitted until a worker says a runner is not registered. */
async function applyAll(
  policy: GithubRunners,
  planned: Assignment[],
  token: string | undefined,
  run: Runner
): Promise<Applied> {
  const ensured: Assignment[] = [];
  const configure: Assignment[] = [];
  const failed: WorkerRunnerFailure[] = [];
  for (const assignment of planned) {
    const code = await ensureOnWorker(policy, assignment, token, run);
    if (code === 'configure') configure.push(assignment);
    else if (code) failed.push({ worker: assignment.worker.id, code });
    else ensured.push(assignment);
  }
  return { ensured, configure, failed };
}

function finalizeReport(
  policy: GithubRunners,
  ensured: Assignment[],
  failed: WorkerRunnerFailure[]
): RunnerReport {
  const reported = reportOf(policy, ensured, false);
  if (failed.length === 0) return reported;
  return { ...reported, ok: false, code: failed[0]!.code, failed };
}

/** Mint one registration token on the manager and configure the workers that
 * reported missing runners.
 */
async function configureWorkers(
  policy: GithubRunners,
  probed: Applied,
  hooks: RunnerHooks,
  run: Runner
): Promise<RunnerReport> {
  const secret = hooks.secret ?? fleetSecret;
  const privateKey = await secret('github-runners-app-key');
  if (!privateKey) {
    const code = await unreadSecretCode(secret, 'GITHUB_RUNNERS_KEY_MISSING');
    return finalizeReport(policy, probed.ensured, [
      ...probed.failed,
      ...probed.configure.map((item) => ({ worker: item.worker.id, code })),
    ]);
  }
  const minted = await (hooks.mint ?? registrationTokens)(policy, privateKey);
  if (!minted) {
    return finalizeReport(policy, probed.ensured, [
      ...probed.failed,
      ...probed.configure.map((item) => ({
        worker: item.worker.id,
        code: 'RUNNER_TOKEN',
      })),
    ]);
  }
  const applied = await applyAll(policy, probed.configure, minted.token, run);
  const failed: WorkerRunnerFailure[] = [
    ...probed.failed,
    ...applied.failed,
    ...applied.configure.map((item) => ({
      worker: item.worker.id,
      code: 'RUNNER_APPLY_FAILED',
    })),
  ];
  return finalizeReport(
    policy,
    [...probed.ensured, ...applied.ensured],
    failed
  );
}

/** Reconcile the runner group and register any missing runners. The App key
 * stays on the manager. The token goes to the helper on stdin and is not reported.
 */
export async function ensureRunners(
  hooks: RunnerHooks = {}
): Promise<RunnerReport> {
  const definition = hooks.definition ?? fleet;
  const policy = githubPolicy(definition).runners;
  if (!policy) return { ok: true, declared: false };
  const planned = assignments(policy, definition, hooks.only);
  if ('code' in planned) return { ok: false, code: planned.code };
  if (!planned.length) return reportOf(policy, planned, false);
  const run = hooks.run ?? runCommand;
  const secret = hooks.secret ?? fleetSecret;
  const privateKey = await secret('github-runners-app-key');
  if (privateKey) {
    const grouped = await ensureRunnerGroup(
      policy,
      privateKey,
      hooks.fetch ?? fetch
    );
    if (!grouped) return { ok: false, code: 'RUNNERS_GROUP_ACCESS' };
  }
  const probed = await applyAll(policy, planned, undefined, run);
  if (probed.configure.length === 0)
    return finalizeReport(policy, probed.ensured, probed.failed);
  return configureWorkers(policy, probed, hooks, run);
}

function runnerUnitState(stdout: string): string | null {
  const missing = [
    !/^ActiveState=active$/m.test(stdout) ? 'inactive' : '',
    !/^UnitFileState=enabled$/m.test(stdout) ? 'not-enabled' : '',
    !/^Restart=always$/m.test(stdout) ? 'no-restart' : '',
    !/^Slice=homelabci\.slice$/m.test(stdout) ? 'outside-ci-slice' : '',
  ].filter(Boolean);
  return missing.length > 0 ? missing.join(',') : null;
}

async function runnerUnitProblem(
  run: Runner,
  unit: string
): Promise<string | null> {
  const shown = await run([
    'systemctl',
    'show',
    unit,
    '--property=UnitFileState,ActiveState,Restart,Slice',
  ]);
  if (!shown.ok) return `${unit} (unreachable)`;
  const state = runnerUnitState(shown.stdout);
  return state ? `${unit} (${state})` : null;
}

/** Read-only worker check: every declared runner service must be active,
 * enabled for boot, configured with Restart=always and in the shared CI slice.
 */
export async function checkWorkerRunners(
  run: Runner,
  policy: GithubRunners | undefined
): Promise<Check | null> {
  if (!policy) return null;
  const problems: string[] = [];
  for (let nth = 1; nth <= policy.count; nth += 1) {
    const unit = ubuntu.actionsRunner.unit.replace(
      '@.service',
      `@${nth}.service`
    );
    const problem = await runnerUnitProblem(run, unit);
    if (problem) problems.push(problem);
  }
  if (problems.length > 0) {
    return {
      id: 'github:runners',
      status: 'fail',
      summary: `RUNNER_UNIT_UNHEALTHY ${problems.join(', ')}`,
      remedy: {
        action:
          'Run homelab converge on the manager to register, enable and start the declared static runners.',
      },
    };
  }
  return {
    id: 'github:runners',
    status: 'pass',
    summary: `${policy.count} static runner service${policy.count === 1 ? '' : 's'} active, enabled for boot and restarting unconditionally.`,
  };
}

/** One worker, after its converge has installed the runner. Null when the
 * worker takes no runners. The check summary is a code, never a token.
 */
export async function ensureWorkerRunners(
  id: string,
  hooks: RunnerHooks = {}
): Promise<Check | null> {
  const definition = hooks.definition ?? fleet;
  if (!hasWorkerRunners(definition, id)) return null;
  const report = await ensureRunners({ ...hooks, only: id });
  if (report.declared === false) return null;
  if (!report.ok)
    return {
      id: 'github:runners',
      status: 'fail',
      summary: report.code ?? 'RUNNER_APPLY_FAILED',
      remedy: {
        action:
          'Run homelab converge on the manager. It registers the declared count on each CI worker. The App private key stays on the manager.',
      },
    };
  const names = report.runners?.flatMap((item) => item.names) ?? [];
  return {
    id: 'github:runners',
    status: 'pass',
    summary: `Static runners ${names.join(', ')}.`,
  };
}
