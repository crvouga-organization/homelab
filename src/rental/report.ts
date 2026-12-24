import type {
  Assumptions,
  BenchmarkResult,
  EvaluationResult,
} from '../workload/assumptions';
import { modelRecipe } from './catalog';
import type { RentalLease } from './types';

/** Continuously updated experiment and hardware purchasing decision report.
 * Strictly separates inference throughput from engineering effectiveness,
 * labels every claim with its epistemic basis (measured, derived, simulated,
 * published, unknown), compares measured speeds against published assumptions
 * (25%/50%/75%/100%+), accounts for rented-vs-physical host differences, and
 * refuses linear multi-GPU extrapolation without empirical evidence.
 */

export type EvidenceBasis =
  'measured' | 'derived' | 'simulated' | 'published' | 'unknown';

export interface ProductionInferenceMetrics {
  inputTokensPerSecond: number | null;
  outputTokensPerSecond: number | null;
  aggregateThroughputTokensPerSecond: number | null;
  perAgentThroughputTokensPerSecond: number | null;
  ttftMedianSeconds: number | null;
  ttftP95Seconds: number | null;
  interTokenMedianMs: number | null;
  interTokenP95Ms: number | null;
  endToEndLatencyP95Seconds: number | null;
  queueDepthMax: number | null;
  queueWaitP95Seconds: number | null;
  maxConcurrentRequests: number | null;
  maxConcurrentSessions: number | null;
  promptProcessingTokensPerSecond: number | null;
  prefixCacheHitRate: number | null;
  kvCacheUtilizationMax: number | null;
  kvCacheEvictions: number | null;
  contextLengths: {
    p50: number | null;
    p95: number | null;
    max: number | null;
  };
  gpuTelemetry: {
    utilizationPercent: number | null;
    vramTotalGiB: number | null;
    vramUsedGiB: number | null;
    vramWeightsGiB: number | null;
    vramKvCacheGiB: number | null;
    powerWatts: number | null;
    temperatureC: number | null;
    hostSwapMiB: number | null;
    strictGpuResidentVerified: boolean;
  };
  requestFailures: number;
  oomErrors: number;
  totalRequests: number;
}

export interface EngineeringOutcomeMetrics {
  tasksAttempted: number;
  completedIndependently: number;
  completedAfterRetries: number;
  requiredCloudAssistance: number;
  incorrectOrIncomplete: number;
  introducedRegressions: number;
  failedSpecifications: number;
  ciPassRate: number | null;
  toolCallSuccessRate: number | null;
  totalRetries: number;
  cloudEscalationRate: number | null;
  cloudComparisonBaselineSuccessRate: number | null;
}

export interface ExperimentEvidence {
  lease: RentalLease;
  generatedAt: string;
  gpuHoursElapsed: number;
  production: ProductionInferenceMetrics;
  engineering: EngineeringOutcomeMetrics;
  benchmarks: BenchmarkResult[];
  evaluations: EvaluationResult[];
  hostEnvironmentNote?: string;
}

export interface PublishedComparisonRow {
  metric: string;
  concurrency: number;
  contextTokens: number | null;
  publishedTokensPerSecond: number;
  measuredTokensPerSecond: number | null;
  achievementRatio: number | null;
  achievementBand: '<25%' | '25%' | '50%' | '75%' | '100%+' | 'unknown';
  basis: EvidenceBasis;
}

export interface DecisionAnswer {
  number: number;
  question: string;
  answer: string;
  basis: EvidenceBasis[];
}

export interface ExperimentDecisionReport {
  version: 1;
  generatedAt: string;
  leaseId: string;
  hardwareName: string;
  model: string;
  provider: string;
  epistemicLegend: Record<EvidenceBasis, string>;
  costSummary: {
    actualSpendUsd: number;
    maxBudgetUsd: number;
    gpuHoursElapsed: number;
    successfulTasks: number;
    tasksPerGpuHour: number | null;
    tasksPerDollar: number | null;
  };
  residencySummary: {
    verified: boolean;
    vramTotalGiB: number | null;
    vramUsedGiB: number | null;
    vramWeightsGiB: number | null;
    vramKvCacheGiB: number | null;
    hostSwapMiB: number | null;
  };
  publishedComparison: PublishedComparisonRow[];
  overallPublishedAchievementRatio: number | null;
  overallPublishedAchievementBand:
    '<25%' | '25%' | '50%' | '75%' | '100%+' | 'unknown';
  inferenceMetrics: ProductionInferenceMetrics;
  engineeringMetrics: EngineeringOutcomeMetrics;
  primaryBottleneck: {
    category:
      'intelligence' | 'context' | 'throughput' | 'reliability' | 'unknown';
    rationale: string;
    basis: EvidenceBasis;
  };
  rentedVsPhysicalCaveats: string[];
  questions: DecisionAnswer[];
  recommendation: {
    option:
      | '1x-rtx-5090'
      | '2x-rtx-5090'
      | '3x-rtx-5090'
      | '1x-rtx-pro-6000'
      | 'heterogeneous-fleet'
      | 'insufficient-evidence';
    summary: string;
    basis: EvidenceBasis[];
  };
}

