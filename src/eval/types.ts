import { z } from 'zod';
import {
  benchmarkResult,
  evaluationResult,
  type BenchmarkResult,
  type EvaluationResult,
} from '../workload/assumptions';
import type { Summary } from '../workload/statistics';
import type { BenchmarkRun } from '../workload/runner';
import type { Cell } from '../workload/sweep';

export const EVAL_BUNDLE_SCHEMA_VERSION = 1 as const;
export const EVAL_COMPARE_SCHEMA_VERSION = 1 as const;

export const ENGINE_KINDS = [
  'llama.cpp',
  'vllm',
  'sglang',
  'mlx',
  'onnx',
  'other',
] as const;
export type EngineKind = (typeof ENGINE_KINDS)[number];

export const SUITE_MODES = [
  'perf',
  'sweep',
  'replay',
  'soak',
  'quality',
] as const;
export type SuiteMode = (typeof SUITE_MODES)[number];

export const QUALITY_CATEGORIES = [
  'tool-calling',
  'coding',
  'reasoning',
] as const;
export type QualityCategory = (typeof QUALITY_CATEGORIES)[number];

export const summarySchema = z.object({
  mean: z.number(),
  median: z.number(),
  p90: z.number(),
  p95: z.number(),
  p99: z.number(),
  max: z.number(),
  count: z.number(),
  of: z.enum(['samples', 'ms']),
});

export const modelArtifactSchema = z.object({
  role: z.enum(['weights', 'draft', 'vision', 'tokenizer', 'other']),
  name: z.string().min(1).max(200),
  sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/i)
    .nullable(),
  sizeBytes: z.number().int().nonnegative().nullable(),
});
export type ModelArtifact = z.infer<typeof modelArtifactSchema>;

export const modelProvenanceSchema = z.object({
  name: z.string().min(1).max(200),
  quantization: z.string().max(100).nullable(),
  kvCacheDtype: z.string().max(100).nullable(),
  draftModel: z.string().max(200).nullable(),
  visionAdapter: z.string().max(200).nullable(),
  speculative: z.string().max(200).nullable(),
  artifacts: z.array(modelArtifactSchema),
});
export type ModelProvenance = z.infer<typeof modelProvenanceSchema>;

export const gpuProvenanceSchema = z.object({
  name: z.string().min(1).max(200),
  vramTotalGiB: z.number().positive().nullable(),
  pcieGen: z.number().int().positive().nullable(),
  pcieWidth: z.number().int().positive().nullable(),
  pcieLink: z.string().max(64).nullable(),
  powerLimitWatts: z.number().positive().nullable(),
  defaultPowerLimitWatts: z.number().positive().nullable(),
  tLimitC: z.number().positive().nullable(),
});
export type GpuProvenance = z.infer<typeof gpuProvenanceSchema>;

export const hardwareProvenanceSchema = z.object({
  name: z.string().max(200).nullable(),
  gpus: z.array(gpuProvenanceSchema),
  cpu: z.object({
    model: z.string().max(200).nullable(),
    cores: z.number().int().positive().nullable(),
    architecture: z.string().max(64).nullable(),
  }),
  memoryTotalGiB: z.number().positive().nullable(),
  cooling: z.string().max(300).nullable(),
});
export type HardwareProvenance = z.infer<typeof hardwareProvenanceSchema>;

export const softwareProvenanceSchema = z.object({
  os: z.string().max(200).nullable(),
  kernel: z.string().max(200).nullable(),
  driverVersion: z.string().max(100).nullable(),
  cudaVersion: z.string().max(100).nullable(),
  vulkanVersion: z.string().max(100).nullable(),
  metalVersion: z.string().max(100).nullable(),
  engine: z.object({
    kind: z.enum(ENGINE_KINDS),
    version: z.string().max(120).nullable(),
    build: z.string().max(120).nullable(),
    host: z.string().max(64).nullable(),
    residencyRules: z.enum(['verified', 'unverified', 'violated']).nullable(),
    residencyReasons: z.array(z.string()),
    launchFlags: z.array(z.string()),
  }),
});
export type SoftwareProvenance = z.infer<typeof softwareProvenanceSchema>;

export const runConfigSchema = z.object({
  batchConfig: z.string().max(200).nullable(),
  maxContext: z.number().int().positive().nullable(),
  concurrency: z.number().int().positive().nullable(),
  promptTokens: z.number().int().positive().nullable(),
  outputTokens: z.number().int().positive().nullable(),
});
export type RunConfig = z.infer<typeof runConfigSchema>;

