import type { Command } from 'commander';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { FleetDefinition } from '../definition';
import { FleetUsageError } from '../errors';
import { fleet, secret } from '../fleet-config';
import { tailscalePins, ubuntuRelease } from '../platform/ubuntu-release';
import {
  DEFAULT_MODEL_RECIPE,
  DEFAULT_RENTAL_DISK_GIB,
  DEFAULT_RENTAL_HOURS,
} from '../rental/catalog';
import {
  compareOffers,
  createRental,
  extendRental,
  reconcileRentals,
  rentalStatus,
  teardownRental,
  type RentalLifecycleServices,
} from '../rental/lifecycle';
import { createProvider } from '../rental/providers';
import {
  buildExperimentDecisionReport,
  renderExperimentMarkdown,
  type EngineeringOutcomeMetrics,
  type ExperimentEvidence,
  type ProductionInferenceMetrics,
} from '../rental/report';
import { rentalCloudInit } from '../rental/seed';
import {
  CUDA_ENGINES,
  GPU_PROFILE_IDS,
  RENTAL_PROVIDERS,
  isRentalProvider,
  type CudaEngineChoice,
  type GpuProfileId,
  type ProviderSelection,
  type RentalLease,
  type RentalProvider,
  type RentalProviderId,
} from '../rental/types';
import { runCommand } from '../runner';
import type { SecretsProvider } from '../secrets';
import { changeRentals, readRentalState } from '../state/rentals';
import { stateContext } from '../state/sync';
import { changeWorkers } from '../state/workers';
import { loginServer } from '../tailnet-control';
import type { Runner } from '../types';
import { generateHostKey } from '../worker-seed';
import {
  loadAssumptions,
  type BenchmarkResult,
  type EvaluationResult,
} from '../workload/assumptions';
import { workloadRoot } from '../workload/store';
import type { CommandOutcome } from './contracts';

export interface RentOptions {
  compare?: boolean;
  create?: boolean;
  status?: boolean;
  extend?: boolean;
  teardown?: boolean;
  reconcile?: boolean;
  report?: boolean;
  id?: string;
  provider?: string;
  gpu?: string;
  region?: string;
  hours?: string;
  maxBudget?: string;
  disk?: string;
  model?: string;
  engine?: string;
  recordFile?: string;
  publicKey?: string;
  requireVm?: boolean;
  approve?: string;
  evidence?: string;
  out?: string;
  assumptions?: string[];
  apply?: boolean;
  yes?: boolean;
}

export interface RentCliServices {
  definition: () => FleetDefinition;
  secret: SecretsProvider;
  run: Runner;
  now: () => Date;
  workloadDir: string;
  home: string;
  lifecycle?: RentalLifecycleServices;
}

const PROVIDER_SECRETS: Record<
  RentalProviderId,
  'rental-tensordock-api-key' | 'rental-runpod-api-key' | 'rental-vast-api-key'
> = {
  tensordock: 'rental-tensordock-api-key',
  runpod: 'rental-runpod-api-key',
  vast: 'rental-vast-api-key',
};

function parseProviderSelection(raw?: string): ProviderSelection {
  const value = raw ?? 'auto';
  if (value === 'auto' || isRentalProvider(value)) return value;
  throw new FleetUsageError(
    `--provider must be auto, ${RENTAL_PROVIDERS.join(', ')}.`
  );
}

function parseGpu(raw?: string): GpuProfileId {
  const value = raw ?? 'rtx-5090';
  if ((GPU_PROFILE_IDS as readonly string[]).includes(value))
    return value as GpuProfileId;
  throw new FleetUsageError(
    `--gpu must be one of ${GPU_PROFILE_IDS.join(', ')}.`
  );
}

function parseEngine(raw?: string): CudaEngineChoice {
  const value = raw ?? 'auto';
  if ((CUDA_ENGINES as readonly string[]).includes(value))
    return value as CudaEngineChoice;
  throw new FleetUsageError(
    `--engine must be one of ${CUDA_ENGINES.join(', ')}.`
  );
}

function positiveNumber(
  raw: string | undefined,
  flag: string,
  fallback?: number
): number | undefined {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0)
    throw new FleetUsageError(`--${flag} must be a positive number.`);
  return value;
}

