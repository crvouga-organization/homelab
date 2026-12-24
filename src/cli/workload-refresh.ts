import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { loadAssumptions, type Assumptions } from '../workload/assumptions';
import { digestOf, readTasks, writeTasks } from '../workload/evaluation';
import type { CommandOutcome } from './contracts';
import { benchmarked, drafted, evaluate } from './workload-measure';
import {
  outcome,
  type WorkloadOptions,
  type WorkloadServices,
} from './workload-shared';

/** `homelab workload --refresh`: everything that keeps the published report
 * current, from one settings file. A step that was done is not done again, so
 * it can run as often as wished. */

const name = z.string().min(1).max(200);
const above = z.number().int().positive();

const settings = z.strictObject({
  window: name.optional(),
  /** Relative to the settings file. */
  assumptions: z.array(name).default([]),
  publish: name.optional(),
  /** The engine on the GPU to measure and to evaluate, when it runs. */
  gpu: z
    .strictObject({
      endpoint: name,
      engine: name.optional(),
      hardware: name,
      model: name,
      precision: name,
      kv: name.optional(),
      concurrency: above,
      context: above,
      minutes: above.optional(),
    })
    .optional(),
  /** Past Codex tasks to draw and keep. */
  evaluation: z
    .strictObject({ tasks: above.default(30), atOnce: above.default(2) })
    .optional(),
});
type Settings = z.infer<typeof settings>;
type Gpu = NonNullable<Settings['gpu']>;

/** What was measured and evaluated here, which every report takes in. */
export function runFiles(root: string): string[] {
  const runs = join(root, 'runs');
  return existsSync(runs)
    ? readdirSync(runs)
        .filter((file) => /-(sweep|evaluation)\.json$/.test(file))
        .sort()
        .map((file) => join(runs, file))
    : [];
}

export const settingsFile = (
  options: WorkloadOptions,
  { root }: WorkloadServices
): string =>
  resolve(
    typeof options.refresh === 'string'
      ? options.refresh
      : join(root, 'refresh.json')
  );

function readSettings(file: string): Settings {
  try {
    return settings.parse(
      existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
    );
  } catch {
    throw new Error('WORKLOAD_REFRESH_INVALID');
  }
}

interface Step {
  step: string;
  state: 'done' | 'kept' | 'skipped' | 'failed';
  detail: string;
}

/** What the parts of the command that live elsewhere do. */
export interface Parts {
  ingest: (options: WorkloadOptions) => Promise<CommandOutcome>;
  publish: (
    options: WorkloadOptions,
    assumptions: Assumptions
  ) => Promise<CommandOutcome>;
}

interface Run {
  options: WorkloadOptions;
  services: WorkloadServices;
  settings: Settings;
  assumptions: () => Assumptions;
}

const codeOf = (error: unknown): string =>
  error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message)
    ? error.message
    : 'it could not be done';

/** One step's failure leaves the others to be tried: the report still says
 * what is known. */
async function step(
  title: string,
  work: () => Promise<Omit<Step, 'step'>>
): Promise<Step> {
  try {
    return { step: title, ...(await work()) };
  } catch (error) {
    return { step: title, state: 'failed', detail: codeOf(error) };
  }
}

const from = (result: CommandOutcome, detail: string): Omit<Step, 'step'> => ({
  state: result.exitCode === 0 ? 'done' : 'failed',
  detail,
});

async function answers(
  { endpoint }: Gpu,
  { benchmark, key }: WorkloadServices
): Promise<boolean> {
  try {
    const response = await benchmark.fetch(`${endpoint}/models`, {
      ...(key ? { headers: { authorization: `Bearer ${key}` } } : {}),
    });
    return response.ok;
  } catch {
    return false;
  }
}

const skipped = (detail: string): Omit<Step, 'step'> => ({
  state: 'skipped',
  detail,
});

