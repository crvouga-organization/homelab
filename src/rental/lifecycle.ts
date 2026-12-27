import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import writeFileAtomic from 'write-file-atomic';
import { FleetUsageError } from '../errors';
import { parseRecords, type WorkerRecord } from '../worker-records';
import {
  accruedSpendUsd,
  DEFAULT_MODEL_RECIPE,
  DEFAULT_RENTAL_DISK_GIB,
  DEFAULT_RENTAL_HOURS,
  estimateCost,
  gpuProfile,
  modelRecipe,
  rankOffers,
  verifyModelFitsGpu,
} from './catalog';
import { isRentalProvider } from './types';
import type {
  CostEstimate,
  CudaEngineChoice,
  GpuOffer,
  GpuProfileId,
  ProviderSelection,
  ReleaseVerification,
  RentalLease,
  RentalProvider,
  RentalProviderId,
} from './types';

/** Core idempotent lifecycle operations for ephemeral cloud GPU rentals:
 * offer comparison, cost-gated creation with orphan cleanup, live status,
 * budget-checked extension, telemetry-preserving teardown with billing-release
 * verification, and automatic expiration/budget reconciliation.
 */

export interface RentalLifecycleServices {
  providers: Partial<Record<RentalProviderId, RentalProvider>>;
  readLeases: () => Record<string, RentalLease>;
  saveLeases: (
    mutate: (
      current: Record<string, RentalLease>
    ) => Record<string, RentalLease>
  ) => Promise<Record<string, RentalLease>>;
  now: () => Date;
  /** Builds cloud-init user data + pre-pinned SSH host key for the worker. */
  buildSeed: (input: {
    id: string;
    tailnetName: string;
    user: string;
    expiresAt: string;
    sshPublicKey: string;
  }) => Promise<{ userData: string; hostKey: string }>;
  /** Pins or forgets the worker's host key in fleet state. */
  pinHostKey: (id: string, hostKey: string | null) => Promise<void>;
  /** Preserves experiment telemetry and decision report prior to teardown. */
  preserveTelemetry?: (lease: RentalLease) => Promise<{
    savedAt: string;
    reportPath?: string;
  }>;
  /** Default tailnet domain suffix used for new ephemeral worker DNS names. */
  tailnetDomain: string;
  /** Non-root Linux login name configured on the rented Ubuntu worker. */
  workerUser: string;
}

export interface CompareRequest {
  provider: ProviderSelection;
  gpu: GpuProfileId;
  region?: string;
  hours?: number;
  diskGiB?: number;
  maxBudgetUsd?: number;
  requireVm?: boolean;
}

export interface ComparedOffer {
  offer: GpuOffer;
  cost: CostEstimate;
  recommended: boolean;
}

export interface CompareResult {
  gpu: GpuProfileId;
  hardwareName: string;
  hours: number;
  offers: ComparedOffer[];
  recommended: ComparedOffer | null;
  providerErrors: { provider: RentalProviderId; message: string }[];
}

export interface CreateRequest {
  id: string;
  provider: ProviderSelection;
  gpu: GpuProfileId;
  region?: string;
  hours: number;
  maxBudgetUsd?: number;
  diskGiB: number;
  model: string;
  engine: CudaEngineChoice;
  sshPublicKey: string;
  recordFile?: string;
  requireVm?: boolean;
  apply: boolean;
  yes: boolean;
  /** Optional confirmation token matching the plan digest. */
  approve?: string;
}

export interface CreatePlan {
  approvalHash: string;
  id: string;
  gpu: GpuProfileId;
  hardwareName: string;
  model: string;
  engine: CudaEngineChoice;
  offer: GpuOffer;
  cost: CostEstimate;
  expiresAt: string;
  weightsGiB: number;
  kvHeadroomGiB: number;
  safeguards: string[];
}

export interface CreateResult {
  applied: boolean;
  idempotent?: boolean;
  plan: CreatePlan;
  lease?: RentalLease;
  orphanCleanup?: ReleaseVerification;
}

export interface LiveStatusResult {
  lease: RentalLease;
  providerSupported: boolean;
  providerChecked: boolean;
  providerExpiresAt: string | null;
  liveStatus: string;
  actualSpendUsd: number;
  projectedTotalUsd: number;
  remainingMinutes: number;
  expired: boolean;
  overBudget: boolean;
  budgetUtilization: number;
}