function ok(
  data: Record<string, unknown>,
  text: string,
  exitCode = 0
): CommandOutcome {
  return { exitCode, data, text };
}

async function resolveProviders(
  secrets: SecretsProvider
): Promise<Partial<Record<RentalProviderId, RentalProvider>>> {
  const found: Partial<Record<RentalProviderId, RentalProvider>> = {};
  for (const id of RENTAL_PROVIDERS) {
    const key = await secrets(PROVIDER_SECRETS[id]);
    if (key) found[id] = createProvider(id, key);
  }
  return found;
}

async function buildLifecycle(
  services: RentCliServices
): Promise<RentalLifecycleServices> {
  if (services.lifecycle) return services.lifecycle;
  const def = services.definition();
  const providers = await resolveProviders(services.secret);
  const managerDns = def.manager.network.tailscaleName;
  const tailnetDomain = managerDns.includes('.')
    ? managerDns.slice(managerDns.indexOf('.') + 1)
    : 'tailnet.ts.net';
  const workerUser = def.workers[0]?.network?.user ?? 'dev';

  return {
    providers,
    readLeases: () => readRentalState().leases,
    saveLeases: async (mutate) =>
      (await changeRentals(stateContext(services.run), mutate)).leases,
    now: services.now,
    tailnetDomain,
    workerUser,
    pinHostKey: async (id, key) => {
      const at = services.now().toISOString();
      await changeWorkers(stateContext(services.run), (current) => {
        const {
          hostKey: _old,
          hostKeyPinnedAt: _at,
          ...rest
        } = current[id] ?? {};
        return {
          [id]: key ? { ...rest, hostKey: key, hostKeyPinnedAt: at } : rest,
        };
      });
    },
    buildSeed: async ({ id, tailnetName, user, expiresAt, sshPublicKey }) => {
      const release = ubuntuRelease(def.ubuntu.release);
      if (!release)
        throw new FleetUsageError(
          'fleet.json names an Ubuntu release the support matrix does not list.'
        );
      const authKey = await services.secret('tailnet-auth-key');
      if (!authKey)
        throw new FleetUsageError(
          'No tailnet-auth-key secret is available to join the ephemeral GPU node to the tailnet.'
        );
      const hostKey = await generateHostKey(id, services.run);
      const userData = await rentalCloudInit({
        worker: {
          id,
          os: 'linux',
          network: {
            tailscaleName: tailnetName,
            user,
            sshPort: 22,
            t3Port: 3773,
          },
          labels: { role: 'ephemeral-gpu' },
        },
        managerKey: sshPublicKey,
        authKey,
        hostKey,
        tailscale: tailscalePins(release),
        codename: release.codename,
        expiresAt,
        ...(loginServer(def.tailnet)
          ? { loginServer: loginServer(def.tailnet)! }
          : {}),
      });
      const publicKey = hostKey.public.split(' ').slice(0, 2).join(' ');
      return { userData, hostKey: publicKey };
    },
    preserveTelemetry: async (lease) => {
      const savedAt = services.now().toISOString();
      const evidence = collectEvidence(lease, services, undefined);
      const report = buildExperimentDecisionReport(
        evidence,
        loadAssumptions([])
      );
      const dir = join(services.workloadDir, 'experiments', lease.id);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const reportPath = join(dir, 'decision-report.md');
      writeFileSync(reportPath, renderExperimentMarkdown(report), {
        mode: 0o600,
      });
      writeFileSync(
        join(dir, 'decision-report.json'),
        `${JSON.stringify(report, null, 2)}\n`,
        { mode: 0o600 }
      );
      return { savedAt, reportPath };
    },
  };
}

