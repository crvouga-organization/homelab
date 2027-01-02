import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { lengthName } from '../workload/memory';
import { sanitizeBundle } from './sanitize';
import { evalBundleSchema, type EvalBundle, type RunSummary } from './types';

export function evalRoot(
  env: Record<string, string | undefined>,
  home: string
): string {
  return resolve(
    env['HOMELAB_EVAL_DIR'] ?? join(home, '.local/share/homelab/eval')
  );
}

/** Reads an endpoint bearer key from `--key-file`, `HOMELAB_EVAL_KEY`, or
 * `HOMELAB_BENCHMARK_KEY`. Never returns or logs the key in metadata. */
export function readApiKey(
  keyFile: string | undefined,
  env: Record<string, string | undefined>,
  readText: (path: string) => string = (path) => readFileSync(path, 'utf8')
): string | undefined {
  if (keyFile) {
    let raw: string;
    try {
      raw = readText(resolve(keyFile)).trim();
    } catch {
      throw new Error('EVAL_KEY_FILE_UNREADABLE');
    }
    if (!raw) throw new Error('EVAL_KEY_FILE_UNREADABLE');
    return raw;
  }
  const fromEnv =
    env['HOMELAB_EVAL_KEY']?.trim() || env['HOMELAB_BENCHMARK_KEY']?.trim();
  return fromEnv || undefined;
}

function categoryRate(
  bundle: Pick<EvalBundle, 'quality'>,
  category: 'tool-calling' | 'coding' | 'reasoning'
): number | null {
  return (
    bundle.quality?.categories.find((c) => c.category === category)?.passRate ??
    null
  );
}

type SummaryParts = Pick<
  EvalBundle,
  'perf' | 'sweep' | 'replay' | 'soak' | 'quality' | 'thermal' | 'requests'
>;

function firstDefined<T>(...values: (T | null | undefined)[]): T | null {
  for (const val of values) if (val !== null && val !== undefined) return val;
  return null;
}

function round(value: number | null, digits: number): number | null {
  return value === null ? null : Number(value.toFixed(digits));
}

function throughputSummary(parts: SummaryParts) {
  const firstBench = parts.sweep?.benchmarks[0];
  const outputTps = firstDefined(
    parts.perf?.warm.outputTokensPerSecond,
    parts.replay?.run.outputTokensPerSecond,
    parts.soak?.outputTokensPerSecond,
    firstBench?.outputTokensPerSecond
  );
  const decodeTps = firstDefined(
    parts.perf?.decodeTokensPerSecond,
    firstBench?.decodeTokensPerSecond
  );
  const promptTps = firstDefined(
    parts.perf?.coldPrefillTokensPerSecond,
    parts.replay?.run.promptTokensPerSecond,
    firstBench?.promptTokensPerSecond
  );
  return {
    outputTokensPerSecond: round(outputTps, 3),
    decodeTokensPerSecond: round(decodeTps, 3),
    promptTokensPerSecond: round(promptTps, 3),
  };
}

function latencySummary(parts: SummaryParts) {
  const ttft = firstDefined(
    parts.perf?.cold.firstToken,
    parts.replay?.run.firstToken,
    parts.soak?.ttftSeconds
  );
  const itl = firstDefined(
    parts.perf?.warm.interToken,
    parts.replay?.run.interToken,
    parts.soak?.itlSeconds
  );
  return {
    ttftMedianSeconds: ttft ? round(ttft.median, 4) : null,
    ttftP95Seconds: ttft ? round(ttft.p95, 4) : null,
    itlMedianMs: itl ? round(itl.median * 1000, 3) : null,
    itlP95Ms: itl ? round(itl.p95 * 1000, 3) : null,
  };
}

function peakMemory(parts: SummaryParts): number | null {
  const mems: number[] = [];
  const add = (val: number | null | undefined) => {
    if (typeof val === 'number') mems.push(val);
  };
  add(parts.perf?.warm.memoryGiB);
  add(parts.perf?.cold.memoryGiB);
  add(parts.replay?.run.memoryGiB);
  for (const b of parts.sweep?.benchmarks ?? []) add(b.memoryGiB);
  return mems.length ? round(Math.max(...mems), 3) : null;
}

function perfMetrics(parts: SummaryParts) {
  return {
    ...throughputSummary(parts),
    ...latencySummary(parts),
    prefixCacheHitRate: firstDefined(
      parts.perf?.prefixCacheHitRate,
      parts.replay?.run.engineReuse,
      parts.replay?.run.prefixReuse
    ),
    prefixSpeedup: parts.perf?.prefixSpeedup ?? null,
    peakMemoryGiB: peakMemory(parts),
  };
}