export function classifyAchievementBand(
  ratio: number | null
): PublishedComparisonRow['achievementBand'] {
  if (ratio === null || !Number.isFinite(ratio)) return 'unknown';
  if (ratio >= 1.0) return '100%+';
  if (ratio >= 0.75) return '75%';
  if (ratio >= 0.5) return '50%';
  if (ratio >= 0.25) return '25%';
  return '<25%';
}

function buildComparisonRow(input: {
  metric: PublishedComparisonRow['metric'];
  concurrency: number;
  contextTokens: number | null;
  publishedTokensPerSecond: number;
  measuredTokensPerSecond: number | null;
}): PublishedComparisonRow {
  const ratio =
    input.measuredTokensPerSecond !== null && input.publishedTokensPerSecond > 0
      ? round3(input.measuredTokensPerSecond / input.publishedTokensPerSecond)
      : null;
  return {
    metric: input.metric,
    concurrency: input.concurrency,
    contextTokens: input.contextTokens,
    publishedTokensPerSecond: input.publishedTokensPerSecond,
    measuredTokensPerSecond: input.measuredTokensPerSecond,
    achievementRatio: ratio,
    achievementBand: classifyAchievementBand(ratio),
    basis: input.measuredTokensPerSecond !== null ? 'measured' : 'published',
  };
}

function rowsForPublishedEntry(
  pub: Assumptions['published'][number],
  benchmarks: readonly BenchmarkResult[],
  target: { hardware: string; model: string }
): PublishedComparisonRow[] {
  const concurrency = pub.concurrency ?? 1;
  const matched = bestBenchmarkMatch(benchmarks, {
    ...target,
    concurrency,
    promptTokens: pub.promptTokens,
  });
  const rows: PublishedComparisonRow[] = [];
  if (pub.outputTokensPerSecond !== null) {
    rows.push(
      buildComparisonRow({
        metric: pub.decode ? 'decode_tok_s' : 'aggregate_output_tok_s',
        concurrency,
        contextTokens: pub.promptTokens,
        publishedTokensPerSecond: pub.outputTokensPerSecond,
        measuredTokensPerSecond:
          matched?.decodeTokensPerSecond ??
          matched?.outputTokensPerSecond ??
          null,
      })
    );
  }
  if (pub.promptTokensPerSecond !== null) {
    rows.push(
      buildComparisonRow({
        metric: 'cold_prefill_tok_s',
        concurrency,
        contextTokens: pub.promptTokens,
        publishedTokensPerSecond: pub.promptTokensPerSecond,
        measuredTokensPerSecond: matched?.promptTokensPerSecond ?? null,
      })
    );
  }
  return rows;
}

export function compareAgainstPublished(
  evidence: ExperimentEvidence,
  assumptions: Assumptions
): PublishedComparisonRow[] {
  const recipe = modelRecipe(evidence.lease.model);
  const model = recipe?.assumptionsModel ?? evidence.lease.model;
  const hardware = evidence.lease.hardwareName;

  return assumptions.published
    .filter(
      (entry) =>
        entry.hardware === hardware &&
        entry.model === model &&
        entry.gpus === 1 &&
        entry.offload === 'none'
    )
    .flatMap((pub) =>
      rowsForPublishedEntry(pub, evidence.benchmarks, { hardware, model })
    );
}

function promptContextMatches(
  measured: number | null | undefined,
  published: number | null
): boolean {
  if (published === null) return true;
  if (measured === null || measured === undefined || measured <= 0)
    return false;
  return Math.abs(measured - published) / Math.max(measured, published) <= 0.1;
}