export interface ExtendResult {
  applied: boolean;
  lease: RentalLease;
  previousExpiresAt: string;
  newExpiresAt: string;
  additionalHours: number;
  estimatedTotalUsd: number;
  maxBudgetUsd: number;
  providerAutoTerminateUpdated: boolean;
}

export interface TeardownResult {
  applied: boolean;
  alreadyTerminated?: boolean;
  lease: RentalLease;
  telemetrySavedAt?: string;
  reportPath?: string;
  terminated: boolean;
  verification?: ReleaseVerification;
  recordRemoved: boolean;
}

export interface ReconcileItem {
  id: string;
  reason: 'expired' | 'over-budget' | 'healthy' | 'unsupported-provider';
  action: 'none' | 'planned-teardown' | 'terminated' | 'failed';
  detail: string;
  verification?: ReleaseVerification;
}

const WORKER_ID = /^[a-z][a-z0-9-]{0,62}$/;

function supportedProvider(id: string): RentalProviderId {
  if (!isRentalProvider(id))
    throw new FleetUsageError(
      `Unsupported rental provider ${id}. Check billing and manage this lease directly with the provider.`
    );
  return id;
}

function selectedProviders(
  selection: ProviderSelection,
  available: Partial<Record<RentalProviderId, RentalProvider>>
): RentalProvider[] {
  if (selection === 'auto') {
    const list = Object.values(available).filter(
      (provider): provider is RentalProvider => provider !== undefined
    );
    if (!list.length)
      throw new FleetUsageError(
        'No rental provider credentials are configured. Provide rental-tensordock-api-key, rental-runpod-api-key, or rental-vast-api-key through the secrets provider.'
      );
    return list;
  }
  const chosen = available[selection];
  if (!chosen)
    throw new FleetUsageError(
      `Provider ${selection} has no API credential in the secrets provider (rental-${selection}-api-key).`
    );
  return [chosen];
}

export async function compareOffers(
  request: CompareRequest,
  services: Pick<RentalLifecycleServices, 'providers'>
): Promise<CompareResult> {
  const profile = gpuProfile(request.gpu);
  if (!profile)
    throw new FleetUsageError(
      `Unsupported GPU profile ${request.gpu}. Expected rtx-5090 or rtx-pro-6000-workstation.`
    );
  const hours = request.hours ?? DEFAULT_RENTAL_HOURS;
  const diskGiB = request.diskGiB ?? DEFAULT_RENTAL_DISK_GIB;
  const providers = selectedProviders(request.provider, services.providers);
  const providerErrors: { provider: RentalProviderId; message: string }[] = [];
  const rawOffers: GpuOffer[] = [];

  await Promise.all(
    providers.map(async (provider) => {
      try {
        const found = await provider.searchOffers({
          gpu: request.gpu,
          ...(request.region ? { region: request.region } : {}),
          diskGiB,
          ...(request.requireVm ? { requireVm: true } : {}),
        });
        rawOffers.push(...found);
      } catch (error) {
        providerErrors.push({
          provider: provider.id,
          message:
            error instanceof Error ? error.message : `${provider.id} failed`,
        });
      }
    })
  );

  const ranked = rankOffers(rawOffers);
  const offers: ComparedOffer[] = ranked.map((offer, index) => ({
    offer,
    cost: estimateCost(offer, hours, request.maxBudgetUsd ?? null),
    recommended: index === 0,
  }));
  return {
    gpu: request.gpu,
    hardwareName: profile.hardwareName,
    hours,
    offers,
    recommended: offers[0] ?? null,
    providerErrors,
  };
}

function approvalDigest(plan: Omit<CreatePlan, 'approvalHash'>): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        id: plan.id,
        provider: plan.offer.provider,
        offerId: plan.offer.offerId,
        gpu: plan.gpu,
        hours: plan.cost.requestedHours,
        hourlyTotalUsd: plan.cost.hourlyTotalUsd,
        estimatedTotalUsd: plan.cost.estimatedTotalUsd,
        maxBudgetUsd: plan.cost.maxBudgetUsd,
        model: plan.model,
        engine: plan.engine,
      })
    )
    .digest('hex')
    .slice(0, 16);
}