export const runMetadataSchema = z.object({
  runId: z.string().min(1).max(120),
  experiment: z.string().max(120).nullable(),
  startedAt: z.string(),
  finishedAt: z.string(),
  durationSeconds: z.number().nonnegative(),
  endpoint: z.string().max(300),
  sanitized: z.boolean(),
  modes: z.array(z.enum(SUITE_MODES)),
  labels: z.record(z.string(), z.string()),
  notes: z.string().max(1000).nullable(),
  model: modelProvenanceSchema,
  hardware: hardwareProvenanceSchema,
  software: softwareProvenanceSchema,
  config: runConfigSchema,
});
export type RunMetadata = z.infer<typeof runMetadataSchema>;

export const requestRecordSchema = z.object({
  id: z.string(),
  stage: z.enum([
    'perf-cold',
    'perf-warm',
    'sweep-cold',
    'sweep-warm',
    'replay',
    'soak',
    'quality',
  ]),
  startedAtMs: z.number().nonnegative(),
  firstTokenMs: z.number().nonnegative().nullable(),
  endedAtMs: z.number().nonnegative(),
  ok: z.boolean(),
  httpStatus: z.number().int().nullable(),
  errorKind: z.enum(['http', 'timeout', 'network', 'parse']).nullable(),
  promptTokens: z.number().int().nonnegative(),
  cachedTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  ttftSeconds: z.number().nonnegative().nullable(),
  itlSeconds: z.number().nonnegative().nullable(),
  e2eSeconds: z.number().nonnegative(),
  pauseSeconds: z.number().nonnegative().nullable(),
  outputTokensPerSecond: z.number().nonnegative().nullable(),
  promptTokensPerSecond: z.number().nonnegative().nullable(),
  concurrency: z.number().int().positive(),
  contextTarget: z.number().int().positive().nullable(),
});
export type RequestRecord = z.infer<typeof requestRecordSchema>;

export const telemetrySampleSchema = z.object({
  atMs: z.number().nonnegative(),
  timestamp: z.string(),
  phase: z.enum(['baseline', 'load', 'cooldown']),
  gpu: z.object({
    tempC: z.number().nullable(),
    memoryTempC: z.number().nullable(),
    tLimitC: z.number().nullable(),
    tLimitHeadroomC: z.number().nullable(),
    fanPercent: z.number().nullable(),
    fanRpm: z.number().nullable(),
    powerWatts: z.number().nullable(),
    powerCapWatts: z.number().nullable(),
    powerRatio: z.number().nullable(),
    smClockMhz: z.number().nullable(),
    memClockMhz: z.number().nullable(),
    utilizationPercent: z.number().nullable(),
    memUsedGiB: z.number().nullable(),
    memTotalGiB: z.number().nullable(),
    throttleSwThermal: z.boolean().nullable(),
    throttleHwThermal: z.boolean().nullable(),
    throttleSwPowerCap: z.boolean().nullable(),
    throttleHwPowerBrake: z.boolean().nullable(),
    throttleBitmask: z.string().nullable(),
  }),
  cpu: z.object({
    tempC: z.number().nullable(),
    utilizationPercent: z.number().nullable(),
    packagePowerWatts: z.number().nullable(),
    freqMhz: z.number().nullable(),
    hostSwapMiB: z.number().nullable(),
  }),
  chassis: z.object({
    ambientTempC: z.number().nullable(),
    chassisTempC: z.number().nullable(),
    sensors: z.record(z.string(), z.number()),
  }),
});
export type TelemetrySample = z.infer<typeof telemetrySampleSchema>;

export const cooldownCurveSchema = z.object({
  startTempC: z.number().nullable(),
  endTempC: z.number().nullable(),
  baselineTempC: z.number().nullable(),
  durationSeconds: z.number().nonnegative(),
  dropC: z.number().nullable(),
  timeToHalfDropSeconds: z.number().nonnegative().nullable(),
  timeToWithin5CSeconds: z.number().nonnegative().nullable(),
  decayRateCPerSecond: z.number().nullable(),
  tauSeconds: z.number().positive().nullable(),
  points: z.array(
    z.object({
      elapsedSeconds: z.number().nonnegative(),
      gpuTempC: z.number().nullable(),
      fanPercent: z.number().nullable(),
      fanRpm: z.number().nullable(),
      powerWatts: z.number().nullable(),
    })
  ),
});
export type CooldownCurve = z.infer<typeof cooldownCurveSchema>;

export const ambientDriftSchema = z.object({
  baselineAmbientC: z.number().nullable(),
  endAmbientC: z.number().nullable(),
  minAmbientC: z.number().nullable(),
  maxAmbientC: z.number().nullable(),
  ambientDriftC: z.number().nullable(),
  baselineChassisC: z.number().nullable(),
  endChassisC: z.number().nullable(),
  chassisDriftC: z.number().nullable(),
  significantDrift: z.boolean(),
  warnings: z.array(z.string()),
});
export type AmbientDriftCheck = z.infer<typeof ambientDriftSchema>;

