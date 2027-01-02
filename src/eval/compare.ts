import { lengthName } from '../workload/memory';
import {
  EVAL_COMPARE_SCHEMA_VERSION,
  type ComparisonReport,
  type ConfounderFinding,
  type EvalBundle,
  type MetricDelta,
  type RunComparisonEntry,
  type RunSummary,
  type SweepComparisonRow,
} from './types';

interface MetricSpec {
  key: keyof RunSummary;
  label: string;
  unit: string;
  direction: MetricDelta['direction'];
}

const METRICS: readonly MetricSpec[] = [
  {
    key: 'outputTokensPerSecond',
    label: 'Output throughput',
    unit: 'tok/s',
    direction: 'higher_is_better',
  },
  {
    key: 'decodeTokensPerSecond',
    label: 'Aggregate decode',
    unit: 'tok/s',
    direction: 'higher_is_better',
  },
  {
    key: 'promptTokensPerSecond',
    label: 'Cold prefill',
    unit: 'tok/s',
    direction: 'higher_is_better',
  },
  {
    key: 'ttftMedianSeconds',
    label: 'TTFT median',
    unit: 's',
    direction: 'lower_is_better',
  },
  {
    key: 'ttftP95Seconds',
    label: 'TTFT p95',
    unit: 's',
    direction: 'lower_is_better',
  },
  {
    key: 'itlMedianMs',
    label: 'ITL median',
    unit: 'ms',
    direction: 'lower_is_better',
  },
  {
    key: 'itlP95Ms',
    label: 'ITL p95',
    unit: 'ms',
    direction: 'lower_is_better',
  },
  {
    key: 'prefixCacheHitRate',
    label: 'Prefix cache hit rate',
    unit: 'ratio',
    direction: 'higher_is_better',
  },
  {
    key: 'prefixSpeedup',
    label: 'Prefix TTFT speedup',
    unit: 'x',
    direction: 'higher_is_better',
  },
  {
    key: 'qualityPassRate',
    label: 'Quality pass rate',
    unit: 'ratio',
    direction: 'higher_is_better',
  },
  {
    key: 'toolCallPassRate',
    label: 'Tool-calling pass rate',
    unit: 'ratio',
    direction: 'higher_is_better',
  },
  {
    key: 'codingPassRate',
    label: 'Coding pass rate',
    unit: 'ratio',
    direction: 'higher_is_better',
  },
  {
    key: 'reasoningPassRate',
    label: 'Reasoning pass rate',
    unit: 'ratio',
    direction: 'higher_is_better',
  },
  {
    key: 'tasksResolvedRate',
    label: 'PR tasks resolved',
    unit: 'ratio',
    direction: 'higher_is_better',
  },
  {
    key: 'peakGpuTempC',
    label: 'Peak GPU temp',
    unit: '°C',
    direction: 'lower_is_better',
  },
  {
    key: 'steadyStateGpuTempC',
    label: 'Steady-state GPU temp',
    unit: '°C',
    direction: 'lower_is_better',
  },
  {
    key: 'minTLimitHeadroomC',
    label: 'Min T.Limit headroom',
    unit: '°C',
    direction: 'higher_is_better',
  },
  {
    key: 'meanPowerWatts',
    label: 'Mean GPU power',
    unit: 'W',
    direction: 'neutral',
  },
  {
    key: 'maxFanPercent',
    label: 'Max fan speed',
    unit: '%',
    direction: 'lower_is_better',
  },
  {
    key: 'maxFanRpm',
    label: 'Max fan RPM',
    unit: 'RPM',
    direction: 'lower_is_better',
  },
  {
    key: 'anyThermalThrottleSeconds',
    label: 'Thermal throttle time',
    unit: 's',
    direction: 'lower_is_better',
  },
  {
    key: 'anyPowerThrottleSeconds',
    label: 'Power throttle time',
    unit: 's',
    direction: 'lower_is_better',
  },
  {
    key: 'throughputRetention',
    label: 'Soak throughput retention',
    unit: 'ratio',
    direction: 'higher_is_better',
  },
  {
    key: 'cooldownTimeToHalfDropSeconds',
    label: 'Cooldown t50',
    unit: 's',
    direction: 'lower_is_better',
  },
  {
    key: 'peakMemoryGiB',
    label: 'Peak GPU memory',
    unit: 'GiB',
    direction: 'lower_is_better',
  },
];