function validateCreateRequest(request: CreateRequest) {
  if (!WORKER_ID.test(request.id))
    throw new FleetUsageError(
      '--id must be a lowercase worker identifier (letters, digits, hyphens).'
    );
  if (
    !Number.isFinite(request.hours) ||
    request.hours < 1 ||
    request.hours > 336
  )
    throw new FleetUsageError('--hours must be between 1 and 336.');

  const profile = gpuProfile(request.gpu);
  if (!profile)
    throw new FleetUsageError(`Unsupported GPU profile ${request.gpu}.`);

  const recipe = modelRecipe(request.model || DEFAULT_MODEL_RECIPE);
  if (!recipe)
    throw new FleetUsageError(
      `Unknown model recipe ${request.model}. Known recipes: Muse-Glimmer-1.5-30B-NVFP4, Qwen4-35B-A3B-FP8.`
    );

  const fit = verifyModelFitsGpu(recipe, profile);
  if (!fit.ok) throw new FleetUsageError(fit.reason!);

  if (
    request.engine !== 'auto' &&
    request.engine !== 'llama.cpp' &&
    !recipe.compatibleEngines.includes(request.engine)
  )
    throw new FleetUsageError(
      `Engine ${request.engine} is not compatible with ${recipe.id}. Compatible engines: ${recipe.compatibleEngines.join(', ')}.`
    );

  return { profile, recipe, fit };
}

function existingLeaseResult(
  existing: RentalLease,
  request: CreateRequest,
  profile: NonNullable<ReturnType<typeof gpuProfile>>,
  fit: ReturnType<typeof verifyModelFitsGpu>
): CreateResult {
  const cost = estimateCost(
    {
      hourlyRateUsd: existing.hourlyRateUsd,
      storageHourlyUsd: existing.storageHourlyUsd,
    },
    request.hours,
    existing.maxBudgetUsd
  );
  const offer: GpuOffer = {
    provider: supportedProvider(existing.provider),
    offerId: existing.offerId,
    gpu: existing.gpu,
    gpuModel: existing.hardwareName,
    vramGiB: profile.vramGiB,
    region: existing.region,
    hourlyRateUsd: existing.hourlyRateUsd,
    storageHourlyUsd: existing.storageHourlyUsd,
    totalHourlyUsd: existing.hourlyRateUsd + existing.storageHourlyUsd,
    virtualization: existing.virtualization,
    dedicated: true,
    preemptible: false,
    reliabilityScore: 1,
    vcpus: 0,
    ramGiB: 0,
    diskGiB: existing.diskGiB,
    networkMbps: null,
    supportsCloudInit: existing.virtualization === 'vm',
    supportsProviderAutoTerminate: existing.supportsProviderAutoTerminate,
    notes: [],
  };
  const core = {
    id: existing.id,
    gpu: existing.gpu,
    hardwareName: existing.hardwareName,
    model: existing.model,
    engine: existing.engine,
    offer,
    cost,
    expiresAt: existing.expiresAt,
    weightsGiB: fit.weightsGiB,
    kvHeadroomGiB: fit.kvHeadroomGiB,
    safeguards: safeguardsFor(offer, existing.maxBudgetUsd),
  };
  return {
    applied: false,
    idempotent: true,
    plan: { ...core, approvalHash: approvalDigest(core) },
    lease: existing,
  };
}

function assertApprovedForBilling(
  request: CreateRequest,
  plan: CreatePlan
): number {
  if (request.maxBudgetUsd === undefined || request.maxBudgetUsd <= 0)
    throw new FleetUsageError(
      'Provisioning a billable cloud GPU requires an explicit --max-budget USD spending cap.'
    );
  if (!plan.cost.withinBudget)
    throw new FleetUsageError(
      `Estimated ${request.hours}h cost ($${plan.cost.estimatedTotalUsd.toFixed(2)}) exceeds --max-budget ($${request.maxBudgetUsd.toFixed(2)}). Refusing to provision.`
    );
  if (request.approve && request.approve !== plan.approvalHash)
    throw new FleetUsageError(
      `--approve ${request.approve} does not match the current offer plan (${plan.approvalHash}). Re-run preview to review updated pricing.`
    );
  return request.maxBudgetUsd;
}

