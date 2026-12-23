import type { Command } from 'commander';
import { existsSync, readFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { FleetUsageError } from '../errors';
import { fleet } from '../fleet-config';
import type { HubRequest } from '../monitoring/enroll';
import { hubAccess } from '../monitoring/hub-access';
import { currentPlatform } from '../platform';
import type { Platform } from '../platform/types';
import { INSTALL_TIMEOUT_MS } from '../release-install';
import { runCommand } from '../runner';
import { hostId, hubUrl } from '../topology';
import type { Runner } from '../types';
import { loadAssumptions, type Assumptions } from '../workload/assumptions';
import { doctor, type Finding } from '../workload/doctor';
import {
  discoverMachine,
  ingestMachine,
  type MachineIngest,
} from '../workload/ingest';
import { parseWindow } from '../workload/load';
import {
  benchmarkFiles,
  csvFiles,
  jsonFile,
  reportFiles,
  writeFiles,
} from '../workload/output';
import { findings, markdown, short } from '../workload/render';
import { analyseWindow, anonymous, openScope } from '../workload/report';
import {
  importable,
  readBenchmark,
  runBenchmark,
  type BenchmarkRun,
  type RunnerServices,
} from '../workload/runner';
import type { SourceStatus } from '../workload/schema';
import { ingestHub, ingestPulls } from '../workload/services';
import { WorkloadStore, workloadRoot } from '../workload/store';
import {
  bundleCollector,
  collectorTransport,
  type Transport,
} from '../workload/transport';
import type { CommandOutcome } from './contracts';
import {
  installReleaseCommand,
  publishedRelease,
  release,
  scheduledEnvironment,
  type Release,
} from './fleet-sync-schedule';
import { commandNames } from './names';
import { projectDirectory } from './project';

/** What the agents of this fleet did, and what it would take to serve them
 * locally. docs/workload.md explains the sources, the rules and the limits. */
export interface WorkloadOptions {
  discover?: boolean;
  ingest?: boolean;
  capacity?: boolean;
  doctor?: boolean;
  /** `true` for a flag given without its value. */
  export?: string | true;
  benchmark?: string | true;
  schedule?: string | true;
  node?: string[];
  window?: string;
  until?: string;
  out?: string;
  assumptions?: string;
  anonymous?: boolean;
  retainDays?: string;
  profile?: string;
  model?: string;
  concurrency?: string;
  rate?: string;
  requests?: string;
  context?: string;
  hardware?: string;
  precision?: string;
  allowExternal?: boolean;
  apply?: boolean;
  yes?: boolean;
}

export interface WorkloadServices {
  /** The profiler's directory on this machine. */
  root: string;
  machines: string[];
  now: () => Date;
  transport: () => Promise<Transport>;
  hub: () => Promise<HubRequest>;
  run: Runner;
  benchmark: RunnerServices;
  key: string | undefined;
  platform: Platform;
  release: Release;
  project: string | null;
}

export const WORKLOAD_LABEL = 'dev.homelab.workload';
const DAY_SECONDS = 86_400;
const RETAIN_DAYS = 730;
const DEFAULT_WINDOW = '30d';

const REMEDIES: Record<string, string> = {
  WORKLOAD_EMPTY:
    'Nothing was ingested yet. Run homelab workload --ingest first.',
  WORKLOAD_WINDOW: '--window takes 24h, 7d, 30d, 90d, or lifetime.',
  WORKLOAD_STORE_NEWER:
    'A newer homelab wrote the store. Update this one to read it.',
  WORKLOAD_ASSUMPTIONS_UNREADABLE: '--assumptions takes a JSON file.',
  WORKLOAD_ASSUMPTIONS_INVALID:
    'The assumptions do not fit their schema. docs/workload.md lists the fields.',
  WORKLOAD_BENCHMARK_INVALID:
    'The benchmark file is not one this version exports. Run homelab workload --export benchmark again.',
  WORKLOAD_ENDPOINT_INVALID:
    '--benchmark takes the base URL of an OpenAI-compatible API, such as http://127.0.0.1:8000/v1, without credentials in it.',
  WORKLOAD_ENDPOINT_EXTERNAL:
    'That endpoint is not on this machine, network or tailnet, and may bill every token. Nothing was sent. --allow-external sends the benchmark there all the same.',
};

const outcome = (
  ok: boolean,
  data: Record<string, unknown>,
  text: string
): CommandOutcome => ({
  exitCode: ok ? 0 : 1,
  data: { version: 1, command: 'workload', ok, ...data },
  text,
});

function whole(
  value: string | undefined,
  flag: string,
  fallback?: number
): number {
  if (value === undefined && fallback !== undefined) return fallback;
  if (!value || !/^[1-9]\d{0,8}$/.test(value))
    throw new FleetUsageError(`--${flag} takes a whole number above 0.`);
  return Number(value);
}

function targets(options: WorkloadOptions, machines: string[]): string[] {
  const named = [...new Set(options.node ?? [])];
  if (named.some((id) => !machines.includes(id)))
    throw new FleetUsageError(
      `--node must name a machine of the fleet: ${machines.join(', ')}.`
    );
  return named.length ? named : machines;
}

const openStore = ({ root }: WorkloadServices): WorkloadStore =>
  new WorkloadStore(join(root, 'workload.db'));

/** Runs with the store open, and closes it whatever happens. */
async function withStore<T>(
  services: WorkloadServices,
  use: (store: WorkloadStore) => T | Promise<T>
): Promise<T> {
  const store = openStore(services);
  try {
    return await use(store);
  } finally {
    store.close();
  }
}

const bytes = (count: number): string => `${short(count).replace(/B$/, 'G')}B`;

function sourceLine(status: SourceStatus): string {
  const about =
    status.status === 'available'
      ? `${short(status.files)} files or records, ${bytes(status.bytes)}, format ${status.format ?? 'unknown'}`
      : `${status.status}: ${status.reason ?? status.format ?? 'unknown'}`;
  return `  ${status.source.padEnd(12)} ${about}`;
}

function machineLines(result: MachineIngest): string {
  const { machine, ok, code, facts, refused, sources } = result;
  const head = ok
    ? `${machine}: ${facts ? `${short(facts)} facts` : 'reached'}${refused ? `, ${refused} refused` : ''}`
    : `${machine}: ${code}. What it sent until then is kept; the next run goes on from there.`;
  return [head, ...sources.map(sourceLine)].join('\n');
}

async function discover(
  options: WorkloadOptions,
  services: WorkloadServices
): Promise<CommandOutcome> {
  const transport = await services.transport();
  const machines = await Promise.all(
    targets(options, services.machines).map((id) =>
      discoverMachine(id, transport)
    )
  );
  return outcome(
    machines.every(({ ok }) => ok),
    { machines },
    machines.map(machineLines).join('\n\n')
  );
}

async function ingest(
  options: WorkloadOptions,
  services: WorkloadServices
): Promise<CommandOutcome> {
  const named = targets(options, services.machines);
  const retainDays = whole(options.retainDays, 'retain-days', RETAIN_DAYS);
  const transport = await services.transport();
  const now = services.now();
  const { machines, shared, pruned } = await withStore(
    services,
    async (store) => {
      // One run in the store for each machine, all of the same instant.
      const machines = await Promise.all(
        named.map((id) =>
          ingestMachine(id, { store, transport, now, retainDays })
        )
      );
      const at = now.getTime();
      const shared = [
        await ingestHub(store, services.hub, services.machines, {
          now: at,
          retainDays,
        }),
        await ingestPulls(store, services.run, at),
      ];
      return {
        machines,
        shared,
        pruned: store.prune(at - retainDays * DAY_SECONDS * 1000),
      };
    }
  );
  // The hub and GitHub add to a report; without them it is still whole.
  return outcome(
    machines.every(({ ok }) => ok),
    { machines, shared, pruned },
    [
      ...machines.map(machineLines),
      ['Fleet', ...shared.map(sourceLine)].join('\n'),
    ].join('\n\n')
  );
}

function windowOption(options: WorkloadOptions): string {
  const window = options.window ?? DEFAULT_WINDOW;
  parseWindow(window);
  return window;
}

function until(options: WorkloadOptions): { until?: number } {
  if (options.until === undefined) return {};
  const at = Date.parse(options.until);
  if (!Number.isFinite(at))
    throw new FleetUsageError(
      '--until takes an instant such as 2026-01-31T00:00:00Z.'
    );
  return { until: at };
}

const directoryOf = (
  options: WorkloadOptions,
  { root }: WorkloadServices,
  window: string
): string => resolve(options.out ?? join(root, 'reports', window));

const EXPORTS = ['json', 'csv', 'benchmark'];

function exported(
  options: WorkloadOptions,
  services: WorkloadServices,
  assumptions: Assumptions
): Promise<CommandOutcome> {
  const window = windowOption(options);
  const format = String(options.export);
  if (!EXPORTS.includes(format))
    throw new FleetUsageError(`--export takes ${EXPORTS.join(', ')}.`);
  return withStore(services, (store) => {
    const directory = directoryOf(options, services, window);
    const files = () => {
      if (format === 'benchmark') {
        const { scope, work } = openScope(store, {
          window,
          ...until(options),
        });
        return benchmarkFiles(scope, work);
      }
      const { report } = analyseWindow(store, {
        window,
        ...until(options),
        assumptions,
        compare: true,
      });
      const shown = options.anonymous ? anonymous(report) : report;
      return format === 'json' ? jsonFile(shown) : csvFiles(shown);
    };
    const written = writeFiles(directory, files());
    return outcome(
      written.length > 0,
      { window, directory, files: written },
      written.length
        ? written.join('\n')
        : 'The window holds no request whose time is known.'
    );
  });
}

function reported(
  options: WorkloadOptions,
  services: WorkloadServices,
  assumptions: Assumptions
): Promise<CommandOutcome> {
  const window = windowOption(options);
  return withStore(services, (store) => {
    const { report, scope, work } = analyseWindow(store, {
      window,
      ...until(options),
      assumptions,
      compare: true,
    });
    const shown = options.anonymous ? anonymous(report) : report;
    const directory = directoryOf(options, services, window);
    const files = writeFiles(directory, {
      ...reportFiles(shown),
      ...benchmarkFiles(scope, work),
    });
    const summary = findings(shown).map((line) => line.replaceAll('**', ''));
    return outcome(
      true,
      { window, asOf: shown.asOf, directory, files, summary },
      [...summary.map((line) => `- ${line}`), '', files[0]!].join('\n')
    );
  });
}

function capacityOnly(
  options: WorkloadOptions,
  services: WorkloadServices,
  assumptions: Assumptions
): Promise<CommandOutcome> {
  const window = windowOption(options);
  return withStore(services, (store) => {
    const { report } = analyseWindow(store, {
      window,
      ...until(options),
      assumptions,
      compare: false,
    });
    const sections = report.sections.filter(({ id }) => id === 'capacity');
    return outcome(
      true,
      { window, asOf: report.asOf, tables: sections[0]!.tables },
      markdown({ ...report, sections })
        .split('\n## Capacity')[1]!
        .replace(/^/, '## Capacity')
        .trimEnd()
    );
  });
}

function findingLine({ id, status, summary, remedy }: Finding): string {
  return `${status.padEnd(4)}  ${id}  ${summary}${remedy ? `\n      ${remedy}` : ''}`;
}

function diagnosed(services: WorkloadServices): Promise<CommandOutcome> {
  if (!existsSync(join(services.root, 'workload.db')))
    throw new Error('WORKLOAD_EMPTY');
  return withStore(services, (store) => {
    const checks = doctor(store, services.machines, {
      now: services.now().getTime(),
      schedule: services.platform.scheduledJobStatus(WORKLOAD_LABEL),
    });
    return outcome(
      checks.every(({ status }) => status !== 'fail'),
      { checks },
      checks.map(findingLine).join('\n')
    );
  });
}

function runText(run: BenchmarkRun): string {
  const first = run.firstToken;
  return [
    `${run.profile}: ${run.sent} sent, ${run.failed} failed, ${run.skipped} skipped, ${short(run.seconds)} s`,
    `Output ${short(run.outputTokensPerSecond)} tokens/s, uncached prompt ${run.promptTokensPerSecond === null ? 'unknown' : `${short(run.promptTokensPerSecond)} tokens/s`}`,
    first
      ? `First token: median ${short(first.median)} s, p95 ${short(first.p95)} s`
      : 'First token: unknown',
  ].join('\n');
}

async function benchmarked(
  options: WorkloadOptions,
  services: WorkloadServices
): Promise<CommandOutcome> {
  if (!options.model)
    throw new FleetUsageError(
      '--benchmark needs --model, the name the endpoint serves it by.'
    );
  const window = windowOption(options);
  const directory = directoryOf(options, services, window);
  const file = resolve(
    options.profile ?? join(directory, 'benchmark/normal.json')
  );
  if (!existsSync(file)) throw new Error('WORKLOAD_BENCHMARK_INVALID');
  // Both limits are stated: no load is sent whose size nobody chose.
  const concurrency = whole(options.concurrency, 'concurrency');
  const run = await runBenchmark(
    readBenchmark(readFileSync(file, 'utf8')),
    {
      endpoint: String(options.benchmark),
      model: options.model,
      concurrency,
      rate: whole(options.rate, 'rate'),
      most: whole(options.requests, 'requests', 100_000),
      context: whole(options.context, 'context', 10_000_000),
      allowExternal: options.allowExternal === true,
      ...(services.key ? { key: services.key } : {}),
    },
    services.benchmark
  );
  const result = importable(run, {
    hardware: options.hardware ?? 'unnamed',
    model: options.model,
    precision: options.precision ?? 'unnamed',
    concurrency,
  });
  return outcome(
    run.sent > run.failed,
    { run, ...(result ? { benchmarks: [result] } : {}) },
    [
      runText(run),
      ...(result
        ? [
            `For "benchmarks" in the assumptions:\n${JSON.stringify(result, null, 2)}`,
          ]
        : []),
    ].join('\n')
  );
}

async function enable(services: WorkloadServices): Promise<CommandOutcome> {
  const refuse = (summary: string) => outcome(false, { summary }, summary);
  const { release: published, root, project } = services;
  if (!publishedRelease(published))
    return refuse(
      'A schedule runs a published release, and this is a checkout. Nothing was changed.'
    );
  if (!project)
    return refuse(
      'A schedule starts in the project that holds fleet.json. Run this there. Nothing was changed.'
    );
  const prefix = join(root, 'runtime');
  const installed = await services.run(
    installReleaseCommand(prefix, published.name, published.version),
    { timeoutMs: INSTALL_TIMEOUT_MS }
  );
  if (!installed.ok)
    return refuse('The release could not be installed. Nothing was scheduled.');
  const result = services.platform.installScheduledJob({
    label: WORKLOAD_LABEL,
    intervalSeconds: DAY_SECONDS,
    command: [
      '/usr/bin/env',
      'node',
      join(prefix, 'node_modules', published.name, published.bin ?? ''),
      'workload',
      '--ingest',
      '--window',
      DEFAULT_WINDOW,
      '--json',
    ],
    logDir: join(root, 'logs'),
    workingDirectory: project,
    env: scheduledEnvironment(),
  });
  const summary = result.ok
    ? `Every day this machine ingests the fleet and writes the ${DEFAULT_WINDOW} report. Nothing runs in between.`
    : 'The scheduler of this machine refused the job.';
  return outcome(result.ok, { scheduling: 'enabled', summary }, summary);
}

function scheduled(
  options: WorkloadOptions,
  services: WorkloadServices
): Promise<CommandOutcome> | CommandOutcome {
  const action = options.schedule;
  if (action === 'status') {
    const status = services.platform.scheduledJobStatus(WORKLOAD_LABEL);
    return outcome(
      true,
      { scheduling: status },
      status.installed ? 'Scheduled daily on this machine.' : 'Not scheduled.'
    );
  }
  if (action !== 'enable' && action !== 'disable')
    throw new FleetUsageError('--schedule takes enable, disable or status.');
  if (!options.apply || !options.yes)
    throw new FleetUsageError('Schedule changes require --apply --yes.');
  if (action === 'enable') return enable(services);
  const { ok } = services.platform.removeScheduledJob(WORKLOAD_LABEL);
  const summary = ok
    ? 'The schedule is removed. The store and the reports stay.'
    : 'The schedule could not be removed.';
  return outcome(ok, { scheduling: 'disabled', summary }, summary);
}

const ACTIONS = [
  'discover',
  'ingest',
  'export',
  'capacity',
  'doctor',
  'benchmark',
  'schedule',
] as const;

async function perform(
  options: WorkloadOptions,
  services: WorkloadServices
): Promise<CommandOutcome> {
  const actions = ACTIONS.filter((name) => options[name] !== undefined);
  if (actions.length > 1)
    throw new FleetUsageError(
      `Choose one of ${ACTIONS.map((name) => `--${name}`).join(', ')}.`
    );
  const [action] = actions;
  switch (action) {
    case 'discover':
      return discover(options, services);
    case 'doctor':
      return diagnosed(services);
    case 'benchmark':
      return benchmarked(options, services);
    case 'schedule':
      return scheduled(options, services);
    case 'ingest':
      return ingestAndReport(options, services);
  }
  const assumptions = loadAssumptions(options.assumptions);
  if (action === 'export') return exported(options, services, assumptions);
  if (action === 'capacity')
    return capacityOnly(options, services, assumptions);
  return reported(options, services, assumptions);
}

/** `--ingest --window 30d` also writes that report, for a schedule. */
async function ingestAndReport(
  options: WorkloadOptions,
  services: WorkloadServices
): Promise<CommandOutcome> {
  if (options.window !== undefined) parseWindow(options.window);
  const assumptions = loadAssumptions(options.assumptions);
  const taken = await ingest(options, services);
  if (options.window === undefined) return taken;
  const report = await reported(options, services, assumptions);
  return {
    exitCode: taken.exitCode || report.exitCode,
    data: { ...(taken.data as object), report: report.data },
    text: [taken.text, report.text].join('\n\n'),
  };
}

export async function workload(
  options: WorkloadOptions,
  services: WorkloadServices
): Promise<CommandOutcome> {
  try {
    return await perform(options, services);
  } catch (error) {
    const code = error instanceof Error ? error.message : '';
    const remedy = REMEDIES[code];
    if (!remedy) throw error;
    return outcome(false, { code, remedy }, `${code}\n  ${remedy}`);
  }
}

const machinesOf = (): string[] => [
  fleet.manager.id,
  ...fleet.workers.map(({ id }) => id),
];

const defaults = (): WorkloadServices => ({
  root: workloadRoot(process.env, homedir()),
  machines: machinesOf(),
  now: () => new Date(),
  transport: async () =>
    collectorTransport(await bundleCollector(), hostId(hostname())),
  hub: async () => (await hubAccess(hubUrl(fleet))).request,
  run: runCommand,
  benchmark: {
    fetch: (url, init) => fetch(url, init),
    now: () => performance.now(),
    sleep: (ms) => Bun.sleep(ms),
  },
  key: process.env['HOMELAB_BENCHMARK_KEY'],
  platform: currentPlatform(),
  release: release(),
  project: projectDirectory(),
});

export function registerWorkload(
  program: Command,
  complete: (outcome: CommandOutcome) => void,
  services: () => WorkloadServices = defaults
): void {
  program
    .command(commandNames('workload').name)
    .description(
      'Report what the coding agents of the fleet did and what serving them locally would take. Reads local histories; calls no model'
    )
    .option(
      '--window <length>',
      'What to report on: 24h, 7d, 30d, 90d or lifetime (default: 30d)'
    )
    .option(
      '--until <instant>',
      'End the window there, not at the last ingestion'
    )
    .option('--discover', 'List what each machine has, reading none of it')
    .option(
      '--ingest',
      'Take in what is new on every machine; with --window also report'
    )
    .option(
      '--node <id>',
      'Only this machine, for --discover and --ingest; repeatable',
      (value: string, previous: string[]) => [...previous, value],
      []
    )
    .option(
      '--retain-days <days>',
      'Drop older facts at --ingest (default: 730)'
    )
    .option('--export [format]', 'Write only json, csv or benchmark')
    .option('--capacity', 'Print only what local inference would take')
    .option('--doctor', 'Check the store, the last ingestions and the sources')
    .option(
      '--schedule [action]',
      'Daily ingestion here: enable, disable or status'
    )
    .option('--apply', 'Change the schedule; requires --yes')
    .option('--yes', 'Confirm an explicitly requested --apply')
    .option(
      '--out <directory>',
      'Where to write, instead of the profiler’s own'
    )
    .option(
      '--assumptions <file>',
      'Prices, hardware, models and benchmarks (JSON)'
    )
    .option('--anonymous', 'Number the machines and projects of a report')
    .option(
      '--benchmark [url]',
      'Send an exported benchmark to this OpenAI-compatible API'
    )
    .option('--model <name>', 'The model the endpoint serves')
    .option('--profile <file>', 'The benchmark to send (default: normal)')
    .option('--concurrency <count>', 'The most requests at once; required')
    .option('--rate <count>', 'The most requests begun in a minute; required')
    .option('--requests <count>', 'The most requests to send')
    .option(
      '--context <tokens>',
      'Skip requests longer than the endpoint takes'
    )
    .option('--hardware <name>', 'What the endpoint runs on, for the result')
    .option('--precision <name>', 'The precision it runs at, for the result')
    .option('--allow-external', 'Allow an endpoint outside this network')
    .action(async (_options: unknown, command: Command) => {
      const options = command.optsWithGlobals<WorkloadOptions>();
      complete(await workload(options, services()));
    });
}