export const thermalSummarySchema = z.object({
  sampleCount: z.number().int().nonnegative(),
  sampleIntervalMs: z.number().positive(),
  gpuTempC: summarySchema.nullable(),
  tLimitHeadroomC: z
    .object({
      min: z.number(),
      p05: z.number(),
      median: z.number(),
      max: z.number(),
    })
    .nullable(),
  fanPercent: summarySchema.nullable(),
  fanRpm: summarySchema.nullable(),
  powerWatts: summarySchema.nullable(),
  powerCapWatts: z.number().nullable(),
  powerRatioMean: z.number().nullable(),
  smClockMhz: summarySchema.nullable(),
  memClockMhz: summarySchema.nullable(),
  cpuTempC: summarySchema.nullable(),
  throttleSeconds: z.object({
    swThermal: z.number().nonnegative(),
    hwThermal: z.number().nonnegative(),
    swPowerCap: z.number().nonnegative(),
    hwPowerBrake: z.number().nonnegative(),
    anyThrottle: z.number().nonnegative(),
  }),
  throttleSampleShare: z.object({
    swThermal: z.number().min(0).max(1),
    hwThermal: z.number().min(0).max(1),
    swPowerCap: z.number().min(0).max(1),
    hwPowerBrake: z.number().min(0).max(1),
  }),
  steadyState: z.object({
    windowSeconds: z.number().nonnegative(),
    meanGpuTempC: z.number().nullable(),
    meanPowerWatts: z.number().nullable(),
    meanFanPercent: z.number().nullable(),
    meanFanRpm: z.number().nullable(),
    meanSmClockMhz: z.number().nullable(),
    tempSlopeCPerMinute: z.number().nullable(),
  }),
  cooldown: cooldownCurveSchema.nullable(),
  ambientDrift: ambientDriftSchema,
});
export type ThermalSummary = z.infer<typeof thermalSummarySchema>;

export const qualityCaseResultSchema = z.object({
  id: z.string(),
  category: z.enum(QUALITY_CATEGORIES),
  passed: z.boolean(),
  invalid: z.boolean(),
  reason: z.string().nullable(),
  latencySeconds: z.number().nonnegative(),
  promptTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
});
export type QualityCaseResult = z.infer<typeof qualityCaseResultSchema>;

export const qualityCategorySummarySchema = z.object({
  category: z.enum(QUALITY_CATEGORIES),
  total: z.number().int().nonnegative(),
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  invalid: z.number().int().nonnegative(),
  passRate: z.number().min(0).max(1).nullable(),
  wilsonLow95: z.number().min(0).max(1).nullable(),
  wilsonHigh95: z.number().min(0).max(1).nullable(),
  medianLatencySeconds: z.number().nonnegative().nullable(),
});
export type QualityCategorySummary = z.infer<
  typeof qualityCategorySummarySchema
>;

export const qualityResultSchema = z.object({
  setDigest: z.string(),
  total: z.number().int().nonnegative(),
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  invalid: z.number().int().nonnegative(),
  passRate: z.number().min(0).max(1).nullable(),
  wilsonLow95: z.number().min(0).max(1).nullable(),
  wilsonHigh95: z.number().min(0).max(1).nullable(),
  categories: z.array(qualityCategorySummarySchema),
  cases: z.array(qualityCaseResultSchema),
  tasksEvaluation: evaluationResult.nullable(),
});
export type QualityResult = z.infer<typeof qualityResultSchema>;

export interface PerfResult {
  wordsPerToken: number;
  promptTokens: number;
  warmDeltaTokens: number;
  outputTokens: number;
  concurrency: number;
  cold: BenchmarkRun;
  warm: BenchmarkRun;
  prefixCacheHitRate: number | null;
  prefixSpeedup: number | null;
  decodeTokensPerSecond: number | null;
  coldPrefillTokensPerSecond: number | null;
  ttftSeconds: Summary | null;
  itlSeconds: Summary | null;
  e2eSeconds: Summary | null;
}

export interface SweepResult {
  wordsPerToken: number;
  cells: Cell[];
  benchmarks: BenchmarkResult[];
}

export interface ReplayResult {
  profile: string;
  wordsPerToken: number;
  run: BenchmarkRun;
  benchmarks: BenchmarkResult[];
}

