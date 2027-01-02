import type { Command } from 'commander';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { FleetUsageError } from '../errors';
import { runCommand } from '../runner';
import type { Runner } from '../types';
import type {
  BenchmarkResult,
  EvaluationResult,
} from '../workload/assumptions';
import { list, row, text } from '../workload/collect/names';
import {
  attemptTask,
  checkedEndpoint,
  evaluated,
  readTasks,
  type EvaluationServices,
} from '../workload/evaluation';
import {
  importable,
  readBenchmark,
  runBenchmark,
  wordsPerToken,
  type RunnerOptions,
  type RunnerServices,
} from '../workload/runner';
import { sweep, sweepResults } from '../workload/sweep';
import {
  buildRunSummary,
  evalRoot,
  listBundles,
  readApiKey,
  readBundle,
  renderBundleMarkdown,
  writeBundle,
} from '../eval/bundle';
import { compareBundles, renderComparisonMarkdown } from '../eval/compare';
import { runPerfStage, runSoakStage } from '../eval/perf';
import { loadQualityCases, runQualityStage } from '../eval/quality';
import {
  findIdentityLeaks,
  sanitizeBundle,
  sanitizeEndpoint,
  sanitizeLaunchFlags,
  sanitizeText,
} from '../eval/sanitize';
import {
  analyzeThermal,
  probeProvenance,
  TelemetrySampler,
  type ProbedProvenance,
} from '../eval/telemetry';
import {
  ENGINE_KINDS,
  EVAL_BUNDLE_SCHEMA_VERSION,
  QUALITY_CATEGORIES,
  SUITE_MODES,
  type EngineKind,
  type ModelArtifact,
  type PerfResult,
  type QualityCategory,
  type QualityResult,
  type ReplayResult,
  type RequestRecord,
  type SoakResult,
  type SuiteMode,
  type SweepResult,
  type TelemetrySample,
} from '../eval/types';
import type { CommandOutcome } from './contracts';

export interface EvalOptions {
  endpoint?: string;
  model?: string;
  suite?: string;
  compare?: string[] | true;
  baseline?: string;
  list?: boolean;
  show?: string | true;
  schema?: boolean;
  out?: string;
  saveData?: string | true;
  dataDir?: string;
  name?: string;
  label?: string[];
  notes?: string;
  keyFile?: string;
  allowExternal?: boolean;
  host?: string;
  strictResidency?: boolean;
  engine?: string;
  engineVersion?: string;
  engineBuild?: string;
  launchFlags?: string;
  hardware?: string;
  cooling?: string;
  quantization?: string;
  kv?: string;
  draftModel?: string;
  visionAdapter?: string;
  speculative?: string;
  artifact?: string[];
  batchConfig?: string;
  concurrency?: string;
  context?: string;
  contexts?: string;
  promptTokens?: string;
  warmDeltaTokens?: string;
  outputTokens?: string;
  duration?: string;
  cooldown?: string;
  telemetryInterval?: string;
  tlimit?: string;
  profile?: string;
  rate?: string;
  replicas?: string;
  minutes?: string;
  requests?: string;
  qualityCategories?: string;
  qualityFile?: string;
  tasks?: string;
  json?: boolean;
}

export interface EvalServices {
  root: string;
  cwd: string;
  now: () => Date;
  run: Runner;
  benchmark: RunnerServices;
  tools: () => Promise<EvaluationServices['tools']>;
  env: Record<string, string | undefined>;
  readFile: (path: string) => string;
}

const REMEDIES: Record<string, string> = {
  EVAL_ENDPOINT_INVALID:
    '--endpoint takes an HTTP(S) base URL such as http://127.0.0.1:8000/v1 without credentials.',
  EVAL_ENDPOINT_EXTERNAL:
    'The endpoint is outside this machine, local network or tailnet. Pass --allow-external to permit external endpoints.',
  EVAL_KEY_FILE_UNREADABLE:
    '--key-file must point to a readable non-empty file containing the bearer token.',
  EVAL_MODEL_UNAVAILABLE:
    'Pass --model <name> or ensure GET /models returns a single served model.',
  EVAL_ENGINE_UNREACHABLE:
    '--host takes local or an SSH alias that connects non-interactively.',
  EVAL_ENGINE_BREAKS_RULES:
    'The inference engine violates strict single-GPU residency. Restart it without GPU splitting, CPU offload or disk swap.',
  EVAL_BUNDLE_INVALID:
    'The path is not a valid eval bundle directory or schemaVersion 1 bundle.json.',
  EVAL_COMPARE_NEEDS_TWO:
    '--compare requires at least two eval bundle directories or bundle.json files.',
  EVAL_QUALITY_INVALID:
    '--quality-file must be a JSON array of valid quality evaluation cases.',
  EVAL_IDENTITY_LEAK:
    'Sanitization check detected an unredacted identity or credential pattern before writing durable data.',
  WORKLOAD_BENCHMARK_INVALID:
    '--profile must be a valid load test JSON exported by homelab workload --export benchmark.',
  WORKLOAD_EVALUATION_EXTERNAL:
    'Private coding tasks cannot be sent to an external endpoint.',
  WORKLOAD_SANDBOX_MISSING:
    'Running --tasks requires bubblewrap (bwrap) on Linux.',
  WORKLOAD_TASKS_INVALID:
    '--tasks must point to a valid tasks JSON exported by homelab workload --export evaluation.',
  WORKLOAD_TASKS_UNCHECKED:
    'No checked valid task was found in --tasks. Run homelab workload --evaluate gold first.',
};