async function provisionAndPersistLease(input: {
  request: CreateRequest;
  plan: CreatePlan;
  maxBudgetUsd: number;
  now: Date;
  services: RentalLifecycleServices;
}): Promise<RentalLease> {
  const { request, plan, maxBudgetUsd, now, services } = input;
  const provider = services.providers[plan.offer.provider]!;
  const tailnetName = `${request.id}.${services.tailnetDomain}`;
  const { userData, hostKey } = await services.buildSeed({
    id: request.id,
    tailnetName,
    user: services.workerUser,
    expiresAt: plan.expiresAt,
    sshPublicKey: request.sshPublicKey,
  });

  const instance = await provider.createInstance({
    id: request.id,
    offer: plan.offer,
    diskGiB: request.diskGiB,
    expiresAt: plan.expiresAt,
    userData,
    sshPublicKey: request.sshPublicKey,
  });

  // Orphan-safety: any post-create failure immediately terminates the provider
  // instance and verifies zero billable resources remain.
  try {
    const lease: RentalLease = {
      id: request.id,
      provider: plan.offer.provider,
      providerInstanceId: instance.instanceId,
      offerId: plan.offer.offerId,
      gpu: request.gpu,
      hardwareName: plan.hardwareName,
      region: plan.offer.region,
      virtualization: plan.offer.virtualization,
      tailnetName,
      sshUser: services.workerUser,
      sshPort: instance.sshPort || 22,
      hostKey,
      diskGiB: request.diskGiB,
      hourlyRateUsd: plan.offer.hourlyRateUsd,
      storageHourlyUsd: plan.offer.storageHourlyUsd,
      maxBudgetUsd,
      createdAt: now.toISOString(),
      expiresAt: plan.expiresAt,
      actualSpendUsd: 0,
      projectedTotalUsd: plan.cost.estimatedTotalUsd,
      status: instance.status === 'running' ? 'active' : 'provisioning',
      model: plan.model,
      engine: request.engine,
      volumeIds: instance.volumeIds,
      ipIds: instance.ipIds,
      supportsProviderAutoTerminate: plan.offer.supportsProviderAutoTerminate,
      ...(request.recordFile ? { recordFile: request.recordFile } : {}),
    };

    await services.pinHostKey(request.id, hostKey);
    if (request.recordFile) {
      upsertWorkerRecord(request.recordFile, leaseToWorkerRecord(lease));
    }
    await services.saveLeases((current) => ({ ...current, [lease.id]: lease }));
    return lease;
  } catch (error) {
    await provider
      .terminateInstance(instance.instanceId, {
        volumeIds: instance.volumeIds,
        ipIds: instance.ipIds,
      })
      .catch(() => null);
    await provider
      .verifyReleased(instance.instanceId, {
        volumeIds: instance.volumeIds,
        ipIds: instance.ipIds,
      })
      .catch(() => null);
    throw error;
  }
}

/** Plans or executes ephemeral GPU provisioning. Without `--apply --yes`,
 * never creates any billable provider resource; returns the exact cost
 * estimate (48h, 72h, and requested duration) and safeguards for approval.
 */
export async function createRental(
  request: CreateRequest,
  services: RentalLifecycleServices
): Promise<CreateResult> {
  const { profile, recipe, fit } = validateCreateRequest(request);

  // Idempotency: an existing active lease with the same ID returns cleanly
  // instead of creating a duplicate billable instance.
  const existing = services.readLeases()[request.id];
  if (
    existing &&
    (existing.status === 'active' || existing.status === 'provisioning')
  ) {
    return existingLeaseResult(existing, request, profile, fit);
  }

  if (existing) supportedProvider(existing.provider);

  const compared = await compareOffers(
    {
      provider: request.provider,
      gpu: request.gpu,
      ...(request.region ? { region: request.region } : {}),
      hours: request.hours,
      diskGiB: request.diskGiB,
      ...(request.maxBudgetUsd !== undefined
        ? { maxBudgetUsd: request.maxBudgetUsd }
        : {}),
      ...(request.requireVm ? { requireVm: true } : {}),
    },
    services
  );
  if (!compared.recommended)
    throw new FleetUsageError(
      `No dedicated on-demand ${profile.hardwareName} offers matched the requested criteria.`
    );

  const chosen = compared.recommended;
  const now = services.now();
  const expiresAt = new Date(
    now.getTime() + request.hours * 3_600_000
  ).toISOString();
  const core: Omit<CreatePlan, 'approvalHash'> = {
    id: request.id,
    gpu: request.gpu,
    hardwareName: profile.hardwareName,
    model: recipe.id,
    engine: request.engine,
    offer: chosen.offer,
    cost: chosen.cost,
    expiresAt,
    weightsGiB: fit.weightsGiB,
    kvHeadroomGiB: fit.kvHeadroomGiB,
    safeguards: safeguardsFor(chosen.offer, request.maxBudgetUsd ?? null),
  };
  const plan: CreatePlan = { ...core, approvalHash: approvalDigest(core) };

  // Preview only: never incur charges without explicit approval.
  if (!request.apply || !request.yes) return { applied: false, plan };

  const maxBudgetUsd = assertApprovedForBilling(request, plan);
  const lease = await provisionAndPersistLease({
    request,
    plan,
    maxBudgetUsd,
    now,
    services,
  });
  return { applied: true, plan, lease };
}