export interface SoakResult {
  durationSeconds: number;
  cooldownSeconds: number;
  concurrency: number;
  promptTokens: number;
  outputTokens: number;
  requestsSent: number;
  requestsFailed: number;
  outputTokensPerSecond: number;
  firstWindowOutputTokensPerSecond: number | null;
  lastWindowOutputTokensPerSecond: number | null;
  throughputRetention: number | null;
  ttftSeconds: Summary | null;
  itlSeconds: Summary | null;
  e2eSeconds: Summary | null;
  thermal: ThermalSummary | null;
}

export const runSummarySchema = z.object({
  status: z.enum(['pass', 'partial', 'fail']),
  outputTokensPerSecond: z.number().nullable(),
  decodeTokensPerSecond: z.number().nullable(),
  promptTokensPerSecond: z.number().nullable(),
  ttftMedianSeconds: z.number().nullable(),
  ttftP95Seconds: z.number().nullable(),
  itlMedianMs: z.number().nullable(),
  itlP95Ms: z.number().nullable(),
  prefixCacheHitRate: z.number().nullable(),
  prefixSpeedup: z.number().nullable(),
  qualityPassRate: z.number().nullable(),
  toolCallPassRate: z.number().nullable(),
  codingPassRate: z.number().nullable(),
  reasoningPassRate: z.number().nullable(),
  tasksResolvedRate: z.number().nullable(),
  peakGpuTempC: z.number().nullable(),
  steadyStateGpuTempC: z.number().nullable(),
  minTLimitHeadroomC: z.number().nullable(),
  meanPowerWatts: z.number().nullable(),
  maxFanPercent: z.number().nullable(),
  maxFanRpm: z.number().nullable(),
  anyThermalThrottleSeconds: z.number().nullable(),
  anyPowerThrottleSeconds: z.number().nullable(),
  throughputRetention: z.number().nullable(),
  cooldownTimeToHalfDropSeconds: z.number().nullable(),
  ambientDriftC: z.number().nullable(),
  peakMemoryGiB: z.number().nullable(),
});
export type RunSummary = z.infer<typeof runSummarySchema>;

export interface EvalBundle {
  schemaVersion: typeof EVAL_BUNDLE_SCHEMA_VERSION;
  metadata: RunMetadata;
  summary: RunSummary;
  perf: PerfResult | null;
  sweep: SweepResult | null;
  replay: ReplayResult | null;
  soak: SoakResult | null;
  quality: QualityResult | null;
  thermal: ThermalSummary | null;
  telemetry: TelemetrySample[];
  requests: RequestRecord[];
  benchmarks: BenchmarkResult[];
  evaluations: EvaluationResult[];
  rawFiles?: {
    requests: string;
    telemetry: string | null;
    summary: string;
    assumptions: string | null;
  };
}

export const evalBundleSchema = z.object({
  schemaVersion: z.literal(EVAL_BUNDLE_SCHEMA_VERSION),
  metadata: runMetadataSchema,
  summary: runSummarySchema,
  perf: z.any().nullable(),
  sweep: z.any().nullable(),
  replay: z.any().nullable(),
  soak: z.any().nullable(),
  quality: qualityResultSchema.nullable(),
  thermal: thermalSummarySchema.nullable(),
  telemetry: z.array(telemetrySampleSchema),
  requests: z.array(requestRecordSchema),
  benchmarks: z.array(benchmarkResult),
  evaluations: z.array(evaluationResult),
  rawFiles: z
    .object({
      requests: z.string(),
      telemetry: z.string().nullable(),
      summary: z.string(),
      assumptions: z.string().nullable(),
    })
    .optional(),
});

export interface ConfounderFinding {
  id: string;
  severity: 'warn' | 'info';
  summary: string;
  detail: string;
}

export interface MetricDelta {
  metric: string;
  unit: string;
  direction: 'higher_is_better' | 'lower_is_better' | 'neutral';
  baseline: number | null;
  candidate: number | null;
  delta: number | null;
  deltaPercent: number | null;
}

export interface RunComparisonEntry {
  runId: string;
  model: string;
  engine: string;
  hardware: string | null;
  quantization: string | null;
  kvCacheDtype: string | null;
  labels: Record<string, string>;
  summary: RunSummary;
  deltas: MetricDelta[];
  qualityCiOverlapsBaseline: boolean | null;
}

export interface SweepComparisonRow {
  context: number;
  concurrency: number;
  decodeByRun: Record<string, number | null>;
  prefillByRun: Record<string, number | null>;
  ttftMedianByRun: Record<string, number | null>;
}

export interface ComparisonReport {
  schemaVersion: typeof EVAL_COMPARE_SCHEMA_VERSION;
  baselineRunId: string;
  runs: RunComparisonEntry[];
  sweepMatrix: SweepComparisonRow[];
  confounders: ConfounderFinding[];
}