function bestBenchmarkMatch(
  benchmarks: readonly BenchmarkResult[],
  target: {
    hardware: string;
    model: string;
    concurrency: number;
    promptTokens: number | null;
  }
): BenchmarkResult | undefined {
  const same = benchmarks.filter(
    (entry) =>
      entry.hardware === target.hardware &&
      entry.model === target.model &&
      entry.concurrency === target.concurrency &&
      promptContextMatches(entry.promptTokens, target.promptTokens)
  );
  if (!same.length) return undefined;
  if (target.promptTokens === null) return same[0];
  const wanted = target.promptTokens;
  return same.sort(
    (a, b) =>
      Math.abs((a.promptTokens ?? 0) - wanted) -
      Math.abs((b.promptTokens ?? 0) - wanted)
  )[0];
}

interface ReportMetricsSummary {
  successfulTasks: number;
  tasksPerGpuHour: number | null;
  tasksPerDollar: number | null;
  independentRate: number | null;
  totalSuccessRate: number | null;
  overallRatio: number | null;
  overallBand: PublishedComparisonRow['achievementBand'];
}

function summarizeReportMetrics(
  evidence: ExperimentEvidence,
  comparison: readonly PublishedComparisonRow[]
): ReportMetricsSummary {
  const { lease, engineering } = evidence;
  const measuredRatios = comparison
    .map((row) => row.achievementRatio)
    .filter((value): value is number => value !== null);
  const overallRatio = measuredRatios.length
    ? round3(
        measuredRatios.reduce((sum, value) => sum + value, 0) /
          measuredRatios.length
      )
    : null;
  const successfulTasks =
    engineering.completedIndependently + engineering.completedAfterRetries;
  const attempted = engineering.tasksAttempted;
  return {
    successfulTasks,
    tasksPerGpuHour:
      evidence.gpuHoursElapsed > 0
        ? round3(successfulTasks / evidence.gpuHoursElapsed)
        : null,
    tasksPerDollar:
      lease.actualSpendUsd > 0
        ? round3(successfulTasks / lease.actualSpendUsd)
        : null,
    independentRate:
      attempted > 0 ? engineering.completedIndependently / attempted : null,
    totalSuccessRate: attempted > 0 ? successfulTasks / attempted : null,
    overallRatio,
    overallBand: classifyAchievementBand(overallRatio),
  };
}

function answerUsefulness(
  engineering: EngineeringOutcomeMetrics,
  metrics: ReportMetricsSummary,
  bottleneck: ExperimentDecisionReport['primaryBottleneck']
): DecisionAnswer {
  const question =
    'Is an RTX 5090 sufficiently useful for my actual professional engineering workload?';
  if (engineering.tasksAttempted === 0)
    return {
      number: 1,
      question,
      answer:
        'Unknown: no evaluated or production engineering tasks have completed yet.',
      basis: ['unknown'],
    };
  const ciOk = engineering.ciPassRate === null || engineering.ciPassRate >= 0.8;
  const useful = metrics.totalSuccessRate! >= 0.7 && ciOk;
  const summary = `${metrics.successfulTasks}/${engineering.tasksAttempted} tasks (${pct(metrics.totalSuccessRate!)})`;
  return {
    number: 1,
    question,
    answer: useful
      ? `Yes for routine/bounded tasks: ${summary} succeeded (${pct(metrics.independentRate!)} independently), at ${metrics.tasksPerGpuHour ?? 0} tasks/GPU-hr.`
      : `Limited utility: only ${summary} succeeded without escalation; primary bottleneck is ${bottleneck.category}.`,
    basis: ['measured', 'derived'],
  };
}

function answerMulti5090(
  bottleneck: ExperimentDecisionReport['primaryBottleneck']
): DecisionAnswer {
  const question =
    'Would additional independent RTX 5090 replicas resolve the observed bottlenecks?';
  if (bottleneck.category === 'throughput')
    return {
      number: 7,
      question,
      answer:
        'Partially: additional independent RTX 5090 replicas add parallel slots and aggregate KV pools without linear extrapolation, addressing queueing/concurrency stalls—but cannot increase single-stream speed, single-replica KV headroom, or model intelligence.',
      basis: ['derived', 'simulated'],
    };
  if (bottleneck.category === 'unknown')
    return {
      number: 7,
      question,
      answer:
        'Unknown: gather measured bottleneck evidence first; do not assume linear multi-GPU scaling.',
      basis: ['unknown'],
    };
  return {
    number: 7,
    question,
    answer: `No: the primary bottleneck is ${bottleneck.category}, which adding independent 32 GB replicas cannot fix because each replica still shares the same model intelligence and per-GPU 32 GB VRAM cap.`,
    basis: ['derived', 'simulated'],
  };
}