async function measured(run: Run): Promise<Omit<Step, 'step'>> {
  const { gpu } = run.settings;
  if (!gpu) return skipped('no gpu in the settings');
  const before = run
    .assumptions()
    .benchmarks.some(
      ({ hardware, model, precision }) =>
        hardware === gpu.hardware &&
        model === gpu.model &&
        precision === gpu.precision
    );
  if (before) return { state: 'kept', detail: 'measured before' };
  if (!(await answers(gpu, run.services)))
    return skipped('the endpoint does not answer');
  const result = await benchmarked(
    {
      ...run.options,
      benchmark: gpu.endpoint,
      sweep: true,
      recorded: true,
      model: gpu.model,
      hardware: gpu.hardware,
      precision: gpu.precision,
      concurrency: String(gpu.concurrency),
      context: String(gpu.context),
      ...(gpu.kv ? { kv: gpu.kv } : {}),
      ...(gpu.engine ? { engine: gpu.engine } : {}),
      ...(gpu.minutes ? { minutes: String(gpu.minutes) } : {}),
    },
    run.services
  );
  return from(result, 'at the recorded context lengths');
}

const tasksOf = ({ root }: WorkloadServices): string =>
  join(root, 'evaluation/codex-tasks.json');

const checked = (file: string) =>
  existsSync(file)
    ? readTasks(file).tasks.filter(({ checked }) => checked === 'valid')
    : [];

/** The set is drawn once and then kept, so that results compare. */
async function frozen(run: Run): Promise<Omit<Step, 'step'>> {
  const { evaluation } = run.settings;
  if (!evaluation) return skipped('no evaluation in the settings');
  const file = tasksOf(run.services);
  const held = checked(file).length;
  if (held) return { state: 'kept', detail: `${held} tasks` };
  const options = { ...run.options, tasks: file };
  // Some fail to build or have tests that pass without the change.
  await drafted(
    {
      ...options,
      source: 'codex',
      requests: String(evaluation.tasks * 3),
    },
    run.services
  );
  await evaluate(
    {
      ...options,
      evaluate: 'gold',
      concurrency: String(evaluation.atOnce),
    },
    run.services
  );
  const kept = checked(file).slice(0, evaluation.tasks);
  if (!kept.length) throw new Error('WORKLOAD_TASKS_NONE');
  writeTasks(file, { version: 1, tasks: kept });
  return { state: 'done', detail: `${kept.length} tasks` };
}

async function evaluated(run: Run): Promise<Omit<Step, 'step'>> {
  const { gpu, evaluation } = run.settings;
  if (!gpu || !evaluation)
    return skipped('needs gpu and evaluation in the settings');
  const file = tasksOf(run.services);
  const tasks = checked(file);
  if (!tasks.length) return skipped('there is no checked task');
  const before = run
    .assumptions()
    .evaluations.some(
      ({ model, precision, set }) =>
        model === gpu.model &&
        precision === gpu.precision &&
        set === digestOf(tasks)
    );
  if (before) return { state: 'kept', detail: 'evaluated before' };
  if (!(await answers(gpu, run.services)))
    return skipped('the endpoint does not answer');
  const result = await evaluate(
    {
      ...run.options,
      tasks: file,
      evaluate: gpu.endpoint,
      model: gpu.model,
      precision: gpu.precision,
      concurrency: '1',
      ...(gpu.kv ? { kv: gpu.kv } : {}),
    },
    run.services
  );
  return from(result, `${tasks.length} tasks`);
}

export async function refresh(
  options: WorkloadOptions,
  services: WorkloadServices,
  parts: Parts
): Promise<CommandOutcome> {
  const file = settingsFile(options, services);
  const read = readSettings(file);
  const given = [
    ...read.assumptions.map((path) => resolve(dirname(file), path)),
    ...(options.assumptions ?? []),
  ];
  const run: Run = {
    options: {
      ...(read.window ? { window: read.window } : {}),
      ...options,
      assumptions: given,
    },
    services,
    settings: read,
    assumptions: () => loadAssumptions([...runFiles(services.root), ...given]),
  };
  // A file that cannot be read stops the run before anything is done.
  run.assumptions();
  const target =
    options.publish ??
    (read.publish
      ? resolve(dirname(file), read.publish)
      : join(services.root, 'published/report.md'));
  const steps = [
    await step('ingest', async () =>
      from(await parts.ingest(run.options), 'every machine')
    ),
    await step('measure', () => measured(run)),
    await step('tasks', () => frozen(run)),
    await step('evaluate', () => evaluated(run)),
    await step('publish', async () =>
      from(
        await parts.publish(
          { ...run.options, publish: target },
          run.assumptions()
        ),
        target
      )
    ),
  ];
  return outcome(
    steps.every(({ state }) => state !== 'failed'),
    { steps },
    steps
      .map((made) => `${made.step.padEnd(9)} ${made.state}: ${made.detail}`)
      .join('\n')
  );
}
