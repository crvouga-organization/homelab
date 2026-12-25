import type {
  CostEstimate,
  GpuOffer,
  GpuProfile,
  GpuProfileId,
  ModelDeploymentRecipe,
} from './types';

/** Hardware profiles for ephemeral cloud GPU evaluation. Hardware names match
 * src/workload/assumptions.json verbatim so sweep, replay, and purchasing
 * reports correlate measured results directly with published baselines.
 */
export const GPU_PROFILES: Record<GpuProfileId, GpuProfile> = {
  'rtx-5090': {
    id: 'rtx-5090',
    hardwareName: 'RTX 5090',
    vramGiB: 32,
    tdpWatts: 575,
    architecture: 'blackwell-sm120',
    providerIds: {
      tensordock: ['geforcertx5090-pcie-32gb', 'rtx5090-pcie-32gb'],
      runpod: ['NVIDIA GeForce RTX 5090'],
      vast: ['RTX 5090'],
    },
    referenceHourlyUsd: { min: 0.4, median: 0.72, max: 1.39 },
  },
  'rtx-pro-6000-workstation': {
    id: 'rtx-pro-6000-workstation',
    hardwareName: 'RTX PRO 6000 Blackwell Workstation',
    vramGiB: 96,
    tdpWatts: 600,
    architecture: 'blackwell-sm120',
    providerIds: {
      tensordock: [
        'rtxpro6000blackwellworkstation-pcie-96gb',
        'rtxpro6000-pcie-96gb',
      ],
      runpod: [
        'NVIDIA RTX PRO 6000 Blackwell Workstation Edition',
        'NVIDIA RTX PRO 6000',
      ],
      vast: ['RTX PRO 6000 WS', 'RTX PRO 6000 Blackwell', 'RTX PRO 6000'],
    },
    referenceHourlyUsd: { min: 1.5, median: 2.1, max: 2.69 },
  },
};

/** Verified model deployment recipes pinned to exact Hugging Face commits,
 * quantizations, licenses, and GPU-resident serving flags.
 */
export const MODEL_RECIPES: Record<string, ModelDeploymentRecipe> = {
  'Muse-Glimmer-1.5-30B-NVFP4': {
    id: 'Muse-Glimmer-1.5-30B-NVFP4',
    assumptionsModel: 'Muse-Glimmer-1.5-30B',
    repository: 'meta-models/Muse-Glimmer-1.5-30B-NVFP4',
    revision: '10be8b0abc62ea899ac715f7d9ad29517b203604',
    quantization: 'NVFP4',
    license: 'Apache-2.0',
    weightsBytes: 17_401_429_896,
    maxContext: 1_048_576,
    assistant: {
      repository: 'meta-models/Muse-Glimmer-1.5-30B-NVFP4-assistant',
      revision: '29586efd3008f8df8f0c6fd573ec283e3cd85e43',
      method: 'dflash',
      weightsBytes: 1_870_223_840,
      numSpeculativeTokens: 15,
    },
    kvCacheDtype: 'nvfp4',
    reasoningParser: 'muse_glimmer',
    toolCallParser: 'muse_glimmer',
    compatibleEngines: ['vllm', 'sglang', 'tensorrt-llm'],
    recommendedEngine: 'vllm',
    minVramGiB: 24,
    supportedGpus: ['rtx-5090', 'rtx-pro-6000-workstation'],
  },
  'Qwen4-35B-A3B-FP8': {
    id: 'Qwen4-35B-A3B-FP8',
    assumptionsModel: 'Qwen4-35B-A3B',
    repository: 'Qwen/Qwen4-35B-A3B-FP8',
    revision: '96ea0a8503cae69ab63ba4710bce595e50d2998e',
    quantization: 'FP8',
    license: 'Apache-2.0',
    weightsBytes: 60_165_780_266,
    maxContext: 1_048_576,
    assistant: {
      repository: 'Qwen/Qwen4-35B-A3B-FP8',
      revision: '96ea0a8503cae69ab63ba4710bce595e50d2998e',
      method: 'mtp',
      weightsBytes: 0,
      numSpeculativeTokens: 3,
    },
    kvCacheDtype: 'nvfp4',
    compatibleEngines: ['vllm', 'sglang'],
    recommendedEngine: 'vllm',
    minVramGiB: 80,
    supportedGpus: ['rtx-pro-6000-workstation'],
  },
};