const outcome = (
  ok: boolean,
  data: Record<string, unknown>,
  output: string
): CommandOutcome => ({
  exitCode: ok ? 0 : 1,
  data: { version: 1, command: 'eval', ok, ...data },
  text: output,
});

function positiveInt(
  value: string | undefined,
  flag: string,
  fallback: number
): number {
  if (value === undefined) return fallback;
  if (!/^[1-9]\d{0,8}$/.test(value)) {
    throw new FleetUsageError(`--${flag} takes a whole number above 0.`);
  }
  return Number(value);
}

function nonNegativeInt(
  value: string | undefined,
  flag: string,
  fallback: number
): number {
  if (value === undefined) return fallback;
  if (!/^\d{1,9}$/.test(value)) {
    throw new FleetUsageError(`--${flag} takes a whole number 0 or above.`);
  }
  return Number(value);
}

function parseModes(raw: string | undefined): SuiteMode[] {
  if (!raw) return ['perf'];
  const tokens = raw
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  if (!tokens.length) throw new FleetUsageError('--suite cannot be empty.');
  const expanded: SuiteMode[] = [];
  for (const token of tokens) {
    if (token === 'all') {
      expanded.push('perf', 'quality', 'soak');
      continue;
    }
    if (!(SUITE_MODES as readonly string[]).includes(token)) {
      throw new FleetUsageError(
        `--suite takes a comma-separated list of ${SUITE_MODES.join(', ')}, or all.`
      );
    }
    expanded.push(token as SuiteMode);
  }
  return [...new Set(expanded)];
}

function parseEngineKind(raw: string | undefined): EngineKind | undefined {
  if (!raw) return undefined;
  const lower = raw.trim().toLowerCase();
  if (!(ENGINE_KINDS as readonly string[]).includes(lower)) {
    throw new FleetUsageError(
      `--engine takes one of ${ENGINE_KINDS.join(', ')}.`
    );
  }
  return lower as EngineKind;
}

function parseLabels(
  entries: readonly string[] | undefined
): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const entry of entries ?? []) {
    const idx = entry.indexOf('=');
    if (idx <= 0 || idx === entry.length - 1) {
      throw new FleetUsageError('--label takes key=value pairs.');
    }
    labels[entry.slice(0, idx).trim()] = entry.slice(idx + 1).trim();
  }
  return labels;
}

function parseSizeBytes(size: string): number | null {
  if (!size) return null;
  const parsed = Number(size);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new FleetUsageError(
      '--artifact sizeBytes must be a non-negative integer.'
    );
  }
  return parsed;
}

function parseArtifactSpec(entry: string): ModelArtifact {
  const roles = new Set(['weights', 'draft', 'vision', 'tokenizer', 'other']);
  const [role = '', name = '', sha = '', size = ''] = entry.split(':');
  if (!roles.has(role) || !name) {
    throw new FleetUsageError(
      '--artifact takes role:name[:sha256[:sizeBytes]] (roles: weights, draft, vision, tokenizer, other).'
    );
  }
  if (sha && !/^[0-9a-f]{64}$/i.test(sha)) {
    throw new FleetUsageError('--artifact sha256 must be 64 hex characters.');
  }
  return {
    role: role as ModelArtifact['role'],
    name,
    sha256: sha || null,
    sizeBytes: parseSizeBytes(size),
  };
}

function parseArtifacts(
  entries: readonly string[] | undefined
): ModelArtifact[] {
  return (entries ?? []).map(parseArtifactSpec);
}

function parseContexts(raw: string | undefined): number[] | undefined {
  if (!raw) return undefined;
  const nums = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      if (!/^[1-9]\d{0,8}$/.test(s)) {
        throw new FleetUsageError(
          '--contexts takes comma-separated positive integers.'
        );
      }
      return Number(s);
    });
  if (!nums.length) {
    throw new FleetUsageError(
      '--contexts takes comma-separated positive integers.'
    );
  }
  return [...new Set(nums)];
}

function parseQualityCategories(
  raw: string | undefined
): QualityCategory[] | undefined {
  if (!raw) return undefined;
  const items = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  for (const item of items) {
    if (!(QUALITY_CATEGORIES as readonly string[]).includes(item)) {
      throw new FleetUsageError(
        `--quality-categories takes a comma-separated list of ${QUALITY_CATEGORIES.join(', ')}.`
      );
    }
  }
  return items as QualityCategory[];
}