async function resolveLiveLeaseState(
  lease: RentalLease,
  providers: RentalLifecycleServices['providers'],
  nowIso: string
): Promise<{
  liveStatus: string;
  actualSpend: number;
  providerChecked: boolean;
  providerExpiresAt: string | null;
}> {
  const hourlyTotal = lease.hourlyRateUsd + lease.storageHourlyUsd;
  const accrued = accruedSpendUsd(
    hourlyTotal,
    lease.createdAt,
    lease.terminatedAt ?? nowIso
  );
  const provider = isRentalProvider(lease.provider)
    ? providers[lease.provider]
    : undefined;
  if (!provider || lease.status === 'terminated' || lease.status === 'failed')
    return {
      providerChecked: false,
      providerExpiresAt: null,
      liveStatus: 'unknown',
      actualSpend: Math.max(accrued, lease.actualSpendUsd),
    };
  const live = await provider.getInstance(lease.providerInstanceId);
  if (live === null)
    return {
      providerChecked: true,
      providerExpiresAt: null,
      liveStatus: 'terminated',
      actualSpend: accrued,
    };
  return {
    providerChecked: true,
    providerExpiresAt:
      live.expiresAt && Number.isFinite(Date.parse(live.expiresAt))
        ? new Date(live.expiresAt).toISOString()
        : null,
    liveStatus: live.status,
    actualSpend:
      live.actualSpendUsd !== null
        ? Math.max(accrued, live.actualSpendUsd)
        : accrued,
  };
}

function nextLeaseStatus(
  liveStatus: string,
  current: RentalLease['status']
): RentalLease['status'] {
  if (liveStatus === 'terminated') return 'terminated';
  if (liveStatus === 'running') return 'active';
  return current;
}

export async function rentalStatus(
  id: string,
  services: Pick<
    RentalLifecycleServices,
    'providers' | 'readLeases' | 'saveLeases' | 'now'
  >
): Promise<LiveStatusResult> {
  const lease = services.readLeases()[id];
  if (!lease)
    throw new FleetUsageError(`No rental lease found for worker ${id}.`);
  const nowIso = services.now().toISOString();
  const hourlyTotal = lease.hourlyRateUsd + lease.storageHourlyUsd;
  const { liveStatus, actualSpend, providerChecked, providerExpiresAt } =
    await resolveLiveLeaseState(lease, services.providers, nowIso);

  const remainingMs = Math.max(
    0,
    Date.parse(lease.expiresAt) - Date.parse(nowIso)
  );
  const projectedTotal =
    liveStatus === 'terminated' || lease.status === 'terminated'
      ? actualSpend
      : round2(actualSpend + (remainingMs / 3_600_000) * hourlyTotal);
  const active = lease.status !== 'terminated';
  const expired = active && Date.parse(nowIso) >= Date.parse(lease.expiresAt);
  const overBudget = active && actualSpend >= lease.maxBudgetUsd;

  const updated: RentalLease = {
    ...lease,
    actualSpendUsd: actualSpend,
    projectedTotalUsd: projectedTotal,
    status: nextLeaseStatus(liveStatus, lease.status),
  };
  if (
    providerChecked &&
    (updated.actualSpendUsd !== lease.actualSpendUsd ||
      updated.status !== lease.status)
  ) {
    await services.saveLeases((current) => ({ ...current, [id]: updated }));
  }
  return {
    lease: providerChecked ? updated : lease,
    providerSupported: isRentalProvider(lease.provider),
    providerChecked,
    providerExpiresAt,
    liveStatus,
    actualSpendUsd: actualSpend,
    projectedTotalUsd: projectedTotal,
    remainingMinutes: Math.round(remainingMs / 60_000),
    expired,
    overBudget,
    budgetUtilization: round4(actualSpend / lease.maxBudgetUsd),
  };
}