function emptyProduction(): ProductionInferenceMetrics {
  return {
    inputTokensPerSecond: null,
    outputTokensPerSecond: null,
    aggregateThroughputTokensPerSecond: null,
    perAgentThroughputTokensPerSecond: null,
    ttftMedianSeconds: null,
    ttftP95Seconds: null,
    interTokenMedianMs: null,
    interTokenP95Ms: null,
    endToEndLatencyP95Seconds: null,
    queueDepthMax: null,
    queueWaitP95Seconds: null,
    maxConcurrentRequests: null,
    maxConcurrentSessions: null,
    promptProcessingTokensPerSecond: null,
    prefixCacheHitRate: null,
    kvCacheUtilizationMax: null,
    kvCacheEvictions: null,
    contextLengths: { p50: null, p95: null, max: null },
    gpuTelemetry: {
      utilizationPercent: null,
      vramTotalGiB: null,
      vramUsedGiB: null,
      vramWeightsGiB: null,
      vramKvCacheGiB: null,
      powerWatts: null,
      temperatureC: null,
      hostSwapMiB: null,
      strictGpuResidentVerified: false,
    },
    requestFailures: 0,
    oomErrors: 0,
    totalRequests: 0,
  };
}

function emptyEngineering(): EngineeringOutcomeMetrics {
  return {
    tasksAttempted: 0,
    completedIndependently: 0,
    completedAfterRetries: 0,
    requiredCloudAssistance: 0,
    incorrectOrIncomplete: 0,
    introducedRegressions: 0,
    failedSpecifications: 0,
    ciPassRate: null,
    toolCallSuccessRate: null,
    totalRetries: 0,
    cloudEscalationRate: null,
    cloudComparisonBaselineSuccessRate: null,
  };
}

function collectRuns(workloadDir: string): {
  benchmarks: BenchmarkResult[];
  evaluations: EvaluationResult[];
} {
  const runsDir = join(workloadDir, 'runs');
  const benchmarks: BenchmarkResult[] = [];
  const evaluations: EvaluationResult[] = [];
  if (!existsSync(runsDir)) return { benchmarks, evaluations };
  for (const name of readdirSync(runsDir)
    .filter((f) => f.endsWith('.json'))
    .sort()) {
    try {
      const parsed = JSON.parse(readFileSync(join(runsDir, name), 'utf8')) as {
        benchmarks?: BenchmarkResult[];
        evaluations?: EvaluationResult[];
      };
      if (Array.isArray(parsed.benchmarks))
        benchmarks.push(...parsed.benchmarks);
      if (Array.isArray(parsed.evaluations))
        evaluations.push(...parsed.evaluations);
    } catch {
      continue;
    }
  }
  return { benchmarks, evaluations };
}

function collectEvidence(
  lease: RentalLease,
  services: RentCliServices,
  evidencePath: string | undefined
): ExperimentEvidence {
  const nowIso = services.now().toISOString();
  const endMs = lease.terminatedAt
    ? Date.parse(lease.terminatedAt)
    : Date.parse(nowIso);
  const gpuHoursElapsed = Math.max(
    0,
    (endMs - Date.parse(lease.createdAt)) / 3_600_000
  );
  const runs = collectRuns(services.workloadDir);
  if (evidencePath) {
    const file = resolve(evidencePath);
    const parsed = JSON.parse(
      readFileSync(file, 'utf8')
    ) as Partial<ExperimentEvidence>;
    return {
      lease,
      generatedAt: nowIso,
      gpuHoursElapsed: parsed.gpuHoursElapsed ?? gpuHoursElapsed,
      production: { ...emptyProduction(), ...(parsed.production ?? {}) },
      engineering: { ...emptyEngineering(), ...(parsed.engineering ?? {}) },
      benchmarks: [...runs.benchmarks, ...(parsed.benchmarks ?? [])],
      evaluations: [...runs.evaluations, ...(parsed.evaluations ?? [])],
      ...(parsed.hostEnvironmentNote
        ? { hostEnvironmentNote: parsed.hostEnvironmentNote }
        : {}),
    };
  }
  return {
    lease,
    generatedAt: nowIso,
    gpuHoursElapsed,
    production: emptyProduction(),
    engineering: emptyEngineering(),
    benchmarks: runs.benchmarks,
    evaluations: runs.evaluations,
  };
}

const ACTIONS = [
  'compare',
  'create',
  'status',
  'extend',
  'teardown',
  'reconcile',
  'report',
] as const;

type RentalDefaults = NonNullable<
  ReturnType<RentCliServices['definition']>['rentals']
>;

