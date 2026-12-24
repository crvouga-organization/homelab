/** Ephemeral cloud GPU rental abstractions, provider contracts, leases, and
 * experiment telemetry types. Provider-specific infrastructure details stay
 * inside src/rental/providers.ts; the rest of homelab treats rented GPUs as
 * standard workers via worker records, fleet state, and inference origins.
 */

export const RENTAL_PROVIDERS = ['tensordock', 'runpod', 'vast'] as const;
export type RentalProviderId = (typeof RENTAL_PROVIDERS)[number];
export type ProviderSelection = RentalProviderId | 'auto';

export const GPU_PROFILE_IDS = [
  'rtx-5090',
  'rtx-pro-6000-workstation',
] as const;
export type GpuProfileId = (typeof GPU_PROFILE_IDS)[number];

export const CUDA_ENGINES = [
  'auto',
  'vllm',
  'sglang',
  'tensorrt-llm',
  'llama.cpp',
] as const;
export type CudaEngineChoice = (typeof CUDA_ENGINES)[number];

export type VirtualizationMode = 'vm' | 'container';

export interface GpuProfile {
  id: GpuProfileId;
  /** Exact hardware name in src/workload/assumptions.json for report matching. */
  hardwareName: string;
  vramGiB: number;
  tdpWatts: number;
  architecture: 'blackwell-sm120';
  /** Provider-specific GPU identifiers used when querying/creating instances. */
  providerIds: Record<RentalProviderId, string[]>;
  /** Typical observed on-demand hourly USD range (reference only, never billed). */
  referenceHourlyUsd: { min: number; median: number; max: number };
}

export interface ModelDeploymentRecipe {
  id: string;
  /** Exact model name in src/workload/assumptions.json. */
  assumptionsModel: string;
  repository: string;
  /** Exact 40-char Hugging Face commit SHA (no silent substitution). */
  revision: string;
  quantization: 'NVFP4' | 'FP8';
  license: string;
  weightsBytes: number;
  maxContext: number;
  assistant?: {
    repository: string;
    revision: string;
    method: 'dflash' | 'mtp';
    weightsBytes: number;
    numSpeculativeTokens: number;
  };
  kvCacheDtype: 'nvfp4_swa_fp8' | 'nvfp4' | 'fp8' | 'bf16';
  reasoningParser?: string;
  toolCallParser?: string;
  compatibleEngines: readonly ('vllm' | 'sglang' | 'tensorrt-llm')[];
  recommendedEngine: 'vllm' | 'sglang';
  minVramGiB: number;
  supportedGpus: readonly GpuProfileId[];
}

export interface OfferQuery {
  gpu: GpuProfileId;
  region?: string;
  diskGiB: number;
  minRamGiB?: number;
  minVcpus?: number;
  requireVm?: boolean;
}

export interface GpuOffer {
  provider: RentalProviderId;
  offerId: string;
  gpu: GpuProfileId;
  gpuModel: string;
  vramGiB: number;
  region: string;
  /** Compute USD per hour (on-demand, dedicated, non-preemptible). */
  hourlyRateUsd: number;
  /** Disk/volume USD per hour for the requested disk size. */
  storageHourlyUsd: number;
  /** Total hourly USD (compute + storage). */
  totalHourlyUsd: number;
  virtualization: VirtualizationMode;
  dedicated: true;
  preemptible: false;
  reliabilityScore: number;
  vcpus: number;
  ramGiB: number;
  diskGiB: number;
  networkMbps: number | null;
  supportsCloudInit: boolean;
  supportsProviderAutoTerminate: boolean;
  notes: string[];
}

export interface CostEstimate {
  hourlyComputeUsd: number;
  hourlyStorageUsd: number;
  hourlyTotalUsd: number;
  requestedHours: number;
  estimatedTotalUsd: number;
  estimated48hUsd: number;
  estimated72hUsd: number;
  maxBudgetUsd: number | null;
  withinBudget: boolean;
}

export interface CreateInstanceInput {
  id: string;
  offer: GpuOffer;
  diskGiB: number;
  /** RFC 3339 absolute UTC timestamp for automatic termination. */
  expiresAt: string;
  /** Cloud-init YAML or startup bootstrap script (never logged). */
  userData: string;
  /** OpenSSH public key line for the manager account. */
  sshPublicKey: string;
  ubuntuImage?: string;
}

export interface ProviderInstance {
  provider: RentalProviderId;
  instanceId: string;
  status: 'provisioning' | 'running' | 'stopping' | 'terminated' | 'unknown';
  publicIp: string | null;
  sshPort: number;
  sshUser: string;
  hourlyRateUsd: number;
  storageHourlyUsd: number;
  actualSpendUsd: number | null;
  volumeIds: string[];
  ipIds: string[];
  expiresAt: string | null;
}

export interface ReleaseVerification {
  released: boolean;
  instancePresent: boolean;
  remainingVolumeIds: string[];
  remainingIpIds: string[];
  checkedAt: string;
  detail: string;
}

export interface RentalProvider {
  readonly id: RentalProviderId;
  readonly displayName: string;
  searchOffers(query: OfferQuery): Promise<GpuOffer[]>;
  createInstance(input: CreateInstanceInput): Promise<ProviderInstance>;
  getInstance(instanceId: string): Promise<ProviderInstance | null>;
  extendInstance(
    instanceId: string,
    newExpiresAt: string
  ): Promise<{ ok: boolean; providerAutoTerminateUpdated: boolean }>;
  terminateInstance(
    instanceId: string,
    resources?: { volumeIds?: string[]; ipIds?: string[] }
  ): Promise<{ ok: boolean; detail: string }>;
  verifyReleased(
    instanceId: string,
    resources?: { volumeIds?: string[]; ipIds?: string[] }
  ): Promise<ReleaseVerification>;
}

export type RentalLeaseStatus =
  | 'provisioning'
  | 'active'
  | 'expiring'
  | 'terminating'
  | 'terminated'
  | 'failed';

export interface RentalLease {
  id: string;
  provider: RentalProviderId;
  providerInstanceId: string;
  offerId: string;
  gpu: GpuProfileId;
  hardwareName: string;
  region: string;
  virtualization: VirtualizationMode;
  tailnetName: string;
  sshUser: string;
  sshPort: number;
  hostKey: string;
  diskGiB: number;
  hourlyRateUsd: number;
  storageHourlyUsd: number;
  maxBudgetUsd: number;
  createdAt: string;
  expiresAt: string;
  terminatedAt?: string;
  billingVerifiedReleasedAt?: string;
  actualSpendUsd: number;
  projectedTotalUsd: number;
  status: RentalLeaseStatus;
  model: string;
  engine: CudaEngineChoice;
  volumeIds: string[];
  ipIds: string[];
  supportsProviderAutoTerminate: boolean;
  recordFile?: string;
  telemetrySavedAt?: string;
  reportPath?: string;
  terminationReason?: string;
}

export interface RentalDefaults {
  provider?: ProviderSelection;
  gpu?: GpuProfileId;
  region?: string;
  hours?: number;
  maxBudgetUsd?: number;
  diskGiB?: number;
  model?: string;
  engine?: CudaEngineChoice;
  recordFile?: string;
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Whether a worker definition represents an ephemeral rented GPU node that
 * must receive least-privilege secret isolation (no fleet shared secrets) and
 * never become the fleet anchor or canary.
 */
export function isEphemeralGpuWorker(
  worker: { labels?: Record<string, string> } | undefined
): boolean {
  return worker?.labels?.['role'] === 'ephemeral-gpu';
}