function validateExtendableLease(
  input: { id: string; additionalHours: number },
  readLeases: RentalLifecycleServices['readLeases']
): RentalLease {
  if (
    !Number.isFinite(input.additionalHours) ||
    input.additionalHours < 1 ||
    input.additionalHours > 168
  )
    throw new FleetUsageError(
      '--hours for extension must be between 1 and 168.'
    );
  const lease = readLeases()[input.id];
  if (!lease)
    throw new FleetUsageError(`No rental lease found for worker ${input.id}.`);
  if (lease.status === 'terminated' || lease.status === 'failed')
    throw new FleetUsageError(
      `Rental ${input.id} is already ${lease.status} and cannot be extended.`
    );
  return lease;
}

/** Extends an active rental's expiration time. Never extends silently:
 * requires `--apply --yes`, verifies the new projected spend against
 * `maxBudgetUsd`, and updates provider-side auto-termination where supported.
 */
export async function extendRental(
  input: {
    id: string;
    additionalHours: number;
    maxBudgetUsd?: number;
    apply: boolean;
    yes: boolean;
  },
  services: Pick<
    RentalLifecycleServices,
    'providers' | 'readLeases' | 'saveLeases' | 'now'
  >
): Promise<ExtendResult> {
  const lease = validateExtendableLease(input, services.readLeases);
  const providerId = supportedProvider(lease.provider);
  const baseMs = Math.max(
    services.now().getTime(),
    Date.parse(lease.expiresAt)
  );
  const newExpiresAt = new Date(
    baseMs + input.additionalHours * 3_600_000
  ).toISOString();
  const hourlyTotal = lease.hourlyRateUsd + lease.storageHourlyUsd;
  const totalHours =
    (Date.parse(newExpiresAt) - Date.parse(lease.createdAt)) / 3_600_000;
  const estimatedTotalUsd = round2(totalHours * hourlyTotal);
  const maxBudgetUsd = input.maxBudgetUsd ?? lease.maxBudgetUsd;

  if (estimatedTotalUsd > maxBudgetUsd)
    throw new FleetUsageError(
      `Extending ${input.id} by ${input.additionalHours}h projects $${estimatedTotalUsd.toFixed(2)}, exceeding budget $${maxBudgetUsd.toFixed(2)}. Pass a higher --max-budget explicitly if approved.`
    );

  if (!input.apply || !input.yes) {
    return {
      applied: false,
      lease,
      previousExpiresAt: lease.expiresAt,
      newExpiresAt,
      additionalHours: input.additionalHours,
      estimatedTotalUsd,
      maxBudgetUsd,
      providerAutoTerminateUpdated: false,
    };
  }

  const provider = services.providers[providerId];
  if (!provider)
    throw new FleetUsageError(
      `Provider ${lease.provider} credentials are unavailable to extend ${input.id}.`
    );
  const extended = await provider.extendInstance(
    lease.providerInstanceId,
    newExpiresAt
  );
  if (!extended.ok)
    throw new FleetUsageError(
      `Provider ${lease.provider} rejected extending ${lease.providerInstanceId}.`
    );

  const updated: RentalLease = {
    ...lease,
    expiresAt: newExpiresAt,
    maxBudgetUsd,
    projectedTotalUsd: estimatedTotalUsd,
  };
  await services.saveLeases((current) => ({ ...current, [input.id]: updated }));
  return {
    applied: true,
    lease: updated,
    previousExpiresAt: lease.expiresAt,
    newExpiresAt,
    additionalHours: input.additionalHours,
    estimatedTotalUsd,
    maxBudgetUsd,
    providerAutoTerminateUpdated: extended.providerAutoTerminateUpdated,
  };
}