function resolveRentalParams(options: RentOptions, defaults: RentalDefaults) {
  const region = options.region ?? defaults.region;
  const maxBudgetUsd = positiveNumber(
    options.maxBudget,
    'max-budget',
    defaults.maxBudgetUsd
  );
  return {
    provider: parseProviderSelection(options.provider ?? defaults.provider),
    gpu: parseGpu(options.gpu ?? defaults.gpu),
    ...(region ? { region } : {}),
    hours: positiveNumber(
      options.hours,
      'hours',
      defaults.hours ?? DEFAULT_RENTAL_HOURS
    )!,
    diskGiB: Math.round(
      positiveNumber(
        options.disk,
        'disk',
        defaults.diskGiB ?? DEFAULT_RENTAL_DISK_GIB
      )!
    ),
    ...(maxBudgetUsd !== undefined ? { maxBudgetUsd } : {}),
    ...(options.requireVm ? { requireVm: true } : {}),
  };
}

function readSshPublicKey(options: RentOptions, home: string): string {
  const keyFile = options.publicKey ?? join(home, '.ssh/id_ed25519.pub');
  if (options.apply && options.yes) return readFileSync(keyFile, 'utf8').trim();
  return existsSync(keyFile)
    ? readFileSync(keyFile, 'utf8').trim()
    : 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIpreviewplaceholderkeyonly';
}

function formatCreateLines(
  result: Awaited<ReturnType<typeof createRental>>
): string[] {
  const { plan } = result;
  if (result.applied)
    return [
      `Provisioned ${result.lease!.id} (${plan.offer.provider} ${plan.hardwareName}, ${plan.offer.region}).`,
      `Instance ID: ${result.lease!.providerInstanceId}`,
      `Estimated ${plan.cost.requestedHours}h cost: $${plan.cost.estimatedTotalUsd.toFixed(2)} (max budget $${result.lease!.maxBudgetUsd.toFixed(2)}, expires ${result.lease!.expiresAt}).`,
      `Next: homelab converge --node ${result.lease!.id}`,
    ];
  if (result.idempotent)
    return [
      `Rental ${result.lease!.id} is already ${result.lease!.status} (${result.lease!.providerInstanceId}). No duplicate instance created.`,
    ];
  const suggestedBudget =
    plan.cost.maxBudgetUsd ?? Math.ceil(plan.cost.estimatedTotalUsd * 1.15);
  return [
    `PREVIEW ONLY — no cloud charges incurred (approval hash ${plan.approvalHash}).`,
    `Worker ID: ${plan.id} | GPU: ${plan.hardwareName} (${plan.offer.provider}, ${plan.offer.region}, ${plan.offer.virtualization})`,
    `Model: ${plan.model} (${plan.weightsGiB} GiB weights, ~${plan.kvHeadroomGiB} GiB KV headroom, engine=${plan.engine})`,
    `Hourly rate: $${plan.cost.hourlyTotalUsd.toFixed(3)}/hr ($${plan.cost.hourlyComputeUsd.toFixed(3)} compute + $${plan.cost.hourlyStorageUsd.toFixed(4)} storage)`,
    `Estimated cost: ${plan.cost.requestedHours}h = $${plan.cost.estimatedTotalUsd.toFixed(2)} | 48h = $${plan.cost.estimated48hUsd.toFixed(2)} | 72h = $${plan.cost.estimated72hUsd.toFixed(2)}`,
    `To approve and begin billing: homelab rent --create --id ${plan.id} --provider ${plan.offer.provider} --gpu ${plan.gpu} --hours ${plan.cost.requestedHours} --max-budget ${suggestedBudget} --approve ${plan.approvalHash} --apply --yes`,
  ];
}

function rentList(
  lifecycle: Awaited<ReturnType<typeof buildLifecycle>>
): CommandOutcome {
  const leases = Object.values(lifecycle.readLeases())
    .map((lease) => ({
      ...lease,
      providerSupported: isRentalProvider(lease.provider),
    }))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const lines = leases.length
    ? leases.map(
        (l) =>
          `${l.id}  ${l.status.padEnd(12)}  ${l.provider}/${l.hardwareName}  $${l.actualSpendUsd.toFixed(2)}/$${l.maxBudgetUsd.toFixed(2)}  recorded deadline ${l.expiresAt}${l.providerSupported ? '' : ' (unsupported provider, unverified)'}`
      )
    : ['No cloud GPU rentals recorded.'];
  return ok({ version: 1, command: 'rent', leases }, lines.join('\n'));
}