async function discoverModel(
  endpoint: string,
  key: string | undefined,
  services: EvalServices
): Promise<string> {
  try {
    const response = await services.benchmark.fetch(`${endpoint}/models`, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
      headers: key ? { authorization: `Bearer ${key}` } : {},
    });
    if (!response.ok) throw new Error('EVAL_MODEL_UNAVAILABLE');
    const body = row(await response.json());
    const models = list(body['data'])
      .map((item) => text(row(item)['id']))
      .filter((id): id is string => Boolean(id));
    if (models.length === 1) return models[0]!;
  } catch {}
  throw new Error('EVAL_MODEL_UNAVAILABLE');
}

function slug(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'run'
  );
}

function buildRunId(
  options: EvalOptions,
  model: string,
  started: Date
): string {
  if (options.name) return slug(options.name);
  const stamp = started
    .toISOString()
    .replace(/\.\d+/, '')
    .replaceAll(':', '')
    .replaceAll('-', '');
  return `${stamp}-${slug(model)}`;
}

function targetDirectory(
  options: EvalOptions,
  services: EvalServices,
  runId: string
): { directory: string; durableData: boolean; experiment: string | null } {
  if (options.out) {
    return {
      directory: resolve(services.cwd, options.out),
      durableData: options.saveData !== undefined,
      experiment:
        typeof options.saveData === 'string' ? slug(options.saveData) : null,
    };
  }
  if (options.saveData !== undefined) {
    const dataRoot = resolve(services.cwd, options.dataDir ?? 'data');
    const experiment =
      typeof options.saveData === 'string' ? slug(options.saveData) : null;
    const directory = experiment
      ? join(dataRoot, experiment, runId)
      : join(dataRoot, runId);
    return { directory, durableData: true, experiment };
  }
  return {
    directory: join(services.root, 'runs', runId),
    durableData: false,
    experiment: null,
  };
}

function buildEngineMeta(
  options: EvalOptions,
  eng: ProbedProvenance['software']['engine'] | undefined
) {
  const explicitKind = parseEngineKind(options.engine);
  const explicitFlags = options.launchFlags
    ? sanitizeLaunchFlags(options.launchFlags.trim().split(/\s+/))
    : [];
  const base = eng ?? {
    kind: 'other' as const,
    version: null,
    build: null,
    host: null,
    residencyRules: null,
    residencyReasons: [],
    launchFlags: [],
  };
  return {
    kind: explicitKind ?? base.kind,
    version: options.engineVersion ?? base.version,
    build: options.engineBuild ?? base.build,
    host: options.host ?? null,
    residencyRules: base.residencyRules,
    residencyReasons: base.residencyReasons,
    launchFlags: explicitFlags.length ? explicitFlags : base.launchFlags,
  };
}

function buildSoftwareMeta(
  options: EvalOptions,
  probed: ProbedProvenance | null
) {
  const sw = probed?.software;
  if (!sw) {
    return {
      os: null,
      kernel: null,
      driverVersion: null,
      cudaVersion: null,
      vulkanVersion: null,
      metalVersion: null,
      engine: buildEngineMeta(options, undefined),
    };
  }
  return {
    os: sw.os,
    kernel: sw.kernel,
    driverVersion: sw.driverVersion,
    cudaVersion: sw.cudaVersion,
    vulkanVersion: sw.vulkanVersion,
    metalVersion: sw.metalVersion,
    engine: buildEngineMeta(options, sw.engine),
  };
}

function buildModelMeta(options: EvalOptions, model: string) {
  return {
    name: model,
    quantization: options.quantization ?? null,
    kvCacheDtype: options.kv ?? null,
    draftModel: options.draftModel ?? null,
    visionAdapter: options.visionAdapter ?? null,
    speculative: options.speculative ?? null,
    artifacts: parseArtifacts(options.artifact),
  };
}

function buildHardwareMeta(
  options: EvalOptions,
  probed: ProbedProvenance | null
) {
  return {
    name: options.hardware ?? probed?.hardware.name ?? null,
    gpus: probed?.hardware.gpus ?? [],
    cpu: probed?.hardware.cpu ?? {
      model: null,
      cores: null,
      architecture: null,
    },
    memoryTotalGiB: probed?.hardware.memoryTotalGiB ?? null,
    cooling: options.cooling ?? null,
  };
}

function buildMetadata(input: {
  options: EvalOptions;
  runId: string;
  experiment: string | null;
  started: Date;
  finished: Date;
  endpoint: string;
  model: string;
  modes: SuiteMode[];
  probed: ProbedProvenance | null;
  durableData: boolean;
  concurrency: number;
  maxContext: number;
  promptTokens: number;
  outputTokens: number;
}) {
  const { options, probed } = input;
  return {
    runId: input.runId,
    experiment: input.experiment,
    startedAt: input.started.toISOString(),
    finishedAt: input.finished.toISOString(),
    durationSeconds: Number(
      Math.max(
        0,
        (input.finished.getTime() - input.started.getTime()) / 1000
      ).toFixed(3)
    ),
    endpoint: input.endpoint,
    sanitized: input.durableData,
    modes: input.modes,
    labels: parseLabels(options.label),
    notes: options.notes ? sanitizeText(options.notes) : null,
    model: buildModelMeta(options, input.model),
    hardware: buildHardwareMeta(options, probed),
    software: buildSoftwareMeta(options, probed),
    config: {
      batchConfig: options.batchConfig ?? null,
      maxContext: input.maxContext,
      concurrency: input.concurrency,
      promptTokens: input.promptTokens,
      outputTokens: input.outputTokens,
    },
  };
}

