import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { FleetUsageError } from '../errors';
import { probeEngine, type EngineState } from '../workload/engine';
import {
  attemptTask,
  checkedEndpoint,
  checkTask,
  digestOf,
  draftTasks,
  evaluated,
  readTasks,
  writeTasks,
  type Attempt,
  type EvaluationServices,
  type TaskSet,
} from '../workload/evaluation';
import { lengthName } from '../workload/memory';
import { openScope } from '../workload/report';
import { writeFiles } from '../workload/output';
import { short } from '../workload/render';
import {
  importable,
  readBenchmark,
  runBenchmark,
  wordsPerToken,
  type About,
  type BenchmarkRun,
  type RunnerOptions,
  type RunnerServices,
} from '../workload/runner';
import {
  recordedLengths,
  sweep,
  sweepResults,
  type Cell,
} from '../workload/sweep';
import type { CommandOutcome } from './contracts';
import {
  directoryOf,
  outcome,
  whole,
  windowOption,
  withStore,
  type WorkloadOptions,
  type WorkloadServices,
} from './workload-shared';

/** The parts of `homelab workload` that ask a model something: load tests
 * and past engineering tasks. */
const seconds = (value: number | null | undefined): string =>
  value == null ? 'unknown' : `${short(value)} s`;

function runText(run: BenchmarkRun): string {
  const spread = (name: string, summary: BenchmarkRun['firstToken']) =>
    `${name}: median ${seconds(summary?.median)}, p95 ${seconds(summary?.p95)}`;
  const share = (value: number | null) =>
    value === null ? 'unknown' : `${short(value * 100)}%`;
  return [
    `${run.profile}: ${run.sent} sent, ${run.failed} failed, ${run.skipped} skipped, ${short(run.seconds)} s`,
    `Output ${short(run.outputTokensPerSecond)} tokens/s, uncached prompt ${run.promptTokensPerSecond === null ? 'unknown' : `${short(run.promptTokensPerSecond)} tokens/s`}`,
    spread('First token', run.firstToken),
    spread('Each further token', run.interToken),
    `Queue: ${seconds(run.held?.p95)} at p95 here, ${seconds(run.engineQueue)} on average in the engine`,
    `Prompt from the cache: ${share(run.engineReuse ?? run.prefixReuse)}. KV cache used at most: ${share(run.cacheUse)}. GPU memory at most: ${run.memoryGiB === null ? 'unknown' : `${short(run.memoryGiB)} GiB`}`,
  ].join('\n');
}

function cellText(cell: Cell): string {
  const name = `${lengthName(cell.context).padStart(4)} × ${String(cell.concurrency).padEnd(2)}`;
  if (cell.skipped) return `${name}  skipped: ${cell.skipped}`;
  const speed = (value: number | null) =>
    value === null ? 'unknown' : `${short(value)} tokens/s`;
  return `${name}  cold prompt ${speed(cell.coldTokensPerSecond)}, decode ${speed(cell.decodeTokensPerSecond)}, first token ${seconds(cell.cold?.firstToken?.median)} cold, ${seconds(cell.warm?.firstToken?.median)} cached`;
}

/** Looks at the engine first: a run that breaks the rules is not begun. */
async function lookedAt(
  options: WorkloadOptions,
  services: WorkloadServices
): Promise<{ state: EngineState | null; benchmark: RunnerServices }> {
  const { engine } = options;
  if (engine === undefined)
    return { state: null, benchmark: services.benchmark };
  const state = await probeEngine(engine, services.run);
  if (state.rules === 'violated')
    throw new Error('WORKLOAD_ENGINE_BREAKS_RULES', { cause: state.reasons });
  return {
    state,
    benchmark: {
      ...services.benchmark,
      memory: async () => (await probeEngine(engine, services.run)).used,
    },
  };
}

function runnerOptions(
  options: WorkloadOptions,
  services: WorkloadServices
): RunnerOptions {
  if (!options.model)
    throw new FleetUsageError(
      '--benchmark needs --model, the name the endpoint serves it by.'
    );
  return {
    endpoint: String(options.benchmark),
    model: options.model,
    // Both limits are stated: no load is sent whose size nobody chose.
    concurrency: whole(options.concurrency, 'concurrency'),
    rate: options.sweep ? Infinity : whole(options.rate, 'rate'),
    most: whole(options.requests, 'requests', 100_000_000),
    context: whole(
      options.context,
      'context',
      options.sweep ? undefined : 10_000_000
    ),
    replicas: whole(options.replicas, 'replicas', 1),
    ...(options.minutes === undefined
      ? {}
      : { minutes: whole(options.minutes, 'minutes') }),
    allowExternal: options.allowExternal === true,
    ...(services.key ? { key: services.key } : {}),
  };
}