async function rentCompare(
  options: RentOptions,
  defaults: RentalDefaults,
  lifecycle: Awaited<ReturnType<typeof buildLifecycle>>
): Promise<CommandOutcome> {
  const params = resolveRentalParams(options, defaults);
  const result = await compareOffers(params, lifecycle);
  const lines = [
    `Dedicated on-demand ${result.hardwareName} offers (${params.hours}h estimate):`,
    ...result.offers.map(
      ({ offer, cost, recommended }) =>
        `${recommended ? '* ' : '  '}${offer.provider.padEnd(10)} ${offer.virtualization.padEnd(9)} ${offer.region.padEnd(12)} $${cost.hourlyTotalUsd.toFixed(3)}/hr  48h=$${cost.estimated48hUsd.toFixed(2)}  72h=$${cost.estimated72hUsd.toFixed(2)}  rel=${Math.round(offer.reliabilityScore * 100)}%`
    ),
    ...(!result.offers.length ? ['  No matching offers found.'] : []),
  ];
  return ok(
    { version: 1, command: 'rent', action: 'compare', ...result },
    lines.join('\n')
  );
}

async function rentCreate(
  options: RentOptions,
  defaults: RentalDefaults,
  services: RentCliServices,
  lifecycle: Awaited<ReturnType<typeof buildLifecycle>>
): Promise<CommandOutcome> {
  if (!options.id)
    throw new FleetUsageError('--create requires --id <worker-id>.');
  const params = resolveRentalParams(options, defaults);
  const recordFile = options.recordFile ?? defaults.recordFile;
  const result = await createRental(
    {
      id: options.id,
      ...params,
      model: options.model ?? defaults.model ?? DEFAULT_MODEL_RECIPE,
      engine: parseEngine(options.engine ?? defaults.engine),
      sshPublicKey: readSshPublicKey(options, services.home),
      ...(recordFile ? { recordFile } : {}),
      apply: options.apply === true,
      yes: options.yes === true,
      ...(options.approve ? { approve: options.approve } : {}),
    },
    lifecycle
  );
  return ok(
    { version: 1, command: 'rent', action: 'create', ...result },
    formatCreateLines(result).join('\n')
  );
}

async function rentStatus(
  options: RentOptions,
  lifecycle: Awaited<ReturnType<typeof buildLifecycle>>
): Promise<CommandOutcome> {
  if (!options.id)
    throw new FleetUsageError('--status requires --id <worker-id>.');
  const result = await rentalStatus(options.id, lifecycle);
  const remedy = result.providerSupported
    ? `Run homelab rent --teardown --id ${result.lease.id} --apply --yes.`
    : 'Check billing and terminate directly with the provider.';
  const lines = [
    `${result.lease.id} (${result.lease.provider} ${result.lease.hardwareName}): ${result.liveStatus}`,
    ...(!result.providerChecked
      ? [
          `Recorded status ${result.lease.status}. ${result.providerSupported ? 'Provider not checked.' : 'Unsupported provider. Verify status and billing directly.'}`,
        ]
      : []),
    `Spend: $${result.actualSpendUsd.toFixed(2)} accrued / $${result.projectedTotalUsd.toFixed(2)} projected / $${result.lease.maxBudgetUsd.toFixed(2)} max budget (${Math.round(result.budgetUtilization * 100)}%)`,
    `Recorded deadline ${result.lease.expiresAt} (${result.remainingMinutes} minutes remaining). Provider deadline ${result.providerExpiresAt ?? 'unverified'}.`,
    ...(result.expired
      ? [`WARNING: Recorded deadline reached. ${remedy}`]
      : []),
    ...(result.overBudget
      ? [`WARNING: Rental has reached its budget limit. ${remedy}`]
      : []),
  ];
  return ok(
    { version: 1, command: 'rent', action: 'status', ...result },
    lines.join('\n'),
    result.expired || result.overBudget ? 1 : 0
  );
}