function pickMax(summary: { max: number } | null): number | null {
  return summary ? summary.max : null;
}

function pickMean(summary: { mean: number } | null): number | null {
  return summary ? summary.mean : null;
}

function thermalMetrics(parts: SummaryParts) {
  const t = parts.thermal ?? parts.soak?.thermal ?? null;
  if (!t) {
    return {
      peakGpuTempC: null,
      steadyStateGpuTempC: null,
      minTLimitHeadroomC: null,
      meanPowerWatts: null,
      maxFanPercent: null,
      maxFanRpm: null,
      anyThermalThrottleSeconds: null,
      anyPowerThrottleSeconds: null,
      cooldownTimeToHalfDropSeconds: null,
      ambientDriftC: null,
    };
  }
  const ts = t.throttleSeconds;
  const headroom = t.tLimitHeadroomC;
  const cool = t.cooldown;
  return {
    peakGpuTempC: pickMax(t.gpuTempC),
    steadyStateGpuTempC: t.steadyState.meanGpuTempC,
    minTLimitHeadroomC: headroom ? headroom.min : null,
    meanPowerWatts: pickMean(t.powerWatts),
    maxFanPercent: pickMax(t.fanPercent),
    maxFanRpm: pickMax(t.fanRpm),
    anyThermalThrottleSeconds: round(ts.swThermal + ts.hwThermal, 2),
    anyPowerThrottleSeconds: round(ts.swPowerCap + ts.hwPowerBrake, 2),
    cooldownTimeToHalfDropSeconds: cool ? cool.timeToHalfDropSeconds : null,
    ambientDriftC: t.ambientDrift.ambientDriftC,
  };
}

function runStatus(requests: SummaryParts['requests']): RunSummary['status'] {
  const failed = requests.filter((r) => !r.ok).length;
  if (requests.length > 0 && failed === requests.length) return 'fail';
  return failed > 0 ? 'partial' : 'pass';
}

/** Computes the top-level executive summary across all completed stages. */
export function buildRunSummary(parts: SummaryParts): RunSummary {
  const tasksEval = parts.quality?.tasksEvaluation ?? null;
  const tasksRate =
    tasksEval && tasksEval.tasks > 0
      ? round(tasksEval.resolved / tasksEval.tasks, 4)
      : null;
  return {
    status: runStatus(parts.requests),
    ...perfMetrics(parts),
    qualityPassRate: parts.quality?.passRate ?? null,
    toolCallPassRate: categoryRate(parts, 'tool-calling'),
    codingPassRate: categoryRate(parts, 'coding'),
    reasoningPassRate: categoryRate(parts, 'reasoning'),
    tasksResolvedRate: tasksRate,
    throughputRetention: parts.soak?.throughputRetention ?? null,
    ...thermalMetrics(parts),
  };
}

function fmt(value: number | null, suffix = ''): string {
  return value === null ? '—' : `${Number(value.toFixed(3))}${suffix}`;
}

function fmtPct(value: number | null): string {
  return value === null ? '—' : `${(value * 100).toFixed(1)}%`;
}

function sweepSection(bundle: EvalBundle): string[] {
  if (!bundle.sweep?.cells.length) return [];
  return [
    '',
    '## Context × Concurrency Sweep',
    '',
    '| Context | Concurrency | Cold Prefill (tok/s) | Decode (tok/s) | Cold TTFT med (s) | Warm TTFT med (s) | Status |',
    '| --- | ---: | ---: | ---: | ---: | ---: | --- |',
    ...bundle.sweep.cells.map(
      (c) =>
        `| ${lengthName(c.context)} | ${c.concurrency} | ${fmt(c.coldTokensPerSecond)} | ${fmt(c.decodeTokensPerSecond)} | ${fmt(c.cold?.firstToken?.median ?? null)} | ${fmt(c.warm?.firstToken?.median ?? null)} | ${c.skipped ?? 'ok'} |`
    ),
  ];
}

function qualitySection(bundle: EvalBundle): string[] {
  const q = bundle.quality;
  if (!q) return [];
  return [
    '',
    '## Quality Evaluation',
    '',
    `Overall: ${q.passed}/${q.total - q.invalid} passed (${fmtPct(q.passRate)}, 95% Wilson CI ${fmtPct(q.wilsonLow95)}–${fmtPct(q.wilsonHigh95)})`,
    '',
    '| Category | Passed | Total | Pass Rate | 95% CI | Median Latency |',
    '| --- | ---: | ---: | ---: | --- | ---: |',
    ...q.categories.map(
      (c) =>
        `| ${c.category} | ${c.passed} | ${c.total - c.invalid} | ${fmtPct(c.passRate)} | ${fmtPct(c.wilsonLow95)}–${fmtPct(c.wilsonHigh95)} | ${fmt(c.medianLatencySeconds, ' s')} |`
    ),
  ];
}