async function runTasksEvaluation(
  context: {
    options: EvalOptions;
    endpoint: string;
    model: string;
    key: string | undefined;
  },
  services: EvalServices
): Promise<EvaluationResult | null> {
  const { options, endpoint, model, key } = context;
  if (!options.tasks) return null;
  checkedEndpoint(endpoint);
  const file = resolve(services.cwd, options.tasks);
  const tasks = readTasks(file).tasks.filter((t) => t.checked === 'valid');
  if (!tasks.length) throw new Error('WORKLOAD_TASKS_UNCHECKED');
  if (!(await services.run(['bwrap', '--version'])).ok) {
    throw new Error('WORKLOAD_SANDBOX_MISSING');
  }
  const evalServices: EvaluationServices = {
    root: join(services.root, 'evaluation'),
    run: services.run,
    tools: await services.tools(),
    benchmark: services.benchmark,
  };
  const limits = {
    endpoint,
    model,
    turns: positiveInt(options.requests, 'requests', 100),
    minutes: positiveInt(options.minutes, 'minutes', 30),
    ...(key ? { key } : {}),
  };
  const attempts = [];
  for (const task of tasks) {
    attempts.push(await attemptTask(task, limits, evalServices));
  }
  return evaluated(attempts, tasks, {
    model,
    precision: options.quantization ?? 'unnamed',
    ...(options.kv ? { cache: options.kv } : {}),
  });
}

interface StageContext {
  options: EvalOptions;
  services: EvalServices;
  endpoint: string;
  model: string;
  key: string | undefined;
  modes: SuiteMode[];
  words: number;
  runStartMs: number;
  concurrency: number;
  promptTokens: number;
  warmDeltaTokens: number;
  outputTokens: number;
  telemetryIntervalMs: number;
  runnerOpts: RunnerOptions;
  about: {
    hardware: string;
    model: string;
    precision: string;
    cache?: string;
    rules: 'verified' | 'unverified';
  };
  sampler: TelemetrySampler | null;
}

interface StageOutputs {
  perf: PerfResult | null;
  sweep: SweepResult | null;
  replay: ReplayResult | null;
  soak: SoakResult | null;
  quality: QualityResult | null;
  telemetry: TelemetrySample[];
  requests: RequestRecord[];
  benchmarks: BenchmarkResult[];
  evaluations: EvaluationResult[];
}

async function runStages(ctx: StageContext): Promise<StageOutputs> {
  const out: StageOutputs = {
    perf: null,
    sweep: null,
    replay: null,
    soak: null,
    quality: null,
    telemetry: [],
    requests: [],
    benchmarks: [],
    evaluations: [],
  };
  if (ctx.modes.includes('perf')) await runPerf(ctx, out);
  if (ctx.modes.includes('sweep')) await runSweep(ctx, out);
  if (ctx.modes.includes('replay')) await runReplay(ctx, out);
  if (ctx.modes.includes('quality')) await runQuality(ctx, out);
  if (ctx.modes.includes('soak')) await runSoak(ctx, out);
  else if (ctx.sampler) out.telemetry = await ctx.sampler.stop();
  return out;
}

async function runPerf(ctx: StageContext, out: StageOutputs) {
  ctx.sampler?.setPhase('load');
  const perf = await runPerfStage(
    {
      endpoint: ctx.endpoint,
      model: ctx.model,
      ...(ctx.key ? { key: ctx.key } : {}),
      concurrency: ctx.concurrency,
      promptTokens: ctx.promptTokens,
      warmDeltaTokens: ctx.warmDeltaTokens,
      outputTokens: ctx.outputTokens,
      wordsPerToken: ctx.words,
      runStartMs: ctx.runStartMs,
    },
    ctx.services.benchmark
  );
  out.perf = perf.result;
  out.requests.push(...perf.records);
  const imp = importable(perf.result.warm, {
    ...ctx.about,
    concurrency: ctx.concurrency,
  });
  if (imp) out.benchmarks.push(imp);
}

async function runSweep(ctx: StageContext, out: StageOutputs) {
  ctx.sampler?.setPhase('load');
  const contexts = parseContexts(ctx.options.contexts);
  const cells = await sweep(
    ctx.runnerOpts,
    ctx.services.benchmark,
    ctx.words,
    contexts
  );
  const sweepBench = sweepResults(cells, ctx.about);
  out.sweep = { wordsPerToken: ctx.words, cells, benchmarks: sweepBench };
  out.benchmarks.push(...sweepBench);
}