async function rentExtend(
  options: RentOptions,
  lifecycle: Awaited<ReturnType<typeof buildLifecycle>>
): Promise<CommandOutcome> {
  if (!options.id)
    throw new FleetUsageError('--extend requires --id <worker-id>.');
  const hours = positiveNumber(options.hours, 'hours');
  if (hours === undefined)
    throw new FleetUsageError('--extend requires --hours <additional-hours>.');
  const maxBudgetUsd = positiveNumber(options.maxBudget, 'max-budget');
  const result = await extendRental(
    {
      id: options.id,
      additionalHours: hours,
      ...(maxBudgetUsd !== undefined ? { maxBudgetUsd } : {}),
      apply: options.apply === true,
      yes: options.yes === true,
    },
    lifecycle
  );
  const text = result.applied
    ? `Extended ${result.lease.id} by ${result.additionalHours}h to ${result.newExpiresAt} (projected total $${result.estimatedTotalUsd.toFixed(2)} / $${result.maxBudgetUsd.toFixed(2)} max budget).`
    : `Planned extension for ${result.lease.id}: +${result.additionalHours}h to ${result.newExpiresAt}, projected total $${result.estimatedTotalUsd.toFixed(2)} / $${result.maxBudgetUsd.toFixed(2)} max budget. Run with --apply --yes to apply.`;
  return ok({ version: 1, command: 'rent', action: 'extend', ...result }, text);
}

async function rentTeardown(
  options: RentOptions,
  lifecycle: Awaited<ReturnType<typeof buildLifecycle>>
): Promise<CommandOutcome> {
  if (!options.id)
    throw new FleetUsageError('--teardown requires --id <worker-id>.');
  const result = await teardownRental(
    {
      id: options.id,
      reason: 'operator-teardown',
      apply: options.apply === true,
      yes: options.yes === true,
    },
    lifecycle
  );
  const text = result.alreadyTerminated
    ? `${result.lease.id} is already terminated and verified released at ${result.lease.billingVerifiedReleasedAt}.`
    : result.applied
      ? `Terminated ${result.lease.id} (${result.lease.providerInstanceId}). Billing release verified: ${result.verification?.released ? 'yes' : 'NO'}. Final spend: $${result.lease.actualSpendUsd.toFixed(2)}.`
      : `Planned teardown for ${result.lease.id}: preserve telemetry, terminate ${result.lease.provider} ${result.lease.providerInstanceId}, verify zero billable resources remain, and remove worker record. Run with --apply --yes to apply.`;
  return ok(
    { version: 1, command: 'rent', action: 'teardown', ...result },
    text,
    result.applied && !result.terminated ? 1 : 0
  );
}

async function rentReconcile(
  options: RentOptions,
  lifecycle: Awaited<ReturnType<typeof buildLifecycle>>
): Promise<CommandOutcome> {
  const items = await reconcileRentals(
    { apply: options.apply === true, yes: options.yes === true },
    lifecycle
  );
  const lines = items.length
    ? items.map(
        (item) =>
          `${item.id}: ${item.reason} -> ${item.action} (${item.detail})`
      )
    : ['No active rentals to reconcile.'];
  return ok(
    { version: 1, command: 'rent', action: 'reconcile', items },
    lines.join('\n'),
    items.some((item) => item.action === 'failed') ? 1 : 0
  );
}

function rentReport(
  options: RentOptions,
  services: RentCliServices,
  lifecycle: Awaited<ReturnType<typeof buildLifecycle>>
): CommandOutcome {
  if (!options.id)
    throw new FleetUsageError('--report requires --id <worker-id>.');
  const lease = lifecycle.readLeases()[options.id];
  if (!lease)
    throw new FleetUsageError(
      `No rental lease found for worker ${options.id}.`
    );
  const assumptions = loadAssumptions(options.assumptions ?? []);
  const evidence = collectEvidence(lease, services, options.evidence);
  const report = buildExperimentDecisionReport(evidence, assumptions);
  const markdown = renderExperimentMarkdown(report);
  const outDir = resolve(
    options.out ?? join(services.workloadDir, 'experiments', lease.id)
  );
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const mdPath = join(outDir, 'decision-report.md');
  const jsonPath = join(outDir, 'decision-report.json');
  writeFileSync(mdPath, markdown, { mode: 0o600 });
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, {
    mode: 0o600,
  });
  return ok(
    {
      version: 1,
      command: 'rent',
      action: 'report',
      report,
      files: [mdPath, jsonPath],
    },
    markdown
  );
}

