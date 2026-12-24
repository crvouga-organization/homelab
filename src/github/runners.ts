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
import { githubPolicy, type GithubRunners } from './policy';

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
    (worker) => only === undefined || worker.id === only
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

/** Register the declared runners. The App key stays on the manager and is
 * read only when a runner is missing. The registration token goes to the
 * helper on stdin and is not reported.
 */
export async function ensureRunners(
  hooks: RunnerHooks = {}
): Promise<RunnerReport> {
  const definition = hooks.definition ?? fleet;
  const policy = githubPolicy(definition).runners;
  if (!policy) return { ok: true, declared: false };
  const planned = assignments(policy, definition, hooks.only);
  if ('code' in planned) return { ok: false, code: planned.code };
  const run = hooks.run ?? runCommand;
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
    '--property=UnitFileState,ActiveState,Restart',
  ]);
  if (!shown.ok) return `${unit} (unreachable)`;
  const state = runnerUnitState(shown.stdout);
  return state ? `${unit} (${state})` : null;
}

/** Read-only worker check: every declared runner service must be active,
 * enabled for boot, and configured with Restart=always.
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
 * fleet declares none. The check summary is a code, never a token.
 */
export async function ensureWorkerRunners(
  id: string,
  hooks: RunnerHooks = {}
): Promise<Check | null> {
  const definition = hooks.definition ?? fleet;
  if (!githubPolicy(definition).runners) return null;
  const report = await ensureRunners({ ...hooks, only: id });
  if (report.declared === false) return null;
  if (!report.ok)
    return {
      id: 'github:runners',
      status: 'fail',
      summary: report.code ?? 'RUNNER_APPLY_FAILED',
      remedy: {
        action:
          'Run homelab converge on the manager. It registers the declared count on each worker. The App private key stays on the manager.',
      },
    };
  const names = report.runners?.flatMap((item) => item.names) ?? [];
  return {
    id: 'github:runners',
    status: 'pass',
    summary: `Static runners ${names.join(', ')}.`,
  };
}