async function runReplay(ctx: StageContext, out: StageOutputs) {
  if (!ctx.options.profile) {
    throw new FleetUsageError('Replay mode requires --profile <file>.');
  }
  ctx.sampler?.setPhase('load');
  const profilePath = resolve(ctx.services.cwd, ctx.options.profile);
  if (!existsSync(profilePath)) throw new Error('WORKLOAD_BENCHMARK_INVALID');
  const load = readBenchmark(ctx.services.readFile(profilePath));
  const run = await runBenchmark(
    load,
    ctx.runnerOpts,
    ctx.services.benchmark,
    ctx.words
  );
  const imp = importable(run, { ...ctx.about, concurrency: ctx.concurrency });
  out.replay = {
    profile: run.profile,
    wordsPerToken: ctx.words,
    run,
    benchmarks: imp ? [imp] : [],
  };
  if (imp) out.benchmarks.push(imp);
}

async function runQuality(ctx: StageContext, out: StageOutputs) {
  const categories = parseQualityCategories(ctx.options.qualityCategories);
  const allCases = loadQualityCases(
    ctx.options.qualityFile
      ? resolve(ctx.services.cwd, ctx.options.qualityFile)
      : undefined
  );
  const selected = categories
    ? allCases.filter((c) => categories.includes(c.category))
    : allCases;
  const qual = await runQualityStage(
    {
      endpoint: ctx.endpoint,
      model: ctx.model,
      ...(ctx.key ? { key: ctx.key } : {}),
      cases: selected,
      runStartMs: ctx.runStartMs,
    },
    ctx.services.benchmark
  );
  out.requests.push(...qual.records);
  const tasksEval = await runTasksEvaluation(
    {
      options: ctx.options,
      endpoint: ctx.endpoint,
      model: ctx.model,
      key: ctx.key,
    },
    ctx.services
  );
  if (tasksEval) out.evaluations.push(tasksEval);
  out.quality = { ...qual.result, tasksEvaluation: tasksEval };
}

async function runSoak(ctx: StageContext, out: StageOutputs) {
  const durationSeconds = positiveInt(ctx.options.duration, 'duration', 60);
  const cooldownSeconds = nonNegativeInt(ctx.options.cooldown, 'cooldown', 30);
  const soak = await runSoakStage(
    {
      endpoint: ctx.endpoint,
      model: ctx.model,
      ...(ctx.key ? { key: ctx.key } : {}),
      durationSeconds,
      cooldownSeconds,
      concurrency: ctx.concurrency,
      promptTokens: ctx.promptTokens,
      outputTokens: ctx.outputTokens,
      wordsPerToken: ctx.words,
      runStartMs: ctx.runStartMs,
      telemetryIntervalMs: ctx.telemetryIntervalMs,
    },
    ctx.services.benchmark,
    ctx.sampler
  );
  out.soak = soak.result;
  out.requests.push(...soak.records);
  out.telemetry = ctx.sampler ? await ctx.sampler.stop() : [];
}

async function probeHost(
  options: EvalOptions,
  services: EvalServices
): Promise<ProbedProvenance | null> {
  if (!options.host) return null;
  const probed = await probeProvenance(options.host, services.run);
  if (
    options.strictResidency &&
    probed.software.engine.residencyRules === 'violated'
  ) {
    throw new Error('EVAL_ENGINE_BREAKS_RULES', {
      cause: probed.software.engine.residencyReasons,
    });
  }
  return probed;
}

function buildRunnerOptions(
  options: EvalOptions,
  base: {
    endpoint: string;
    model: string;
    key: string | undefined;
    concurrency: number;
    maxContext: number;
    allowExternal: boolean;
  }
): RunnerOptions {
  return {
    endpoint: base.endpoint,
    model: base.model,
    concurrency: base.concurrency,
    rate: positiveInt(options.rate, 'rate', 600),
    most: positiveInt(options.requests, 'requests', 100_000_000),
    context: base.maxContext,
    replicas: positiveInt(options.replicas, 'replicas', 1),
    ...(options.minutes
      ? { minutes: positiveInt(options.minutes, 'minutes', 60) }
      : {}),
    allowExternal: base.allowExternal,
    ...(base.key ? { key: base.key } : {}),
  };
}

function createSampler(
  options: EvalOptions,
  services: EvalServices,
  intervalMs: number
): TelemetrySampler | null {
  if (!options.host) return null;
  const tLimitOverrideC = options.tlimit
    ? positiveInt(options.tlimit, 'tlimit', 85)
    : null;
  return new TelemetrySampler(
    options.host,
    {
      run: services.run,
      now: services.benchmark.now,
      wallNow: services.now,
      sleep: services.benchmark.sleep,
    },
    { intervalMs, tLimitOverrideC }
  );
}

function buildAbout(
  options: EvalOptions,
  probed: ProbedProvenance | null,
  model: string
) {
  const rules: 'verified' | 'unverified' =
    probed?.software.engine.residencyRules === 'verified'
      ? 'verified'
      : 'unverified';
  return {
    hardware: options.hardware ?? probed?.hardware.name ?? 'unnamed',
    model,
    precision: options.quantization ?? 'unnamed',
    ...(options.kv ? { cache: options.kv } : {}),
    rules,
  };
}