async function preserveLeaseTelemetry(
  lease: RentalLease,
  preserve?: RentalLifecycleServices['preserveTelemetry']
): Promise<{ telemetrySavedAt?: string; reportPath?: string }> {
  if (!preserve) {
    return {
      ...(lease.telemetrySavedAt
        ? { telemetrySavedAt: lease.telemetrySavedAt }
        : {}),
      ...(lease.reportPath ? { reportPath: lease.reportPath } : {}),
    };
  }
  const saved = await preserve(lease);
  const reportPath = saved.reportPath ?? lease.reportPath;
  return {
    telemetrySavedAt: saved.savedAt,
    ...(reportPath ? { reportPath } : {}),
  };
}

/** Tears down a rental safely: preserves experiment telemetry & reports first,
 * terminates billable compute + storage + IPs via provider API, verifies
 * release through the provider API, removes the ephemeral worker record, and
 * records final spend in fleet state. Idempotent when already terminated.
 */
export async function teardownRental(
  input: {
    id: string;
    reason?: string;
    apply: boolean;
    yes: boolean;
  },
  services: Pick<
    RentalLifecycleServices,
    | 'providers'
    | 'readLeases'
    | 'saveLeases'
    | 'now'
    | 'pinHostKey'
    | 'preserveTelemetry'
  >
): Promise<TeardownResult> {
  const lease = services.readLeases()[input.id];
  if (!lease)
    throw new FleetUsageError(`No rental lease found for worker ${input.id}.`);

  const providerId = supportedProvider(lease.provider);
  if (lease.status === 'terminated' && lease.billingVerifiedReleasedAt) {
    return {
      applied: false,
      alreadyTerminated: true,
      lease,
      terminated: true,
      recordRemoved: true,
    };
  }

  if (!input.apply || !input.yes) {
    return { applied: false, lease, terminated: false, recordRemoved: false };
  }

  const provider = services.providers[providerId];
  if (!provider)
    throw new FleetUsageError(
      `Provider ${lease.provider} credentials are required to terminate ${lease.id} and verify billing release.`
    );

  const telemetry = await preserveLeaseTelemetry(
    lease,
    services.preserveTelemetry
  );
  const resources = { volumeIds: lease.volumeIds, ipIds: lease.ipIds };
  const terminated = await provider.terminateInstance(
    lease.providerInstanceId,
    resources
  );
  const verification = await provider.verifyReleased(
    lease.providerInstanceId,
    resources
  );
  const recordRemoved = lease.recordFile
    ? removeWorkerRecord(lease.recordFile, lease.id)
    : false;
  await services.pinHostKey(lease.id, null);

  const nowIso = services.now().toISOString();
  const hourlyTotal = lease.hourlyRateUsd + lease.storageHourlyUsd;
  const finalSpend = Math.max(
    lease.actualSpendUsd,
    accruedSpendUsd(hourlyTotal, lease.createdAt, nowIso)
  );
  const updated: RentalLease = {
    ...lease,
    status: verification.released ? 'terminated' : 'terminating',
    terminatedAt: nowIso,
    actualSpendUsd: finalSpend,
    projectedTotalUsd: finalSpend,
    ...(verification.released
      ? { billingVerifiedReleasedAt: verification.checkedAt }
      : {}),
    ...telemetry,
    ...(input.reason ? { terminationReason: input.reason } : {}),
  };
  await services.saveLeases((current) => ({ ...current, [input.id]: updated }));

  return {
    applied: true,
    lease: updated,
    ...telemetry,
    terminated: terminated.ok && verification.released,
    verification,
    recordRemoved,
  };
}

/** Reconciles every active lease against its expiration time and maximum
 * budget. With `--apply --yes`, preserves telemetry and tears down any expired
 * or over-budget rental automatically.
 */
