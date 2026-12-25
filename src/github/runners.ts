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
import {
  groupFailure,
  runnerGroupAccess,
  type GroupRequest,
} from './runner-group';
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
  fetchImpl: typeof fetch,
  permission?: 'read' | 'write'
): Promise<string | null> {
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      ...(permission
        ? {
            body: JSON.stringify({
              permissions: { organization_self_hosted_runners: permission },
            }),
          }
        : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
      headers: {
        Authorization: authorization,
        ...(permission ? { 'Content-Type': 'application/json' } : {}),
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

async function installationAccess(
  policy: GithubRunners,
  privateKey: string,
  fetchImpl: typeof fetch,
  apply: boolean
): Promise<string | null> {
  const jwt = appJwt(policy.app.clientId, privateKey);
  if (!jwt) return null;
  return postToken(
    `${API}/app/installations/${policy.app.installationId}/access_tokens`,
    `Bearer ${jwt}`,
    fetchImpl,
    apply ? 'write' : 'read'
  );
}

function groupRequest(access: string, fetchImpl: typeof fetch): GroupRequest {
  return async (path, method, body) => {
    const response = await fetchImpl(API + path, {
      method: method ?? 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
      headers: {
        Authorization: `Bearer ${access}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'homelab',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) return null;
    return response.status === 204 ? true : response.json();
  };
}

/** Verify the group before any helper can start or register a runner. */
async function runnerSession(
  policy: GithubRunners,
  hooks: RunnerHooks,
  apply: boolean,
  planned: Assignment[]
): Promise<{ check: Check; access?: string }> {
  const secret = hooks.secret ?? fleetSecret;
  const privateKey = await secret('github-runners-app-key');
  if (!privateKey) {
    const code = await unreadSecretCode(secret, 'GITHUB_RUNNERS_KEY_MISSING');
    return {
      check: {
        id: 'runners:group-access',
        status: 'fail',
        summary: code,
        remedy: {
          action:
            'Put the GitHub App private key in the secrets provider under github-runners-app-key, then run converge.',
        },
      },
    };
  }
  const fetchImpl = hooks.fetch ?? fetch;
  const access = await installationAccess(policy, privateKey, fetchImpl, apply);
  if (!access) return { check: groupFailure('RUNNERS_GROUP_UNREADABLE') };
  const check = await runnerGroupAccess(
    policy,
    groupRequest(access, fetchImpl),
    apply,
    planned.flatMap((item) => item.names)
  );
  return check.status === 'pass' ? { check, access } : { check };
}

export async function managerRunnerGroupCheck(
  definition: FleetDefinition,
  apply: boolean,
  hooks: RunnerHooks = {}
): Promise<Check[]> {
  const policy = githubPolicy(definition).runners;
  if (!policy) return [];
  const planned = assignments(policy, definition);
  if ('code' in planned)
    return [
      {
        id: 'runners:group-access',
        status: 'fail',
        summary: planned.code,
        remedy: { action: 'Shorten the runner name parts.' },
      },
    ];
  if (!planned.length) return [];
  return [(await runnerSession(policy, hooks, apply, planned)).check];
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

/** Configure just the workers that reported missing runners. */
async function configureWorkers(
  policy: GithubRunners,
  probed: Applied,
  token: string | null,
  run: Runner
): Promise<RunnerReport> {
  if (!token) {
    return finalizeReport(policy, probed.ensured, [
      ...probed.failed,
      ...probed.configure.map((item) => ({
        worker: item.worker.id,
        code: 'RUNNER_TOKEN',
      })),
    ]);
  }
  const applied = await applyAll(policy, probed.configure, token, run);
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
  const { check, access } = await runnerSession(policy, hooks, true, planned);
  if (!access) return { ok: false, code: check.summary };
  const probed = await applyAll(policy, planned, undefined, run);
  if (probed.configure.length === 0)
    return finalizeReport(policy, probed.ensured, probed.failed);
  const token = await postToken(
    `${API}/orgs/${policy.organization}/actions/runners/registration-token`,
    `Bearer ${access}`,
    hooks.fetch ?? fetch
  );
  return configureWorkers(policy, probed, token, run);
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
