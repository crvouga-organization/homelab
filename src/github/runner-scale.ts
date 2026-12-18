import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import ubuntu from '../../ansible/ubuntu/policy.json';
import { workerPlacement } from '../cli/worker-placement';
import { readRoster } from '../cli/roster';
import { activeNodes } from '../cli/worker-usage-report';
import {
  sshTarget,
  type FleetDefinition,
  type MachineDefinition,
} from '../definition';
import { enrolledRoster } from '../enrolled-roster';
import { fleet, secret as fleetSecret } from '../fleet-config';
import { PACKAGE_ROOT } from '../package-info';
import { runCommand } from '../runner';
import type { SecretsProvider } from '../secrets';
import { unreadSecretCode } from '../secrets-blocked';
import { sshArgs } from '../ssh';
import { STATE_ROSTER } from '../state/roster';
import { stateRoot } from '../state/paths';
import type { Runner } from '../types';
import { githubPolicy, type GithubRunners } from './policy';

/** `hl.<worker id>.<n>`. The worker id keeps its hyphens. */
const RUNNER_NAME = /^hl\.[a-z][a-z0-9-]{0,56}\.[0-9]{1,4}$/;

const HELPER_ERRORS = new Set([
  'RUNNER_INSTALL_MISSING',
  'RUNNER_PRIVILEGE',
  'RUNNER_START_FAILED',
  'RUNNER_REQUEST',
]);

/** What `homelab runners` reports. A jit config never appears here. */
export interface RunnerReport {
  ok: boolean;
  dryRun?: boolean;
  /** Set only when the fleet does not declare runners. */
  declared?: false;
  code?: string;
  worker?: string;
  capacity?: number;
  name?: string;
  running?: number;
  started?: string[];
  stopped?: string[];
  scaleSet?: string;
  organization?: string;
}

/** One worker the existing placement chose, and how many spare slots it saw. */
export interface PlacementView {
  node: string | null;
  candidates: { slots: number }[];
}

interface RunnerRecord {
  name: string;
  worker: string;
}

interface Records {
  version: 1;
  runners: RunnerRecord[];
}

/** What the listener asks a worker to start or stop. The jit config arrives
 * on stdin and leaves in the instance directory. */
export interface ApplyRequest {
  worker?: string;
  name?: string;
  jitconfig?: string;
  stop?: string;
}

export interface ScaleHooks {
  definition?: FleetDefinition;
  run?: Runner;
  secret?: SecretsProvider;
  placement?: () => Promise<PlacementView>;
  statePath?: string;
  /** Replaces the Go listener. A dry run never calls it. */
  spawn?: (config: ListenerConfig) => Promise<number>;
}

/** The listener's configuration. The private key is stdin, never argv. */
export interface ListenerConfig {
  organization: string;
  name: string;
  group: string;
  labels: string[];
  min: number;
  clientId: string;
  installationId: number;
  privateKey: string;
  callback: string[];
}

const EMPTY: Records = { version: 1, runners: [] };

function recordsPath(path?: string): string {
  return path ?? join(stateRoot(), 'actions-runners.json');
}

async function readRecords(path?: string): Promise<Records> {
  try {
    const parsed = JSON.parse(
      await readFile(recordsPath(path), 'utf8')
    ) as Records;
    if (parsed.version !== 1 || !Array.isArray(parsed.runners)) return EMPTY;
    return parsed;
  } catch {
    return EMPTY;
  }
}