function thermalSection(bundle: EvalBundle): string[] {
  const t = bundle.thermal ?? bundle.soak?.thermal ?? null;
  if (!t) return [];
  const hr = t.tLimitHeadroomC;
  const cd = t.cooldown;
  const retention = bundle.soak ? bundle.soak.throughputRetention : null;
  return [
    '',
    '## Thermal, Power & Cooling',
    '',
    '| Metric | Value |',
    '| --- | ---: |',
    `| Peak / steady-state GPU temp | ${fmt(pickMax(t.gpuTempC), ' °C')} / ${fmt(t.steadyState.meanGpuTempC, ' °C')} |`,
    `| Min / median T.Limit headroom | ${fmt(hr ? hr.min : null, ' °C')} / ${fmt(hr ? hr.median : null, ' °C')} |`,
    `| Mean / max GPU power (cap) | ${fmt(pickMean(t.powerWatts), ' W')} / ${fmt(pickMax(t.powerWatts), ' W')} (${fmt(t.powerCapWatts, ' W')}) |`,
    `| Max fan % / RPM | ${fmt(pickMax(t.fanPercent), '%')} / ${fmt(pickMax(t.fanRpm), ' RPM')} |`,
    `| Mean SM clock | ${fmt(pickMean(t.smClockMhz), ' MHz')} |`,
    `| SW / HW thermal throttle | ${t.throttleSeconds.swThermal} s / ${t.throttleSeconds.hwThermal} s |`,
    `| SW power cap / HW power brake | ${t.throttleSeconds.swPowerCap} s / ${t.throttleSeconds.hwPowerBrake} s |`,
    `| Soak throughput retention | ${fmtPct(retention)} |`,
    `| Cooldown t50 / τ | ${fmt(cd ? cd.timeToHalfDropSeconds : null, ' s')} / ${fmt(cd ? cd.tauSeconds : null, ' s')} |`,
    `| Ambient drift | ${fmt(t.ambientDrift.ambientDriftC, ' °C')} |`,
  ];
}

function dash(value: string | null | undefined): string {
  return value || '—';
}

function metadataLines(bundle: EvalBundle): string[] {
  const { metadata: m, summary: s } = bundle;
  const labels =
    Object.entries(m.labels)
      .map(([k, v]) => `\`${k}=${v}\``)
      .join(', ') || 'none';
  const lines = [
    `# Evaluation Run: \`${m.runId}\``,
    '',
    `- **Started**: ${m.startedAt} (${m.durationSeconds.toFixed(1)} s)`,
    `- **Status**: ${s.status}`,
    `- **Modes**: ${m.modes.join(', ')}`,
    `- **Endpoint**: \`${m.endpoint}\``,
    `- **Model**: \`${m.model.name}\` (quant: ${dash(m.model.quantization)}, KV: ${dash(m.model.kvCacheDtype)}, spec: ${dash(m.model.speculative)})`,
    `- **Engine**: \`${m.software.engine.kind}\` (version: ${dash(m.software.engine.version)}, residency: ${dash(m.software.engine.residencyRules)})`,
    `- **Hardware**: ${dash(m.hardware.name)} (cooling: ${dash(m.hardware.cooling)})`,
    `- **Software**: OS ${dash(m.software.os)}, kernel ${dash(m.software.kernel)}, driver ${dash(m.software.driverVersion)}, CUDA ${dash(m.software.cudaVersion)}`,
    `- **Labels**: ${labels}`,
  ];
  if (m.notes) lines.push(`- **Notes**: ${m.notes}`);
  return lines;
}

/** Renders a single run bundle as human-readable Markdown. */
export function renderBundleMarkdown(bundle: EvalBundle): string {
  const { summary: s } = bundle;
  const lines = [
    ...metadataLines(bundle),
    '',
    '## Performance Summary',
    '',
    '| Metric | Value |',
    '| --- | ---: |',
    `| Output throughput | ${fmt(s.outputTokensPerSecond, ' tok/s')} |`,
    `| Aggregate decode | ${fmt(s.decodeTokensPerSecond, ' tok/s')} |`,
    `| Cold prefill | ${fmt(s.promptTokensPerSecond, ' tok/s')} |`,
    `| TTFT median / p95 | ${fmt(s.ttftMedianSeconds, ' s')} / ${fmt(s.ttftP95Seconds, ' s')} |`,
    `| ITL median / p95 | ${fmt(s.itlMedianMs, ' ms')} / ${fmt(s.itlP95Ms, ' ms')} |`,
    `| Prefix cache hit rate | ${fmtPct(s.prefixCacheHitRate)} |`,
    `| Prefix TTFT speedup | ${fmt(s.prefixSpeedup, 'x')} |`,
    `| Peak GPU memory | ${fmt(s.peakMemoryGiB, ' GiB')} |`,
    ...sweepSection(bundle),
    ...qualitySection(bundle),
    ...thermalSection(bundle),
  ];
  return `${lines.join('\n')}\n`;
}