function defaultConcurrency(modes: readonly SuiteMode[]): number {
  return modes.includes('sweep') || modes.includes('soak') ? 4 : 1;
}

function resolveNumericParams(
  options: EvalOptions,
  modes: readonly SuiteMode[]
) {
  return {
    concurrency: positiveInt(
      options.concurrency,
      'concurrency',
      defaultConcurrency(modes)
    ),
    maxContext: positiveInt(options.context, 'context', 32_768),
    promptTokens: positiveInt(options.promptTokens, 'prompt-tokens', 2048),
    warmDeltaTokens: positiveInt(
      options.warmDeltaTokens,
      'warm-delta-tokens',
      256
    ),
    outputTokens: positiveInt(options.outputTokens, 'output-tokens', 256),
    telemetryIntervalMs: positiveInt(
      options.telemetryInterval,
      'telemetry-interval',
      1000
    ),
  };
}

async function executeSuite(
  options: EvalOptions,
  services: EvalServices
): Promise<CommandOutcome> {
  const modes = parseModes(options.suite);
  const allowExternal = options.allowExternal === true;
  const endpoint = sanitizeEndpoint(String(options.endpoint), {
    allowExternal,
    strict: false,
  });
  const key = readApiKey(options.keyFile, services.env, services.readFile);
  const probed = await probeHost(options, services);
  const model = options.model ?? (await discoverModel(endpoint, key, services));
  const started = services.now();
  const runStartMs = services.benchmark.now();
  const runId = buildRunId(options, model, started);
  const params = resolveNumericParams(options, modes);

  const sampler = createSampler(options, services, params.telemetryIntervalMs);
  if (sampler) await sampler.start();

  const runnerOpts = buildRunnerOptions(options, {
    endpoint,
    model,
    key,
    concurrency: params.concurrency,
    maxContext: params.maxContext,
    allowExternal,
  });
  const words = modes.some((m) => m !== 'quality')
    ? await wordsPerToken(runnerOpts, services.benchmark)
    : 1;

  const out = await runStages({
    options,
    services,
    endpoint,
    model,
    key,
    modes,
    words,
    runStartMs,
    ...params,
    runnerOpts,
    about: buildAbout(options, probed, model),
    sampler,
  });

  const thermalSummary =
    out.soak?.thermal ??
    analyzeThermal(out.telemetry, params.telemetryIntervalMs);
  const finished = services.now();
  const dest = targetDirectory(options, services, runId);
  const metadata = buildMetadata({
    options,
    runId,
    experiment: dest.experiment,
    started,
    finished,
    endpoint,
    model,
    modes,
    probed,
    durableData: dest.durableData,
    concurrency: params.concurrency,
    maxContext: params.maxContext,
    promptTokens: params.promptTokens,
    outputTokens: params.outputTokens,
  });
  const summary = buildRunSummary({
    perf: out.perf,
    sweep: out.sweep,
    replay: out.replay,
    soak: out.soak,
    quality: out.quality,
    thermal: thermalSummary,
    requests: out.requests,
  });

  const checkedBundle = sanitizeBundle(
    {
      schemaVersion: EVAL_BUNDLE_SCHEMA_VERSION,
      metadata,
      summary,
      perf: out.perf,
      sweep: out.sweep,
      replay: out.replay,
      soak: out.soak,
      quality: out.quality,
      thermal: thermalSummary,
      telemetry: out.telemetry,
      requests: out.requests,
      benchmarks: out.benchmarks,
      evaluations: out.evaluations,
    },
    dest.durableData
  );
  if (dest.durableData) {
    const leaks = findIdentityLeaks(JSON.stringify(checkedBundle));
    if (leaks.length) throw new Error('EVAL_IDENTITY_LEAK', { cause: leaks });
  }

  const saved = writeBundle(dest.directory, checkedBundle, {
    durableData: dest.durableData,
  });
  const markdown = renderBundleMarkdown(checkedBundle);
  return outcome(
    summary.status !== 'fail',
    {
      bundle: checkedBundle,
      directory: saved.directory,
      bundleFile: saved.bundleFile,
      files: saved.files,
    },
    `${markdown}\nSaved bundle: ${saved.bundleFile}`
  );
}

function compareAction(
  options: EvalOptions,
  services: EvalServices
): CommandOutcome {
  const paths = Array.isArray(options.compare) ? options.compare : [];
  if (paths.length < 2) throw new Error('EVAL_COMPARE_NEEDS_TWO');
  const bundles = paths.map((p) => readBundle(resolve(services.cwd, p)));
  const report = compareBundles(bundles, options.baseline);
  const md = renderComparisonMarkdown(report);
  if (options.out) {
    const outPath = resolve(services.cwd, options.out);
    mkdirSync(dirname(outPath), { recursive: true, mode: 0o755 });
    writeFileSync(
      outPath,
      options.json ? `${JSON.stringify(report, null, 2)}\n` : md,
      { mode: 0o644 }
    );
  }
  return outcome(true, { comparison: report }, md.trimEnd());
}