export const DEFAULT_MODEL_RECIPE = 'Muse-Glimmer-1.5-30B-NVFP4';
export const DEFAULT_RENTAL_HOURS = 48;
export const DEFAULT_RENTAL_DISK_GIB = 100;

export function gpuProfile(id: string): GpuProfile | null {
  return (GPU_PROFILES as Record<string, GpuProfile>)[id] ?? null;
}

export function modelRecipe(id: string): ModelDeploymentRecipe | null {
  return MODEL_RECIPES[id] ?? null;
}

/** Verifies that a model recipe fits completely inside a single GPU with zero
 * CPU/disk offloading. Rejects incompatible combinations before any charge.
 */
export function verifyModelFitsGpu(
  recipe: ModelDeploymentRecipe,
  gpu: GpuProfile
): { ok: boolean; reason?: string; weightsGiB: number; kvHeadroomGiB: number } {
  const weightsBytes =
    recipe.weightsBytes + (recipe.assistant?.weightsBytes ?? 0);
  const weightsGiB = round2(weightsBytes / 2 ** 30);
  const usableGiB = round2(gpu.vramGiB * 0.94);
  const overheadGiB = 2.0;
  const kvHeadroomGiB = round2(usableGiB - weightsGiB - overheadGiB);
  if (!recipe.supportedGpus.includes(gpu.id) || kvHeadroomGiB < 2.0) {
    return {
      ok: false,
      reason: `${recipe.id} requires ${weightsGiB} GiB of weights plus engine overhead and KV cache, which cannot stay strictly GPU-resident on ${gpu.hardwareName} (${gpu.vramGiB} GiB VRAM) without offloading.`,
      weightsGiB,
      kvHeadroomGiB,
    };
  }
  return { ok: true, weightsGiB, kvHeadroomGiB };
}

export function estimateCost(
  offer: Pick<GpuOffer, 'hourlyRateUsd' | 'storageHourlyUsd'>,
  requestedHours: number,
  maxBudgetUsd: number | null
): CostEstimate {
  const hourlyComputeUsd = round4(offer.hourlyRateUsd);
  const hourlyStorageUsd = round4(offer.storageHourlyUsd);
  const hourlyTotalUsd = round4(hourlyComputeUsd + hourlyStorageUsd);
  const estimatedTotalUsd = round2(hourlyTotalUsd * requestedHours);
  const estimated48hUsd = round2(hourlyTotalUsd * 48);
  const estimated72hUsd = round2(hourlyTotalUsd * 72);
  return {
    hourlyComputeUsd,
    hourlyStorageUsd,
    hourlyTotalUsd,
    requestedHours,
    estimatedTotalUsd,
    estimated48hUsd,
    estimated72hUsd,
    maxBudgetUsd,
    withinBudget: maxBudgetUsd === null || estimatedTotalUsd <= maxBudgetUsd,
  };
}

/** Ranks dedicated, non-preemptible offers. Full Ubuntu VMs with cloud-init
 * rank ahead of container-only hosts because homelab workers require systemd,
 * Tailscale, nftables, and Beszel parity; within the same virtualization tier,
 * reliable hosts with lower total hourly cost win.
 */
export function rankOffers(offers: readonly GpuOffer[]): GpuOffer[] {
  return [...offers]
    .filter((offer) => offer.dedicated && !offer.preemptible)
    .sort((a, b) => {
      const vmDiff =
        Number(b.virtualization === 'vm') - Number(a.virtualization === 'vm');
      if (vmDiff !== 0) return vmDiff;
      const reliableDiff =
        Number(b.reliabilityScore >= 0.98) - Number(a.reliabilityScore >= 0.98);
      if (reliableDiff !== 0) return reliableDiff;
      if (a.totalHourlyUsd !== b.totalHourlyUsd)
        return a.totalHourlyUsd - b.totalHourlyUsd;
      const autoDiff =
        Number(b.supportsProviderAutoTerminate) -
        Number(a.supportsProviderAutoTerminate);
      if (autoDiff !== 0) return autoDiff;
      return b.reliabilityScore - a.reliabilityScore;
    });
}

/** Accrued spend from creation timestamp to now (or termination timestamp). */
export function accruedSpendUsd(
  hourlyTotalUsd: number,
  createdAt: string,
  asOfIso: string
): number {
  const ms = Math.max(0, Date.parse(asOfIso) - Date.parse(createdAt));
  return round2((ms / 3_600_000) * hourlyTotalUsd);
}

const round2 = (value: number): number => Math.round(value * 100) / 100;
const round4 = (value: number): number => Math.round(value * 10_000) / 10_000;