function writeAtomic(path: string, content: string, mode: number): void {
  mkdirSync(dirname(path), {
    recursive: true,
    mode: mode === 0o600 ? 0o700 : 0o755,
  });
  const partial = `${path}.partial`;
  try {
    writeFileSync(partial, content, { mode });
    renameSync(partial, path);
  } finally {
    rmSync(partial, { force: true });
  }
}

/** Writes a self-contained, schema-versioned eval bundle directory:
 * `bundle.json`, `requests.jsonl`, optional `telemetry.jsonl`, `summary.md`,
 * and optional `assumptions.json` (directly usable by `homelab workload`). */
export function writeBundle(
  directory: string,
  bundle: EvalBundle,
  options: { durableData?: boolean } = {}
): { directory: string; bundleFile: string; files: string[] } {
  const mode = options.durableData ? 0o644 : 0o600;
  const clean = sanitizeBundle(bundle, options.durableData === true);
  const hasTelemetry = clean.telemetry.length > 0;
  const hasAssumptions =
    clean.benchmarks.length > 0 || clean.evaluations.length > 0;
  const withRefs: EvalBundle = {
    ...clean,
    rawFiles: {
      requests: 'requests.jsonl',
      telemetry: hasTelemetry ? 'telemetry.jsonl' : null,
      summary: 'summary.md',
      assumptions: hasAssumptions ? 'assumptions.json' : null,
    },
  };

  const written: string[] = [];
  const put = (name: string, content: string) => {
    const target = join(directory, name);
    writeAtomic(target, content, mode);
    written.push(target);
    return target;
  };

  const bundleFile = put(
    'bundle.json',
    `${JSON.stringify(withRefs, null, 2)}\n`
  );
  put(
    'requests.jsonl',
    withRefs.requests.map((r) => JSON.stringify(r)).join('\n') +
      (withRefs.requests.length ? '\n' : '')
  );
  if (hasTelemetry) {
    put(
      'telemetry.jsonl',
      withRefs.telemetry.map((t) => JSON.stringify(t)).join('\n') + '\n'
    );
  }
  put('summary.md', renderBundleMarkdown(withRefs));
  if (hasAssumptions) {
    const assumptionsDoc: Record<string, unknown> = {};
    if (withRefs.benchmarks.length)
      assumptionsDoc['benchmarks'] = withRefs.benchmarks;
    if (withRefs.evaluations.length) {
      assumptionsDoc['evaluations'] = withRefs.evaluations;
    }
    put('assumptions.json', `${JSON.stringify(assumptionsDoc, null, 2)}\n`);
  }
  return { directory, bundleFile, files: written };
}

/** Loads and validates a bundle from a directory or `bundle.json` path. */
export function readBundle(pathOrDir: string): EvalBundle {
  const resolved = resolve(pathOrDir);
  const file =
    existsSync(resolved) && statSync(resolved).isDirectory()
      ? join(resolved, 'bundle.json')
      : resolved;
  try {
    const parsed = evalBundleSchema.parse(
      JSON.parse(readFileSync(file, 'utf8'))
    );
    return parsed as EvalBundle;
  } catch {
    throw new Error('EVAL_BUNDLE_INVALID');
  }
}

/** Lists saved eval bundles under a root directory, newest first. */
export function listBundles(
  root: string
): { path: string; bundle: EvalBundle }[] {
  if (!existsSync(root)) return [];
  const found: { path: string; bundle: EvalBundle }[] = [];
  const scan = (dir: string, depth: number) => {
    if (depth > 3) return;
    const candidate = join(dir, 'bundle.json');
    if (existsSync(candidate)) {
      try {
        found.push({ path: dir, bundle: readBundle(candidate) });
      } catch {}
      return;
    }
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) scan(join(dir, entry.name), depth + 1);
    }
  };
  scan(root, 0);
  return found.sort((a, b) =>
    b.bundle.metadata.startedAt.localeCompare(a.bundle.metadata.startedAt)
  );
}