function answerCloudQuestions(
  evidence: ExperimentEvidence,
  metrics: ReportMetricsSummary
): [DecisionAnswer, DecisionAnswer, DecisionAnswer] {
  const { lease, production, engineering } = evidence;
  const { independentRate, totalSuccessRate, tasksPerGpuHour, tasksPerDollar } =
    metrics;
  const displacement: DecisionAnswer = {
    number: 4,
    question:
      'How much cloud inference can it displace without reducing engineering quality?',
    answer:
      independentRate === null
        ? 'Unknown: run controlled historical task evaluations and live production tracking first.'
        : `Measured independent completion rate is ${pct(independentRate)} with ${engineering.introducedRegressions} regressions and cloud escalation rate ${fmtPct(engineering.cloudEscalationRate)}. Safe displacement is bounded by the share of tasks matching that verified quality bar.`,
    basis: independentRate !== null ? ['measured', 'derived'] : ['unknown'],
  };
  const additional: DecisionAnswer = {
    number: 5,
    question:
      'How much additional engineering throughput can it provide while retaining existing cloud subscriptions?',
    answer:
      tasksPerGpuHour === null
        ? 'Unknown: insufficient elapsed GPU-hours with completed tasks.'
        : `Derived ${tasksPerGpuHour} successful tasks per GPU-hour (${tasksPerDollar ?? 0} tasks/$ at actual spend $${lease.actualSpendUsd.toFixed(2)}) for parallel background work, test generation, and cloud-planned execution while preserving cloud quotas for complex planning.`,
    basis: tasksPerGpuHour !== null ? ['measured', 'derived'] : ['unknown'],
  };
  const standalone: DecisionAnswer = {
    number: 6,
    question:
      'How useful is it when cloud inference is completely unavailable?',
    answer:
      independentRate === null
        ? 'Unknown until independent task completion without cloud escalation is measured.'
        : `Can sustain standalone engineering on ${pct(independentRate)} of evaluated tasks independently (${pct(totalSuccessRate!)} with retries) at ${fmtNum(production.outputTokensPerSecond)} tok/s output; tasks requiring higher reasoning intelligence still stall without cloud fallback.`,
    basis: independentRate !== null ? ['measured', 'derived'] : ['unknown'],
  };
  return [displacement, additional, standalone];
}

function buildDecisionQuestions(
  evidence: ExperimentEvidence,
  metrics: ReportMetricsSummary,
  bottleneck: ExperimentDecisionReport['primaryBottleneck'],
  recommendation: ExperimentDecisionReport['recommendation']
): DecisionAnswer[] {
  const { production, engineering } = evidence;
  const sustainedAgents = production.maxConcurrentSessions;
  const proHelps =
    bottleneck.category === 'context' || bottleneck.category === 'intelligence';
  return [
    answerUsefulness(engineering, metrics, bottleneck),
    {
      number: 2,
      question: 'How many productive coding agents can it sustain?',
      answer:
        sustainedAgents === null
          ? 'Unknown until concurrent production sessions or controlled concurrency sweeps run.'
          : `Measured up to ${sustainedAgents} concurrent agent sessions (max ${production.maxConcurrentRequests ?? 'unknown'} concurrent requests, p95 TTFT ${fmtSec(production.ttftP95Seconds)}, KV utilization max ${fmtPct(production.kvCacheUtilizationMax)}, ${production.oomErrors} OOM errors).`,
      basis: sustainedAgents !== null ? ['measured'] : ['unknown'],
    },
    {
      number: 3,
      question:
        'Is inference throughput, model intelligence, context capacity or another resource the primary bottleneck?',
      answer: `${bottleneck.category}: ${bottleneck.rationale}`,
      basis: [bottleneck.basis],
    },
    ...answerCloudQuestions(evidence, metrics),
    answerMulti5090(bottleneck),
    {
      number: 8,
      question:
        'Would an RTX PRO 6000 resolve limitations that additional 5090s cannot?',
      answer: proHelps
        ? 'Yes, potentially: 96 GB ECC VRAM unlocks larger KV-cache pools (for deep 256K–1M multi-agent contexts without eviction) and strictly GPU-resident larger models such as Qwen4-35B-A3B-FP8 (60.2 GB weights) that cannot fit a 32 GB RTX 5090 without offloading. Validate by repeating this workflow with --gpu rtx-pro-6000-workstation.'
        : 'An RTX PRO 6000 (96 GB VRAM) expands single-replica KV capacity and unlocks 60–80 GB models impossible on 32 GB cards; validate directly on rented PRO 6000 hardware before purchasing.',
      basis: ['derived', 'published'],
    },
    {
      number: 9,
      question:
        'What is the evidence-based recommendation between one, two or three RTX 5090s, one RTX PRO 6000, and a heterogeneous fleet?',
      answer: `${recommendation.option}: ${recommendation.summary}`,
      basis: recommendation.basis,
    },
  ];
}