function listAction(
  options: EvalOptions,
  services: EvalServices
): CommandOutcome {
  const root = options.out
    ? resolve(services.cwd, options.out)
    : options.saveData !== undefined
      ? resolve(
          services.cwd,
          options.dataDir ?? 'data',
          typeof options.saveData === 'string' ? slug(options.saveData) : ''
        )
      : join(services.root, 'runs');
  const items = listBundles(root).map(({ path, bundle }) => ({
    runId: bundle.metadata.runId,
    startedAt: bundle.metadata.startedAt,
    model: bundle.metadata.model.name,
    engine: bundle.metadata.software.engine.kind,
    hardware: bundle.metadata.hardware.name,
    modes: bundle.metadata.modes,
    labels: bundle.metadata.labels,
    status: bundle.summary.status,
    outputTokensPerSecond: bundle.summary.outputTokensPerSecond,
    qualityPassRate: bundle.summary.qualityPassRate,
    peakGpuTempC: bundle.summary.peakGpuTempC,
    path,
  }));
  const textOut = items.length
    ? items
        .map(
          (i) =>
            `${i.runId}  ${i.model}  [${i.engine}]  modes=${i.modes.join(',')}  status=${i.status}  ${i.path}`
        )
        .join('\n')
    : `No evaluation bundles found in ${root}.`;
  return outcome(true, { root, runs: items }, textOut);
}

function showAction(
  options: EvalOptions,
  services: EvalServices
): CommandOutcome {
  if (typeof options.show !== 'string' || !options.show.trim()) {
    throw new FleetUsageError(
      '--show takes a bundle directory or bundle.json path.'
    );
  }
  const bundle = readBundle(resolve(services.cwd, options.show));
  return outcome(true, { bundle }, renderBundleMarkdown(bundle).trimEnd());
}

function schemaAction(): CommandOutcome {
  const schemaPath = resolve(
    import.meta.dir,
    '../../schema/output/eval-bundle.schema.json'
  );
  const schema = JSON.parse(readFileSync(schemaPath, 'utf8')) as Record<
    string,
    unknown
  >;
  return outcome(true, { schema }, `${JSON.stringify(schema, null, 2)}`);
}

async function dispatch(
  options: EvalOptions,
  services: EvalServices
): Promise<CommandOutcome> {
  const selected = [
    options.endpoint !== undefined ? '--endpoint' : null,
    options.compare !== undefined ? '--compare' : null,
    options.list ? '--list' : null,
    options.show !== undefined ? '--show' : null,
    options.schema ? '--schema' : null,
  ].filter((x): x is string => x !== null);

  if (selected.length === 0) {
    throw new FleetUsageError(
      'Specify --endpoint <url> to run an eval, --compare <runs...> to compare, --list, --show <path>, or --schema.'
    );
  }
  if (selected.length > 1) {
    throw new FleetUsageError(
      `Choose one action: ${selected.join(', ')} cannot be combined.`
    );
  }
  if (options.compare !== undefined) return compareAction(options, services);
  if (options.list) return listAction(options, services);
  if (options.show !== undefined) return showAction(options, services);
  if (options.schema) return schemaAction();
  return executeSuite(options, services);
}

export async function runEvalCommand(
  options: EvalOptions,
  services: EvalServices
): Promise<CommandOutcome> {
  try {
    return await dispatch(options, services);
  } catch (error) {
    const code = error instanceof Error ? error.message : '';
    const remedy = REMEDIES[code];
    if (!remedy) throw error;
    const { cause } = error as Error;
    const reasons = Array.isArray(cause) ? (cause as string[]) : [];
    return outcome(
      false,
      { code, remedy, ...(reasons.length ? { reasons } : {}) },
      [code, ...reasons.map((r) => `  - ${r}`), `  ${remedy}`].join('\n')
    );
  }
}

const defaultServices = (): EvalServices => ({
  root: evalRoot(process.env, homedir()),
  cwd: process.cwd(),
  now: () => new Date(),
  run: runCommand,
  benchmark: {
    fetch: (url, init) => fetch(url, init),
    now: () => performance.now(),
    sleep: (ms) => Bun.sleep(ms),
  },
  tools: async () => {
    const { ok, stdout } = await runCommand(['mise', 'bin-paths']);
    const own = dirname(realpathSync(process.execPath));
    const installs = join(homedir(), '.local/share/mise/installs');
    return {
      path: [...(ok ? stdout.trim().split('\n').filter(Boolean) : []), own],
      mounts: [installs, dirname(own)],
    };
  },
  env: process.env,
  readFile: (path) => readFileSync(path, 'utf8'),
});

const collect = (value: string, prev: string[]): string[] => [...prev, value];