/** Keeps a result where `--assumptions` can take it from. */
function kept(
  services: WorkloadServices,
  name: string,
  content: Record<string, unknown>
): string {
  const stamp = services
    .now()
    .toISOString()
    .replace(/\.\d+/, '')
    .replaceAll(':', '');
  const [file] = writeFiles(join(services.root, 'runs'), {
    [`${stamp}-${name}.json`]: `${JSON.stringify(content, null, 2)}\n`,
  });
  return file!;
}

type Known = Pick<EngineState, 'rules' | 'reasons'> | null;

const rulesText = (state: Known): string =>
  state
    ? `Rules ${state.rules}${state.reasons.length ? `: ${state.reasons.join('; ')}` : ''}.`
    : 'Rules unverified: --engine says where to look.';

const aboutOf = (
  options: WorkloadOptions,
  state: Known
): Omit<About, 'concurrency'> => ({
  hardware: options.hardware ?? 'unnamed',
  model: String(options.model),
  precision: options.precision ?? 'unnamed',
  ...(options.kv ? { cache: options.kv } : {}),
  rules: state?.rules === 'verified' ? 'verified' : 'unverified',
});

/** The context lengths of the recorded requests of the window. */
function recorded(
  options: WorkloadOptions,
  services: WorkloadServices
): Promise<number[]> {
  return withStore(services, (store) => {
    const { scope } = openScope(store, { window: windowOption(options) });
    const lengths = recordedLengths(
      scope.requests.flatMap(({ context, turnTotal }) =>
        turnTotal || context === null ? [] : [context]
      )
    );
    if (!lengths.length) throw new Error('WORKLOAD_EMPTY');
    return lengths;
  });
}

async function swept(
  options: WorkloadOptions,
  services: WorkloadServices
): Promise<CommandOutcome> {
  const sending = runnerOptions(options, services);
  const { state, benchmark } = await lookedAt(options, services);
  const words = await wordsPerToken(sending, benchmark);
  const lengths = options.recorded
    ? await recorded(options, services)
    : undefined;
  const cells = await sweep(sending, benchmark, words, lengths);
  const benchmarks = sweepResults(cells, aboutOf(options, state));
  const file = kept(services, 'sweep', { benchmarks });
  return outcome(
    benchmarks.length > 0,
    {
      rules: state?.reasons ?? null,
      wordsPerToken: words,
      cells,
      benchmarks,
      file,
    },
    [...cells.map(cellText), rulesText(state), file].join('\n')
  );
}

function loadOf(options: WorkloadOptions, services: WorkloadServices) {
  const file = resolve(
    options.profile ??
      join(
        directoryOf(options, services, windowOption(options)),
        'benchmark/normal.json'
      )
  );
  if (!existsSync(file)) throw new Error('WORKLOAD_BENCHMARK_INVALID');
  return readBenchmark(readFileSync(file, 'utf8'));
}

export async function benchmarked(
  options: WorkloadOptions,
  services: WorkloadServices
): Promise<CommandOutcome> {
  if (options.sweep) return swept(options, services);
  const sending = runnerOptions(options, services);
  const load = loadOf(options, services);
  const { state, benchmark } = await lookedAt(options, services);
  const words = await wordsPerToken(sending, benchmark);
  const run = await runBenchmark(load, sending, benchmark, words);
  const { concurrency } = sending;
  const result = importable(run, { ...aboutOf(options, state), concurrency });
  const benchmarks = result ? [result] : [];
  const file = result ? kept(services, run.profile, { benchmarks }) : null;
  return outcome(
    run.sent > run.failed,
    {
      rules: state?.reasons ?? null,
      wordsPerToken: words,
      run,
      benchmarks,
      file,
    },
    [runText(run), rulesText(state), ...(file ? [file] : [])].join('\n')
  );
}