export function buildExperimentDecisionReport(
  evidence: ExperimentEvidence,
  assumptions: Assumptions
): ExperimentDecisionReport {
  const { lease, production, engineering } = evidence;
  const comparison = compareAgainstPublished(evidence, assumptions);
  const metrics = summarizeReportMetrics(evidence, comparison);
  const bottleneck = diagnoseBottleneck(
    production,
    engineering,
    metrics.independentRate,
    metrics.overallRatio
  );
  const recommendation = decideHardwareRecommendation(
    evidence,
    bottleneck,
    metrics
  );
  const caveats = [
    `Rented host (${lease.provider}, ${lease.region}, ${lease.virtualization}) may differ from physical homelab hardware in CPU single-thread speed, PCIe generation/lanes, NVMe throughput, and WAN/tailnet RTT.`,
    'Multi-GPU scaling is NOT extrapolated linearly: independent replica capacity depends on session affinity, prompt cache locality, and burst concurrency measured in replay.',
    evidence.hostEnvironmentNote ??
      'Separate token generation speed from engineering completion rate; fast tokens with high rework or regressions do not displace cloud inference.',
  ];
  const questions = buildDecisionQuestions(
    evidence,
    metrics,
    bottleneck,
    recommendation
  );

  return {
    version: 1,
    generatedAt: evidence.generatedAt,
    leaseId: lease.id,
    hardwareName: lease.hardwareName,
    model: lease.model,
    provider: lease.provider,
    epistemicLegend: {
      measured: 'Directly observed on the rented GPU during this experiment.',
      derived:
        'Computed from measured observations and actual rental expenditure.',
      simulated:
        'Modeled from homelab workload replay against recorded traces.',
      published:
        'Claimed by upstream model/benchmark publishers; not yet re-verified locally.',
      unknown:
        'Insufficient evidence recorded; never guessed or substituted with zero.',
    },
    costSummary: {
      actualSpendUsd: lease.actualSpendUsd,
      maxBudgetUsd: lease.maxBudgetUsd,
      gpuHoursElapsed: round2(evidence.gpuHoursElapsed),
      successfulTasks: metrics.successfulTasks,
      tasksPerGpuHour: metrics.tasksPerGpuHour,
      tasksPerDollar: metrics.tasksPerDollar,
    },
    residencySummary: {
      verified: production.gpuTelemetry.strictGpuResidentVerified,
      vramTotalGiB: production.gpuTelemetry.vramTotalGiB,
      vramUsedGiB: production.gpuTelemetry.vramUsedGiB,
      vramWeightsGiB: production.gpuTelemetry.vramWeightsGiB,
      vramKvCacheGiB: production.gpuTelemetry.vramKvCacheGiB,
      hostSwapMiB: production.gpuTelemetry.hostSwapMiB,
    },
    publishedComparison: comparison,
    overallPublishedAchievementRatio: metrics.overallRatio,
    overallPublishedAchievementBand: metrics.overallBand,
    inferenceMetrics: production,
    engineeringMetrics: engineering,
    primaryBottleneck: bottleneck,
    rentedVsPhysicalCaveats: caveats,
    questions,
    recommendation,
  };
}

function hasContextPressure(production: ProductionInferenceMetrics): boolean {
  return (
    production.oomErrors > 0 ||
    (production.kvCacheUtilizationMax !== null &&
      production.kvCacheUtilizationMax >= 0.92) ||
    (production.kvCacheEvictions ?? 0) > 10
  );
}