export async function reconcileRentals(
  input: { apply: boolean; yes: boolean },
  services: RentalLifecycleServices
): Promise<ReconcileItem[]> {
  const leases = Object.values(services.readLeases()).filter(
    (lease) => lease.status !== 'terminated' && lease.status !== 'failed'
  );
  const items: ReconcileItem[] = [];
  for (const lease of leases) {
    if (!isRentalProvider(lease.provider)) {
      items.push({
        id: lease.id,
        reason: 'unsupported-provider',
        action: 'failed',
        detail: `Recorded deadline ${lease.expiresAt}. Verify status and billing directly with ${lease.provider}.`,
      });
      continue;
    }
    const status = await rentalStatus(lease.id, services);
    const reason = status.expired
      ? 'expired'
      : status.overBudget
        ? 'over-budget'
        : 'healthy';
    if (reason === 'healthy') {
      items.push({
        id: lease.id,
        reason: 'healthy',
        action: 'none',
        detail: `Active (${status.remainingMinutes} min left, $${status.actualSpendUsd.toFixed(2)} / $${lease.maxBudgetUsd.toFixed(2)} budget).`,
      });
      continue;
    }
    if (!input.apply || !input.yes) {
      items.push({
        id: lease.id,
        reason,
        action: 'planned-teardown',
        detail: `Planned teardown (${reason}): run homelab rent --reconcile --apply --yes.`,
      });
      continue;
    }
    const torn = await teardownRental(
      { id: lease.id, reason, apply: true, yes: true },
      services
    );
    items.push({
      id: lease.id,
      reason,
      action: torn.terminated ? 'terminated' : 'failed',
      detail: torn.terminated
        ? `Terminated (${reason}) and verified zero billable resources remain.`
        : `Teardown attempted (${reason}), but provider release verification failed.`,
      ...(torn.verification ? { verification: torn.verification } : {}),
    });
  }
  return items;
}

export function leaseToWorkerRecord(lease: RentalLease): WorkerRecord {
  return {
    id: lease.id,
    tailnetName: lease.tailnetName,
    user: lease.sshUser,
    port: lease.sshPort,
    hostKey: lease.hostKey,
    workloads: ['inference'],
    labels: {
      role: 'ephemeral-gpu',
      provider: lease.provider,
      gpu: lease.gpu,
      region: lease.region,
      model: lease.model,
    },
    billing: {
      hourlyRate: round4(lease.hourlyRateUsd + lease.storageHourlyUsd),
      currency: 'USD',
      note: `${lease.provider} ${lease.hardwareName} (expires ${lease.expiresAt})`,
    },
  };
}

export function upsertWorkerRecord(file: string, record: WorkerRecord): void {
  const existing = readWorkerRecordFile(file).filter(
    (entry) => entry.id !== record.id
  );
  mkdirSync(dirname(file), { recursive: true });
  writeFileAtomic.sync(
    file,
    `${JSON.stringify({ version: 1, workers: [...existing, record] }, null, 2)}\n`,
    { mode: 0o600 }
  );
}

export function removeWorkerRecord(file: string, id: string): boolean {
  if (!existsSync(file)) return false;
  const existing = readWorkerRecordFile(file);
  const next = existing.filter((entry) => entry.id !== id);
  if (next.length === existing.length) return false;
  writeFileAtomic.sync(
    file,
    `${JSON.stringify({ version: 1, workers: next }, null, 2)}\n`,
    { mode: 0o600 }
  );
  return true;
}

function readWorkerRecordFile(file: string): WorkerRecord[] {
  if (!existsSync(file)) return [];
  const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  return parseRecords(raw, file);
}

function safeguardsFor(offer: GpuOffer, maxBudgetUsd: number | null): string[] {
  const list = [
    offer.supportsProviderAutoTerminate
      ? `Provider-side automatic stopAt scheduled at expiration (${offer.provider}).`
      : `In-instance expiration watchdog timer + manager homelab rent --reconcile guard.`,
    maxBudgetUsd !== null
      ? `Hard budget ceiling: $${maxBudgetUsd.toFixed(2)} USD.`
      : 'Hard budget ceiling required before provisioning (--max-budget USD).',
    'Teardown destroys compute, volumes, and IPs (never stop-only) and verifies release via provider API.',
    'Least-privilege Vault policy: ephemeral GPU worker is excluded from shared fleet secrets and cannot become anchor or canary.',
    'Private inference API only: loopback/Unix socket behind authenticated fleet SSH or Cloudflare Worker Access origin.',
  ];
  return list;
}

const round2 = (value: number): number => Math.round(value * 100) / 100;
const round4 = (value: number): number => Math.round(value * 10_000) / 10_000;