async function writeRecords(records: Records, path?: string): Promise<boolean> {
  const file = recordsPath(path);
  try {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify(records)}\n`);
    return true;
  } catch {
    return false;
  }
}

/** The next free instance name for a worker, or empty when none fits. */
export function nextName(worker: string, taken: readonly string[]): string {
  if (!/^[a-z][a-z0-9-]{0,56}$/.test(worker)) return '';
  const used = new Set(taken);
  for (let index = 1; index <= 9999; index += 1) {
    const name = `hl.${worker}.${index}`;
    if (RUNNER_NAME.test(name) && !used.has(name)) return name;
  }
  return '';
}

function capacityOf(view: PlacementView): number {
  return view.candidates.reduce((sum, item) => sum + item.slots, 0);
}

async function placed(
  definition: FleetDefinition,
  run: Runner
): Promise<PlacementView> {
  const roster = await readRoster(STATE_ROSTER);
  if (!roster) return { node: null, candidates: [] };
  const nodes = activeNodes(enrolledRoster(definition, roster).nodes);
  const result = await workerPlacement(
    nodes,
    run,
    definition.manager.placement
  );
  return { node: result.node, candidates: result.candidates };
}

/** The worker and spare-slot capacity `workerPlacement` already computes. */
export async function hostRunner(
  hooks: ScaleHooks = {}
): Promise<RunnerReport> {
  const definition = hooks.definition ?? fleet;
  const policy = githubPolicy(definition).runners;
  if (!policy) return { ok: true, declared: false };
  const records = await readRecords(hooks.statePath);
  const place =
    hooks.placement ?? (() => placed(definition, hooks.run ?? runCommand));
  const view = await place();
  const worker = view.node ?? '';
  const name = worker
    ? nextName(
        worker,
        records.runners.map((item) => item.name)
      )
    : '';
  return {
    ok: !worker || Boolean(name),
    ...(worker && !name ? { code: 'RUNNER_NAME' } : {}),
    worker,
    capacity: capacityOf(view),
    name,
    running: records.runners.length,
    scaleSet: policy.name,
    organization: policy.organization,
  };
}

function helperMissing(stderr: string): boolean {
  return (
    stderr.includes(ubuntu.actionsRunner.helper) &&
    /not found|No such file/i.test(stderr)
  );
}

function helperCode(stdout: string): string | null {
  try {
    const parsed = JSON.parse(stdout) as { ok?: boolean; error?: string };
    if (parsed.ok === true) return '';
    if (parsed.error && HELPER_ERRORS.has(parsed.error)) return parsed.error;
    return 'RUNNER_APPLY_FAILED';
  } catch {
    return null;
  }
}

type HelperResult =
  | { ok: true; started: string[]; stopped: string[] }
  | { ok: false; code: string };

async function sshHelper(
  worker: MachineDefinition,
  body: { start: { name: string; jitconfig: string }[]; stop: string[] },
  run: Runner
): Promise<HelperResult> {
  const result = await run(
    [
      ...sshArgs({ id: worker.id, ssh: sshTarget(worker) }),
      'sudo',
      '-n',
      '/usr/bin/python3',
      ubuntu.actionsRunner.helper,
    ],
    {
      input: JSON.stringify({ op: 'apply', ...body }),
      timeoutMs: 180_000,
    }
  );
  const code = helperCode(result.stdout);
  if (code === '') {
    const parsed = JSON.parse(result.stdout) as {
      started?: string[];
      stopped?: string[];
    };
    return {
      ok: true,
      started: parsed.started ?? [],
      stopped: parsed.stopped ?? [],
    };
  }
  if (code) return { ok: false, code };
  if (!result.ok && helperMissing(result.stderr))
    return { ok: false, code: 'RUNNER_HELPER_MISSING' };
  return { ok: false, code: 'RUNNER_APPLY_FAILED' };
}

function workerById(
  definition: FleetDefinition,
  id: string
): MachineDefinition | undefined {
  return definition.workers.find((item) => item.id === id);
}

async function stopRunner(
  request: ApplyRequest,
  hooks: ScaleHooks,
  definition: FleetDefinition
): Promise<RunnerReport> {
  const name = request.stop ?? '';
  if (!RUNNER_NAME.test(name)) return { ok: false, code: 'RUNNER_REQUEST' };
  const records = await readRecords(hooks.statePath);
  const record = records.runners.find((item) => item.name === name);
  if (!record) return { ok: true, stopped: [], name };
  const worker = workerById(definition, record.worker);
  if (!worker) return { ok: false, code: 'RUNNER_REQUEST' };
  const applied = await sshHelper(
    worker,
    { start: [], stop: [name] },
    hooks.run ?? runCommand
  );
  if (!applied.ok) return { ok: false, code: applied.code, name };
  const kept = records.runners.filter((item) => item.name !== name);
  if (!(await writeRecords({ version: 1, runners: kept }, hooks.statePath)))
    return { ok: false, code: 'RUNNERS_STATE', name };
  return { ok: true, stopped: applied.stopped, name, worker: worker.id };
}

async function startRunner(
  request: ApplyRequest,
  hooks: ScaleHooks,
  definition: FleetDefinition
): Promise<RunnerReport> {
  const { worker: id = '', name = '', jitconfig = '' } = request;
  if (!RUNNER_NAME.test(name) || !jitconfig)
    return { ok: false, code: 'RUNNER_REQUEST' };
  const worker = workerById(definition, id);
  if (!worker || !name.startsWith(`hl.${worker.id}.`))
    return { ok: false, code: 'RUNNER_REQUEST' };
  const applied = await sshHelper(
    worker,
    { start: [{ name, jitconfig }], stop: [] },
    hooks.run ?? runCommand
  );
  if (!applied.ok) return { ok: false, code: applied.code, name, worker: id };
  const records = await readRecords(hooks.statePath);
  const runners = records.runners.filter((item) => item.name !== name);
  runners.push({ name, worker: id });
  if (!(await writeRecords({ version: 1, runners }, hooks.statePath)))
    return { ok: false, code: 'RUNNERS_STATE', name, worker: id };
  return { ok: true, started: applied.started, name, worker: id };
}

/** Start or stop one runner on a worker the caller already chose. */
export async function applyRunner(
  request: ApplyRequest,
  hooks: ScaleHooks = {}
): Promise<RunnerReport> {
  const definition = hooks.definition ?? fleet;
  if (!githubPolicy(definition).runners) return { ok: true, declared: false };
  if (request.stop) return stopRunner(request, hooks, definition);
  return startRunner(request, hooks, definition);
}

/** Argv of this process up through `runners`, without the listener's flags. */
export function runnerCallback(argv = process.argv): string[] {
  const index = argv.findIndex((arg) => arg === 'runners');
  const base = index === -1 ? argv.slice(0, 2) : argv.slice(0, index + 1);
  return base.filter(
    (arg) => !['--json', '--dry-run', '--host', '--apply'].includes(arg)
  );
}

async function listenerConfig(
  policy: GithubRunners,
  secret: SecretsProvider
): Promise<ListenerConfig | RunnerReport> {
  const privateKey = await secret('github-runners-app-key');
  if (!privateKey)
    return {
      ok: false,
      code: await unreadSecretCode(secret, 'GITHUB_RUNNERS_KEY_MISSING'),
    };
  return {
    organization: policy.organization,
    name: policy.name,
    group: policy.group,
    labels: policy.labels,
    min: policy.min,
    clientId: policy.app.clientId,
    installationId: policy.app.installationId,
    privateKey,
    callback: runnerCallback(),
  };
}

function defaultSpawn(config: ListenerConfig): Promise<number> {
  const child = spawn('go', ['run', './go/actions-runners'], {
    cwd: PACKAGE_ROOT,
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  child.stdin.end(JSON.stringify(config));
  return new Promise((resolve) => {
    child.on('error', () => resolve(1));
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

/** Run the scale-set listener, or only report what it would watch. */
export async function listenRunners(
  hooks: ScaleHooks & { dryRun?: boolean } = {}
): Promise<RunnerReport> {
  const definition = hooks.definition ?? fleet;
  const policy = githubPolicy(definition).runners;
  if (!policy)
    return { ok: true, declared: false, dryRun: hooks.dryRun === true };
  const host = await hostRunner(hooks);
  if (hooks.dryRun)
    return {
      ...host,
      ok: host.ok,
      dryRun: true,
    };
  const config = await listenerConfig(policy, hooks.secret ?? fleetSecret);
  if ('ok' in config) return config;
  const status = await (hooks.spawn ?? defaultSpawn)(config);
  return status === 0
    ? { ok: true, scaleSet: policy.name, organization: policy.organization }
    : { ok: false, code: 'RUNNERS_LISTENER_FAILED' };
}