function hasReliabilityGap(
  production: ProductionInferenceMetrics,
  engineering: EngineeringOutcomeMetrics
): boolean {
  return (
    production.requestFailures > Math.max(2, production.totalRequests * 0.05) ||
    (engineering.toolCallSuccessRate !== null &&
      engineering.toolCallSuccessRate < 0.85)
  );
}

function hasIntelligenceGap(
  production: ProductionInferenceMetrics,
  independentRate: number | null
): boolean {
  const usableSpeed =
    production.outputTokensPerSecond === null ||
    production.outputTokensPerSecond >= 40;
  return independentRate !== null && independentRate < 0.5 && usableSpeed;
}

function hasThroughputSaturation(
  production: ProductionInferenceMetrics,
  achievementRatio: number | null
): boolean {
  return (
    (production.queueWaitP95Seconds !== null &&
      production.queueWaitP95Seconds > 5) ||
    (production.ttftP95Seconds !== null && production.ttftP95Seconds > 30) ||
    (achievementRatio !== null && achievementRatio < 0.5)
  );
}

function diagnoseBottleneck(
  production: ProductionInferenceMetrics,
  engineering: EngineeringOutcomeMetrics,
  independentRate: number | null,
  achievementRatio: number | null
): ExperimentDecisionReport['primaryBottleneck'] {
  if (
    production.totalRequests === 0 &&
    engineering.tasksAttempted === 0 &&
    achievementRatio === null
  ) {
    return {
      category: 'unknown',
      rationale:
        'No production traffic, sweeps, or evaluated tasks recorded yet.',
      basis: 'unknown',
    };
  }
  if (hasContextPressure(production)) {
    return {
      category: 'context',
      rationale: `KV cache pressure observed (${production.oomErrors} OOMs, max KV utilization ${fmtPct(production.kvCacheUtilizationMax)}, ${production.kvCacheEvictions ?? 0} evictions).`,
      basis: 'measured',
    };
  }
  if (hasReliabilityGap(production, engineering)) {
    return {
      category: 'reliability',
      rationale: `High request failure (${production.requestFailures}/${production.totalRequests}) or tool-calling reliability gap (${fmtPct(engineering.toolCallSuccessRate)}).`,
      basis: 'measured',
    };
  }
  if (hasIntelligenceGap(production, independentRate)) {
    return {
      category: 'intelligence',
      rationale: `Inference speed is usable (${fmtNum(production.outputTokensPerSecond)} tok/s), but independent engineering completion is ${pct(independentRate!)} with ${engineering.introducedRegressions} regressions and ${engineering.failedSpecifications} spec failures.`,
      basis: 'measured',
    };
  }
  if (hasThroughputSaturation(production, achievementRatio)) {
    return {
      category: 'throughput',
      rationale: `Queueing or latency saturation observed (p95 wait ${fmtSec(production.queueWaitP95Seconds)}, p95 TTFT ${fmtSec(production.ttftP95Seconds)}, published speed achievement ${classifyAchievementBand(achievementRatio)}).`,
      basis: 'measured',
    };
  }
  return {
    category: 'throughput',
    rationale:
      'No severe context, reliability, or intelligence failure detected; concurrency headroom is the governing scaling dimension.',
    basis: 'derived',
  };
}

function needsMultiReplicaThroughput(
  evidence: ExperimentEvidence,
  bottleneck: ExperimentDecisionReport['primaryBottleneck'],
  totalSuccessRate: number | null
): boolean {
  return (
    bottleneck.category === 'throughput' &&
    totalSuccessRate !== null &&
    totalSuccessRate >= 0.7 &&
    (evidence.production.queueWaitP95Seconds ?? 0) > 5
  );
}

function meetsSingle5090Bar(metrics: ReportMetricsSummary): boolean {
  return (
    metrics.independentRate !== null &&
    metrics.independentRate >= 0.65 &&
    (metrics.overallRatio === null || metrics.overallRatio >= 0.5)
  );
}