function numericValue(
  summary: RunSummary,
  key: keyof RunSummary
): number | null {
  const val = summary[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

function computeDeltas(
  baseline: RunSummary,
  candidate: RunSummary
): MetricDelta[] {
  const deltas: MetricDelta[] = [];
  for (const spec of METRICS) {
    const base = numericValue(baseline, spec.key);
    const cand = numericValue(candidate, spec.key);
    if (base === null && cand === null) continue;
    const delta =
      base !== null && cand !== null ? Number((cand - base).toFixed(4)) : null;
    const deltaPercent =
      base !== null && cand !== null && base !== 0
        ? Number((((cand - base) / Math.abs(base)) * 100).toFixed(2))
        : null;
    deltas.push({
      metric: spec.key,
      unit: spec.unit,
      direction: spec.direction,
      baseline: base,
      candidate: cand,
      delta,
      deltaPercent,
    });
  }
  return deltas;
}

function qualityCiOverlaps(a: EvalBundle, b: EvalBundle): boolean | null {
  const qa = a.quality;
  const qb = b.quality;
  if (
    !qa ||
    !qb ||
    qa.wilsonLow95 === null ||
    qa.wilsonHigh95 === null ||
    qb.wilsonLow95 === null ||
    qb.wilsonHigh95 === null
  ) {
    return null;
  }
  return qa.wilsonLow95 <= qb.wilsonHigh95 && qb.wilsonLow95 <= qa.wilsonHigh95;
}

function buildSweepMatrix(
  bundles: readonly EvalBundle[]
): SweepComparisonRow[] {
  const keys = new Map<string, { context: number; concurrency: number }>();
  for (const bundle of bundles) {
    for (const cell of bundle.sweep?.cells ?? []) {
      const k = `${cell.context}:${cell.concurrency}`;
      keys.set(k, { context: cell.context, concurrency: cell.concurrency });
    }
  }
  return [...keys.values()]
    .sort((a, b) => a.context - b.context || a.concurrency - b.concurrency)
    .map(({ context, concurrency }) => {
      const decodeByRun: Record<string, number | null> = {};
      const prefillByRun: Record<string, number | null> = {};
      const ttftMedianByRun: Record<string, number | null> = {};
      for (const bundle of bundles) {
        const id = bundle.metadata.runId;
        const found = bundle.sweep?.cells.find(
          (c) => c.context === context && c.concurrency === concurrency
        );
        decodeByRun[id] = found?.decodeTokensPerSecond ?? null;
        prefillByRun[id] = found?.coldTokensPerSecond ?? null;
        ttftMedianByRun[id] = found?.cold?.firstToken?.median ?? null;
      }
      return {
        context,
        concurrency,
        decodeByRun,
        prefillByRun,
        ttftMedianByRun,
      };
    });
}

function checkThermalConfounders(
  bundles: readonly EvalBundle[],
  findings: ConfounderFinding[]
): void {
  const ambients = bundles
    .map((b) => ({
      id: b.metadata.runId,
      temp: b.thermal?.ambientDrift.baselineAmbientC ?? null,
    }))
    .filter(
      (entry): entry is { id: string; temp: number } => entry.temp !== null
    );

  if (ambients.length >= 2) {
    const temps = ambients.map((a) => a.temp);
    const spread = Number((Math.max(...temps) - Math.min(...temps)).toFixed(2));
    if (spread >= 2.0) {
      findings.push({
        id: 'ambient_temperature_mismatch',
        severity: 'warn',
        summary: `Baseline ambient temperature differs by ${spread}°C across runs.`,
        detail: ambients.map((a) => `${a.id}: ${a.temp}°C`).join(', '),
      });
    }
  }

  for (const b of bundles) {
    if (b.thermal?.ambientDrift.significantDrift) {
      findings.push({
        id: 'ambient_drift_during_run',
        severity: 'warn',
        summary: `Run "${b.metadata.runId}" experienced ambient/chassis temperature drift.`,
        detail: b.thermal.ambientDrift.warnings.join(' '),
      });
    }
    const throttle = b.summary.anyThermalThrottleSeconds ?? 0;
    if (throttle > 0) {
      findings.push({
        id: 'thermal_throttling_occurred',
        severity: 'warn',
        summary: `Run "${b.metadata.runId}" recorded ${throttle}s of thermal throttling.`,
        detail: 'Performance and clock measurements may be thermally limited.',
      });
    }
  }

  const powerCaps = [
    ...new Set(
      bundles
        .map(
          (b) =>
            b.thermal?.powerCapWatts ??
            b.metadata.hardware.gpus[0]?.powerLimitWatts ??
            null
        )
        .filter((v): v is number => v !== null)
    ),
  ];
  if (powerCaps.length > 1) {
    findings.push({
      id: 'power_cap_mismatch',
      severity: 'warn',
      summary: `GPU power caps differ across runs (${powerCaps.join(' W vs ')} W).`,
      detail: 'Compare thermals and throughput with power limits normalized.',
    });
  }
}

function checkConfigConfounders(
  bundles: readonly EvalBundle[],
  findings: ConfounderFinding[]
): void {
  const unique = (pick: (b: EvalBundle) => string | number | null) => [
    ...new Set(bundles.map(pick).filter((v) => v !== null && v !== '')),
  ];

  const models = unique((b) => b.metadata.model.name);
  if (models.length > 1) {
    findings.push({
      id: 'model_mismatch',
      severity: 'info',
      summary: `Different models compared: ${models.join(' vs ')}.`,
      detail: 'Expected for model comparison experiments.',
    });
  }

  const engines = unique(
    (b) =>
      `${b.metadata.software.engine.kind}${b.metadata.software.engine.version ? `@${b.metadata.software.engine.version}` : ''}`
  );
  if (engines.length > 1) {
    findings.push({
      id: 'engine_mismatch',
      severity: 'info',
      summary: `Different inference engines/versions compared: ${engines.join(' vs ')}.`,
      detail: 'Expected for engine comparison experiments.',
    });
  }

  const hardware = unique((b) => b.metadata.hardware.name);
  if (hardware.length > 1) {
    findings.push({
      id: 'hardware_mismatch',
      severity: 'info',
      summary: `Different hardware compared: ${hardware.join(' vs ')}.`,
      detail: 'Expected for hardware comparison experiments.',
    });
  }

  const concurrencies = unique((b) => b.metadata.config.concurrency);
  if (concurrencies.length > 1) {
    findings.push({
      id: 'concurrency_mismatch',
      severity: 'warn',
      summary: `Different concurrency settings compared: ${concurrencies.join(' vs ')}.`,
      detail:
        'Throughput and latency comparisons across different concurrency levels are not apples-to-apples.',
    });
  }

  const qualityDigests = unique((b) => b.quality?.setDigest ?? null);
  if (qualityDigests.length > 1) {
    findings.push({
      id: 'quality_set_mismatch',
      severity: 'warn',
      summary: 'Quality evaluations used different test case sets.',
      detail: `Set digests: ${qualityDigests.join(', ')}.`,
    });
  }
}

function checkIntegrityConfounders(
  bundles: readonly EvalBundle[],
  findings: ConfounderFinding[]
): void {
  for (const b of bundles) {
    const rules = b.metadata.software.engine.residencyRules;
    if (rules === 'violated') {
      findings.push({
        id: 'residency_violated',
        severity: 'warn',
        summary: `Run "${b.metadata.runId}" violated strict single-GPU residency.`,
        detail: b.metadata.software.engine.residencyReasons.join('; '),
      });
    }
    const failed = b.requests.filter((r) => !r.ok).length;
    if (failed > 0) {
      findings.push({
        id: 'endpoint_failures',
        severity: 'warn',
        summary: `Run "${b.metadata.runId}" had ${failed} failed request(s).`,
        detail:
          'Request errors can distort latency percentiles and throughput.',
      });
    }
  }
}

/** Compares two or more eval bundles against a baseline across performance,
 * quality, thermals and scientific confounder checks. */
export function compareBundles(
  bundles: readonly EvalBundle[],
  baselineRunId?: string
): ComparisonReport {
  if (bundles.length < 2) throw new Error('EVAL_COMPARE_NEEDS_TWO');
  const baseline = baselineRunId
    ? (bundles.find((b) => b.metadata.runId === baselineRunId) ?? bundles[0]!)
    : bundles[0]!;
  const ordered = [baseline, ...bundles.filter((b) => b !== baseline)];

  const runs: RunComparisonEntry[] = ordered.map((bundle) => ({
    runId: bundle.metadata.runId,
    model: bundle.metadata.model.name,
    engine: bundle.metadata.software.engine.kind,
    hardware: bundle.metadata.hardware.name,
    quantization: bundle.metadata.model.quantization,
    kvCacheDtype: bundle.metadata.model.kvCacheDtype,
    labels: bundle.metadata.labels,
    summary: bundle.summary,
    deltas:
      bundle === baseline
        ? []
        : computeDeltas(baseline.summary, bundle.summary),
    qualityCiOverlapsBaseline:
      bundle === baseline ? null : qualityCiOverlaps(baseline, bundle),
  }));

  const confounders: ConfounderFinding[] = [];
  checkThermalConfounders(ordered, confounders);
  checkConfigConfounders(ordered, confounders);
  checkIntegrityConfounders(ordered, confounders);

  return {
    schemaVersion: EVAL_COMPARE_SCHEMA_VERSION,
    baselineRunId: baseline.metadata.runId,
    runs,
    sweepMatrix: buildSweepMatrix(ordered),
    confounders,
  };
}

function fmtVal(value: number | null, unit: string): string {
  if (value === null) return '—';
  if (unit === 'ratio') return `${(value * 100).toFixed(1)}%`;
  return `${Number(value.toFixed(2))} ${unit}`.trim();
}

function fmtDelta(delta: MetricDelta | undefined): string {
  if (!delta || delta.delta === null) return '—';
  const sign = delta.delta > 0 ? '+' : '';
  const pct =
    delta.deltaPercent !== null
      ? ` (${delta.deltaPercent > 0 ? '+' : ''}${delta.deltaPercent.toFixed(1)}%)`
      : '';
  if (delta.unit === 'ratio') {
    return `${sign}${(delta.delta * 100).toFixed(1)}pp${pct}`;
  }
  return `${sign}${Number(delta.delta.toFixed(2))} ${delta.unit}${pct}`.trim();
}

/** Renders a multi-run comparison report as clean Markdown. */
export function renderComparisonMarkdown(report: ComparisonReport): string {
  const lines: string[] = [
    '# Local LLM Inference Evaluation Comparison',
    '',
    `Baseline: \`${report.baselineRunId}\` · Runs compared: ${report.runs.length}`,
    '',
    '## Runs',
    '',
    '| Run ID | Model | Engine | Hardware | Quant / KV | Labels |',
    '| --- | --- | --- | --- | --- | --- |',
    ...report.runs.map((r) => {
      const qkv = [r.quantization ?? '—', r.kvCacheDtype ?? '—'].join(' / ');
      const lbl =
        Object.entries(r.labels)
          .map(([k, v]) => `${k}=${v}`)
          .join(', ') || '—';
      const tag =
        r.runId === report.baselineRunId ? `${r.runId} (baseline)` : r.runId;
      return `| \`${tag}\` | ${r.model} | ${r.engine} | ${r.hardware ?? '—'} | ${qkv} | ${lbl} |`;
    }),
  ];

  const activeSpecs = METRICS.filter((spec) =>
    report.runs.some((r) => numericValue(r.summary, spec.key) !== null)
  );
  if (activeSpecs.length) {
    lines.push(
      '',
      '## Metrics & Deltas vs Baseline',
      '',
      `| Metric | ${report.runs.map((r) => `\`${r.runId}\``).join(' | ')} |`,
      `| --- | ${report.runs.map(() => '---:').join(' | ')} |`
    );
    for (const spec of activeSpecs) {
      const cells = report.runs.map((r) => {
        const val = fmtVal(numericValue(r.summary, spec.key), spec.unit);
        if (r.runId === report.baselineRunId) return val;
        const delta = r.deltas.find((d) => d.metric === spec.key);
        return `${val} (${fmtDelta(delta)})`;
      });
      lines.push(`| ${spec.label} | ${cells.join(' | ')} |`);
    }
  }

  if (report.sweepMatrix.length) {
    lines.push(
      '',
      '## Context × Concurrency Sweep (Decode tok/s)',
      '',
      `| Cell | ${report.runs.map((r) => `\`${r.runId}\``).join(' | ')} |`,
      `| --- | ${report.runs.map(() => '---:').join(' | ')} |`,
      ...report.sweepMatrix.map(
        (row) =>
          `| ${lengthName(row.context)} × ${row.concurrency} | ${report.runs
            .map((r) =>
              row.decodeByRun[r.runId] != null
                ? `${row.decodeByRun[r.runId]!.toFixed(1)}`
                : '—'
            )
            .join(' | ')} |`
      )
    );
  }

  lines.push('', '## Confounder Checks', '');
  if (!report.confounders.length) {
    lines.push('- No confounders detected.');
  } else {
    for (const finding of report.confounders) {
      const badge = finding.severity === 'warn' ? 'WARN' : 'INFO';
      lines.push(
        `- **[${badge}] \`${finding.id}\`**: ${finding.summary} ${finding.detail}`
      );
    }
  }
  return `${lines.join('\n')}\n`;
}