export async function rent(
  options: RentOptions,
  services: RentCliServices
): Promise<CommandOutcome> {
  const chosen = ACTIONS.filter((name) => options[name] === true);
  if (chosen.length > 1)
    throw new FleetUsageError(
      `Choose at most one of ${ACTIONS.map((a) => `--${a}`).join(', ')}.`
    );
  const [action] = chosen;
  const defaults = services.definition().rentals ?? {};
  const lifecycle = await buildLifecycle(services);

  switch (action) {
    case undefined:
      return rentList(lifecycle);
    case 'compare':
      return rentCompare(options, defaults, lifecycle);
    case 'create':
      return rentCreate(options, defaults, services, lifecycle);
    case 'status':
      return rentStatus(options, lifecycle);
    case 'extend':
      return rentExtend(options, lifecycle);
    case 'teardown':
      return rentTeardown(options, lifecycle);
    case 'reconcile':
      return rentReconcile(options, lifecycle);
    default:
      return rentReport(options, services, lifecycle);
  }
}

const defaults = (): RentCliServices => ({
  definition: () => fleet,
  secret,
  run: runCommand,
  now: () => new Date(),
  workloadDir: workloadRoot(process.env, homedir()),
  home: homedir(),
});

export function registerRent(
  program: Command,
  complete: (outcome: CommandOutcome) => void,
  services: () => RentCliServices = defaults
): void {
  program
    .command('rent')
    .description(
      'Compare, provision, monitor, extend, report on and tear down ephemeral cloud GPU nodes with strict cost and residency safeguards'
    )
    .option(
      '--compare',
      'Compare live dedicated on-demand GPU offers across configured providers (read-only)'
    )
    .option(
      '--create',
      'Preview or (with --apply --yes --max-budget) provision a dedicated cloud GPU node'
    )
    .option(
      '--status',
      'Show the recorded deadline, estimated spend and available provider verification for one rental (--id)'
    )
    .option(
      '--extend',
      'Preview or (with --apply --yes) extend a rental by --hours within --max-budget'
    )
    .option(
      '--teardown',
      'Preview or (with --apply --yes) preserve telemetry, terminate billing resources and verify release'
    )
    .option(
      '--reconcile',
      'Check all active rentals against expiration and budget limits; tear down expired/over-budget ones with --apply --yes'
    )
    .option(
      '--report',
      'Generate or update the hardware purchasing decision report for one rental (--id)'
    )
    .option('--id <name>', 'Lowercase worker ID of the cloud GPU rental')
    .option('--provider <name>', 'auto, tensordock, runpod or vast')
    .option('--gpu <profile>', 'rtx-5090 or rtx-pro-6000-workstation')
    .option('--region <name>', 'Preferred provider region filter')
    .option('--hours <count>', 'Rental or extension duration in hours')
    .option('--max-budget <usd>', 'Hard maximum USD spend cap')
    .option('--disk <gib>', 'Disk allocation in GiB (default: 100)')
    .option(
      '--model <recipe>',
      'Verified model recipe (default: Muse-Glimmer-1.5-30B-NVFP4)'
    )
    .option('--engine <name>', 'auto, vllm, sglang, tensorrt-llm or llama.cpp')
    .option(
      '--record-file <path>',
      'Worker records JSON path for fleet.json workerRecords'
    )
    .option('--public-key <path>', 'Manager SSH public key path')
    .option('--require-vm', 'Restrict offers to full KVM Ubuntu VMs only')
    .option(
      '--approve <hash>',
      'Require preview plan hash to match before incurring charges'
    )
    .option('--evidence <file>', 'JSON experiment telemetry input for --report')
    .option('--out <directory>', 'Directory for --report outputs')
    .option(
      '--assumptions <file>',
      'Additional workload assumptions JSON file; repeatable',
      (value: string, previous: string[]) => [...previous, value],
      []
    )
    .option(
      '--apply',
      'Authorize a billable or mutating action; requires --yes'
    )
    .option('--yes', 'Confirm an explicitly requested --apply operation')
    .action(async (_options: unknown, command: Command) => {
      complete(await rent(command.optsWithGlobals<RentOptions>(), services()));
    });
}