function decideHardwareRecommendation(
  evidence: ExperimentEvidence,
  bottleneck: ExperimentDecisionReport['primaryBottleneck'],
  metrics: ReportMetricsSummary
): ExperimentDecisionReport['recommendation'] {
  if (
    evidence.engineering.tasksAttempted < 5 &&
    evidence.benchmarks.length === 0
  ) {
    return {
      option: 'insufficient-evidence',
      summary:
        'Collect at least one controlled benchmark sweep and 5+ evaluated engineering tasks before committing to a hardware purchase.',
      basis: ['unknown'],
    };
  }
  if (
    bottleneck.category === 'context' ||
    bottleneck.category === 'intelligence'
  ) {
    return {
      option: '1x-rtx-pro-6000',
      summary: `Observed ${bottleneck.category} bottleneck on ${evidence.lease.hardwareName} cannot be solved by stacking 32 GB cards; evaluate 1x RTX PRO 6000 Blackwell Workstation (96 GB VRAM) to unlock larger KV pools and 60B-class FP8/NVFP4 models.`,
      basis: ['measured', 'derived'],
    };
  }
  if (
    needsMultiReplicaThroughput(evidence, bottleneck, metrics.totalSuccessRate)
  ) {
    return {
      option: '2x-rtx-5090',
      summary: `Model quality meets engineering bar (${pct(metrics.totalSuccessRate!)} success) while queueing saturates a single replica; 2x independent RTX 5090 replicas relieve concurrency without paying workstation VRAM premiums (validate non-linear multi-replica gain via replay before buying a third).`,
      basis: ['measured', 'derived', 'simulated'],
    };
  }
  if (meetsSingle5090Bar(metrics)) {
    return {
      option: '1x-rtx-5090',
      summary: `Single RTX 5090 meets quality (${pct(metrics.independentRate!)} independent, ${pct(metrics.totalSuccessRate!)} overall) and latency targets without KV exhaustion; start with 1x RTX 5090 paired with cloud subscriptions for hard planning.`,
      basis: ['measured', 'derived'],
    };
  }
  return {
    option: 'heterogeneous-fleet',
    summary:
      'Mixed results suggest pairing cloud reasoning with targeted local capacity, or combining one high-VRAM card (RTX PRO 6000) for deep-context tasks with an RTX 5090 for high-volume routine agent turns.',
    basis: ['measured', 'derived'],
  };
}