const tasksFile = (options: WorkloadOptions, { root }: WorkloadServices) =>
  resolve(options.tasks ?? join(root, 'evaluation/tasks.json'));

const TASKS = 30;

export function drafted(
  options: WorkloadOptions,
  services: WorkloadServices
): Promise<CommandOutcome> {
  const count = whole(options.requests, 'requests', TASKS);
  return withStore(services, async (store) => {
    const set = await draftTasks(store, services.run, count, options.source);
    if (!set) throw new Error('WORKLOAD_TASKS_NONE');
    const file = tasksFile(options, services);
    writeTasks(file, set);
    return outcome(
      true,
      { file, tasks: set.tasks.length },
      `${set.tasks.length} tasks. Look through their setup and test commands, then run homelab workload --evaluate gold.\n${file}`
    );
  });
}

async function sandbox(
  services: WorkloadServices
): Promise<EvaluationServices> {
  if (!(await services.run(['bwrap', '--version'])).ok)
    throw new Error('WORKLOAD_SANDBOX_MISSING');
  return {
    root: join(services.root, 'evaluation'),
    run: services.run,
    tools: await services.tools(),
    benchmark: services.benchmark,
  };
}

/** Runs so many tasks at once, in their order. */
async function each<T, R>(
  items: T[],
  atOnce: number,
  use: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(atOnce, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await use(items[index]!);
      }
    })
  );
  return results;
}

async function checkedTasks(
  file: string,
  atOnce: number,
  services: WorkloadServices
): Promise<CommandOutcome> {
  const { tasks } = readTasks(file);
  const inside = await sandbox(services);
  const checks = await each(tasks, atOnce, (task) => checkTask(task, inside));
  const set: TaskSet = {
    version: 1,
    tasks: tasks.map((task, index) => ({ ...task, checked: checks[index]! })),
  };
  writeTasks(file, set);
  const valid = checks.filter((check) => check === 'valid').length;
  return outcome(
    valid > 0,
    { file, valid, checks: tasks.map(({ id }, at) => [id, checks[at]]) },
    [
      ...tasks.map(({ id }, index) => `${id}: ${checks[index]}`),
      `${valid} of ${tasks.length} tasks are valid.`,
    ].join('\n')
  );
}

function attemptText({
  id,
  invalid,
  resolved,
  seconds,
  requests,
}: Attempt): string {
  const what = invalid
    ? 'invalid, the endpoint or the setup failed'
    : resolved
      ? 'resolved'
      : 'not resolved';
  return `${id}: ${what}, ${short(seconds)} s, ${requests} requests`;
}

export async function evaluate(
  options: WorkloadOptions,
  services: WorkloadServices
): Promise<CommandOutcome> {
  if (options.evaluate === true)
    throw new FleetUsageError(
      '--evaluate takes gold, or the base URL of an OpenAI-compatible API.'
    );
  const endpoint = String(options.evaluate);
  const file = tasksFile(options, services);
  const atOnce = whole(options.concurrency, 'concurrency', 1);
  if (endpoint === 'gold') return checkedTasks(file, atOnce, services);
  checkedEndpoint(endpoint);
  const { model } = options;
  if (!model)
    throw new FleetUsageError(
      '--evaluate needs --model, the name the endpoint serves it by.'
    );
  const tasks = readTasks(file).tasks.filter(
    ({ checked }) => checked === 'valid'
  );
  if (!tasks.length) throw new Error('WORKLOAD_TASKS_UNCHECKED');
  const inside = await sandbox(services);
  const limits = {
    endpoint,
    model,
    turns: whole(options.requests, 'requests', 100),
    minutes: whole(options.minutes, 'minutes', 30),
    ...(services.key ? { key: services.key } : {}),
  };
  const attempts = await each(tasks, atOnce, (task) =>
    attemptTask(task, limits, inside)
  );
  const result = evaluated(attempts, tasks, {
    model,
    precision: options.precision ?? 'unnamed',
    ...(options.kv ? { cache: options.kv } : {}),
  });
  const saved = result
    ? kept(services, 'evaluation', { evaluations: [result] })
    : null;
  return outcome(
    result !== null,
    { set: digestOf(tasks), attempts, result, file: saved },
    [
      ...attempts.map(attemptText),
      result
        ? `${result.resolved} of ${result.tasks} resolved.\n${saved}`
        : 'No task was completed.',
    ].join('\n')
  );
}