export function registerEval(
  program: Command,
  complete: (result: CommandOutcome) => void,
  services: () => EvalServices = defaultServices
): void {
  program
    .command('eval')
    .description(
      'Unified local LLM inference evaluation suite: performance, prefix-cache, sweeps, replays, thermal/power soak, quality micro-evals and multi-run A/B comparisons'
    )
    .option(
      '--endpoint <url>',
      'Base URL of an OpenAI-compatible API (local/private by default)'
    )
    .option(
      '--model <name>',
      'Served model name (auto-discovered from /models when single model)'
    )
    .option(
      '--suite <modes>',
      'Comma-separated stages: perf, sweep, replay, soak, quality, or all (default: perf)'
    )
    .option(
      '--compare [paths...]',
      'Compare two or more saved eval bundle directories or bundle.json files'
    )
    .option(
      '--baseline <runId>',
      'Baseline run ID for --compare (default: first)'
    )
    .option('--list', 'List saved evaluation run bundles')
    .option(
      '--show [path]',
      'Render a saved evaluation bundle as Markdown or JSON'
    )
    .option('--schema', 'Print the versioned eval bundle JSON schema')
    .option(
      '--out <path>',
      'Output directory (for runs) or file (for --compare)'
    )
    .option(
      '--save-data [experiment]',
      'Write durable, identity-sanitized raw bundle into data/<experiment>/<runId>/'
    )
    .option(
      '--data-dir <dir>',
      'Root directory for --save-data (default: ./data)'
    )
    .option('--name <slug>', 'Custom run ID slug')
    .option(
      '--label <key=value>',
      'Experiment metadata label (repeatable)',
      collect,
      []
    )
    .option('--notes <text>', 'Short experiment note')
    .option(
      '--key-file <path>',
      'Read Bearer API key from a file (or set HOMELAB_EVAL_KEY / HOMELAB_BENCHMARK_KEY)'
    )
    .option(
      '--allow-external',
      'Allow an endpoint outside local/private networks'
    )
    .option(
      '--host <target>',
      'Host running the engine (local or SSH alias) for provenance & 1 Hz telemetry'
    )
    .option(
      '--strict-residency',
      'Refuse to run if the engine splits GPUs, offloads to CPU/disk or swaps'
    )
    .option(
      '--engine <kind>',
      'Inference engine: llama.cpp, vllm, sglang, mlx, onnx, other'
    )
    .option('--engine-version <ver>', 'Engine version string')
    .option('--engine-build <build>', 'Engine build/commit identifier')
    .option(
      '--launch-flags <flags>',
      'Engine launch flags (sanitized before saving)'
    )
    .option('--hardware <name>', 'Hardware name override')
    .option(
      '--cooling <desc>',
      'Cooling/fan setup description for thermal A/B runs'
    )
    .option(
      '--quantization <name>',
      'Model quantization/precision (e.g. NVFP4, FP8, Q4_K_M)'
    )
    .option('--kv <dtype>', 'KV-cache dtype (e.g. fp16, fp8, q8_0, nvfp4)')
    .option('--draft-model <name>', 'Draft model artifact name')
    .option('--vision-adapter <name>', 'Vision/mmproj adapter name')
    .option(
      '--speculative <desc>',
      'Speculative decoding config (e.g. dflash:15, mtp:3)'
    )
    .option(
      '--artifact <spec>',
      'Model artifact provenance role:name[:sha256[:sizeBytes]] (repeatable)',
      collect,
      []
    )
    .option('--batch-config <desc>', 'Batch/slot tuning description')
    .option(
      '--concurrency <count>',
      'Concurrent requests (default: 1 perf, 4 sweep/soak)'
    )
    .option('--context <tokens>', 'Max context length (default: 32768)')
    .option('--contexts <list>', 'Comma-separated context lengths for sweep')
    .option(
      '--prompt-tokens <count>',
      'Prompt tokens for perf/soak (default: 2048)'
    )
    .option(
      '--warm-delta-tokens <count>',
      'Added prompt tokens for warm cache check (default: 256)'
    )
    .option(
      '--output-tokens <count>',
      'Output tokens per request (default: 256)'
    )
    .option(
      '--duration <seconds>',
      'Sustained soak duration in seconds (default: 60)'
    )
    .option(
      '--cooldown <seconds>',
      'Post-load cooldown duration in seconds (default: 30)'
    )
    .option(
      '--telemetry-interval <ms>',
      'Telemetry polling interval in ms (default: 1000)'
    )
    .option(
      '--tlimit <celsius>',
      'GPU T.Limit temperature threshold override (°C)'
    )
    .option(
      '--profile <file>',
      'Workload benchmark profile JSON for replay mode'
    )
    .option(
      '--rate <count>',
      'Max requests per minute for replay mode (default: 600)'
    )
    .option(
      '--replicas <count>',
      'Replica share divisor for replay mode (default: 1)'
    )
    .option('--minutes <count>', 'Time cap in minutes for sweep/replay/tasks')
    .option(
      '--requests <count>',
      'Max requests (replay) or turns per task (--tasks)'
    )
    .option(
      '--quality-categories <list>',
      'Comma-separated subset: tool-calling,coding,reasoning'
    )
    .option('--quality-file <path>', 'Custom quality micro-eval JSON file')
    .option(
      '--tasks <file>',
      'Sandboxed PR tasks JSON from homelab workload --export evaluation'
    )
    .action(async (_options: unknown, command: Command) => {
      const options = command.optsWithGlobals<EvalOptions>();
      complete(await runEvalCommand(options, services()));
    });
}