export function renderExperimentMarkdown(
  report: ExperimentDecisionReport
): string {
  const lines: string[] = [
    `# Cloud GPU Experiment & Hardware Purchasing Decision Report`,
    '',
    `- **Lease ID:** ${report.leaseId}`,
    `- **Hardware:** ${report.hardwareName} (${report.provider})`,
    `- **Model:** ${report.model}`,
    `- **Generated:** ${report.generatedAt}`,
    `- **Actual Expenditure:** $${report.costSummary.actualSpendUsd.toFixed(2)} / $${report.costSummary.maxBudgetUsd.toFixed(2)} max budget (${report.costSummary.gpuHoursElapsed} GPU-hours)`,
    `- **Published Speed Achievement:** ${report.overallPublishedAchievementBand} (${report.overallPublishedAchievementRatio !== null ? `${Math.round(report.overallPublishedAchievementRatio * 100)}%` : 'unknown'})`,
    `- **Primary Bottleneck:** ${report.primaryBottleneck.category} [${report.primaryBottleneck.basis}] — ${report.primaryBottleneck.rationale}`,
    `- **Recommendation:** \`${report.recommendation.option}\` [${report.recommendation.basis.join(', ')}] — ${report.recommendation.summary}`,
    '',
    '## GPU Residency & Memory Allocation [measured]',
    '',
    `- Strict GPU residency verified (zero CPU/disk offload, single GPU): ${report.residencySummary.verified ? 'yes' : 'no / unverified'}`,
    `- VRAM total / used: ${fmtGib(report.residencySummary.vramTotalGiB)} / ${fmtGib(report.residencySummary.vramUsedGiB)}`,
    `- Model + drafter weights: ${fmtGib(report.residencySummary.vramWeightsGiB)}`,
    `- KV cache allocation: ${fmtGib(report.residencySummary.vramKvCacheGiB)}`,
    `- Host process swap: ${report.residencySummary.hostSwapMiB === null ? 'unknown' : `${report.residencySummary.hostSwapMiB} MiB`}`,
    '',
    '## Measured vs Published Performance',
    '',
    '| Metric | Concurrency | Context | Published (tok/s) | Measured (tok/s) | Ratio | Band | Basis |',
    '| --- | ---: | ---: | ---: | ---: | ---: | --- | --- |',
    ...report.publishedComparison.map(
      (row) =>
        `| ${row.metric} | ${row.concurrency} | ${row.contextTokens ?? 'any'} | ${row.publishedTokensPerSecond} | ${row.measuredTokensPerSecond ?? 'unknown'} | ${row.achievementRatio !== null ? `${Math.round(row.achievementRatio * 100)}%` : 'unknown'} | ${row.achievementBand} | ${row.basis} |`
    ),
    '',
    '## Production Inference Telemetry vs Engineering Quality',
    '',
    '### Inference Performance [measured]',
    `- Input / output throughput: ${fmtNum(report.inferenceMetrics.inputTokensPerSecond)} / ${fmtNum(report.inferenceMetrics.outputTokensPerSecond)} tok/s`,
    `- Aggregate / per-agent throughput: ${fmtNum(report.inferenceMetrics.aggregateThroughputTokensPerSecond)} / ${fmtNum(report.inferenceMetrics.perAgentThroughputTokensPerSecond)} tok/s`,
    `- TTFT median / p95: ${fmtSec(report.inferenceMetrics.ttftMedianSeconds)} / ${fmtSec(report.inferenceMetrics.ttftP95Seconds)}`,
    `- Inter-token latency median / p95: ${fmtMs(report.inferenceMetrics.interTokenMedianMs)} / ${fmtMs(report.inferenceMetrics.interTokenP95Ms)}`,
    `- Prefix-cache hit rate / KV utilization max / evictions: ${fmtPct(report.inferenceMetrics.prefixCacheHitRate)} / ${fmtPct(report.inferenceMetrics.kvCacheUtilizationMax)} / ${report.inferenceMetrics.kvCacheEvictions ?? 'unknown'}`,
    `- Failures / OOM errors: ${report.inferenceMetrics.requestFailures} / ${report.inferenceMetrics.oomErrors} (of ${report.inferenceMetrics.totalRequests} requests)`,
    '',
    '### Engineering Effectiveness [measured / derived]',
    `- Tasks attempted: ${report.engineeringMetrics.tasksAttempted}`,
    `- Completed independently / after retries: ${report.engineeringMetrics.completedIndependently} / ${report.engineeringMetrics.completedAfterRetries}`,
    `- Required cloud assistance / escalations: ${report.engineeringMetrics.requiredCloudAssistance} (${fmtPct(report.engineeringMetrics.cloudEscalationRate)})`,
    `- Incorrect or incomplete / regressions / spec failures: ${report.engineeringMetrics.incorrectOrIncomplete} / ${report.engineeringMetrics.introducedRegressions} / ${report.engineeringMetrics.failedSpecifications}`,
    `- CI success rate / tool-calling reliability: ${fmtPct(report.engineeringMetrics.ciPassRate)} / ${fmtPct(report.engineeringMetrics.toolCallSuccessRate)}`,
    `- Successful tasks per GPU-hour / per dollar: ${report.costSummary.tasksPerGpuHour ?? 'unknown'} / ${report.costSummary.tasksPerDollar ?? 'unknown'}`,
    '',
    '## Hardware Purchasing Decision Questions',
    '',
    ...report.questions.map(
      (q) =>
        `### ${q.number}. ${q.question}\n**Basis:** ${q.basis.join(', ')}\n\n${q.answer}\n`
    ),
    '## Methodological Caveats',
    '',
    ...report.rentedVsPhysicalCaveats.map((line) => `- ${line}`),
    '',
  ];
  return lines.join('\n');
}

const pct = (value: number): string => `${Math.round(value * 100)}%`;
const fmtPct = (value: number | null): string =>
  value === null ? 'unknown' : `${Math.round(value * 100)}%`;
const fmtSec = (value: number | null): string =>
  value === null ? 'unknown' : `${round2(value)} s`;
const fmtMs = (value: number | null): string =>
  value === null ? 'unknown' : `${round2(value)} ms`;
const fmtNum = (value: number | null): string =>
  value === null ? 'unknown' : `${round2(value)}`;
const fmtGib = (value: number | null): string =>
  value === null ? 'unknown' : `${round2(value)} GiB`;
const round2 = (value: number): number => Math.round(value * 100) / 100;
const round3 = (value: number): number => Math.round(value * 1000) / 1000;
