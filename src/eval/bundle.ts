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
import {
  evalBundleSchema,
  type EvalBundle,
  type RunSummary,
} from './types';

export function evalRoot(
  env: Record<string, string | undefined>,
  home: string
): string {
  return resolve(env['HOMELAB_EVAL_DIR'] ?? join(home, '.local/share/homelab/eval'));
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

/** Computes the top-level executive summary across all completed stages. */
export function buildRunSummary(
  parts: Pick<
    EvalBundle,
    'perf' | 'sweep' | 'replay' | 'soak' | 'quality' | 'thermal' | 'requests'
  >
): RunSummary {
  const thermal = parts.thermal ?? parts.soak?.thermal ?? null;
  const outputTps =
    parts.perf?.warm.outputTokensPerSecond ??
    parts.replay?.run.outputTokensPerSecond ??
    parts.soak?.outputTokensPerSecond ??
    parts.sweep?.benchmarks[0]?.outputTokensPerSecond ??
    null;
  const decodeTps =
    parts.perf?.decodeTokensPerSecond ??
    parts.sweep?.benchmarks[0]?.decodeTokensPerSecond ??
    null;
  const promptTps =
    parts.perf?.coldPrefillTokensPerSecond ??
    parts.replay?.run.promptTokensPerSecond ??
    parts.sweep?.benchmarks[0]?.promptTokensPerSecond ??
    null;
  const ttft =
    parts.perf?.cold.firstToken ??
    parts.replay?.run.firstToken ??
    parts.soak?.ttftSeconds ??
    null;
  const itl =
    parts.perf?.warm.interToken ??
    parts.replay?.run.interToken ??
    parts.soak?.itlSeconds ??
    null;

  const peakMemCandidates = [
    parts.perf?.warm.memoryGiB ?? null,
    parts.perf?.cold.memoryGiB ?? null,
    parts.replay?.run.memoryGiB ?? null,
    ...(parts.sweep?.benchmarks.map((b) => b.memoryGiB ?? null) ?? []),
  ].filter((v): v is number => v !== null);

  const tasksEval = parts.quality?.tasksEvaluation ?? null;
  const tasksRate =
    tasksEval && tasksEval.tasks > 0
      ? Number((tasksEval.resolved / tasksEval.tasks).toFixed(4))
      : null;

  const totalReqs = parts.requests.length;
  const failedReqs = parts.requests.filter((r) => !r.ok).length;
  const status: RunSummary['status'] =
    totalReqs > 0 && failedReqs === totalReqs
      ? 'fail'
      : failedReqs > 0
        ? 'partial'
        : 'pass';

  return {
    status,
    outputTokensPerSecond: outputTps !== null ? Number(outputTps.toFixed(3)) : null,
    decodeTokensPerSecond: decodeTps !== null ? Number(decodeTps.toFixed(3)) : null,
    promptTokensPerSecond: promptTps !== null ? Number(promptTps.toFixed(3)) : null,
    ttftMedianSeconds: ttft ? Number(ttft.median.toFixed(4)) : null,
    ttftP95Seconds: ttft ? Number(ttft.p95.toFixed(4)) : null,
    itlMedianMs: itl ? Number((itl.median * 1000).toFixed(3)) : null,
    itlP95Ms: itl ? Number((itl.p95 * 1000).toFixed(3)) : null,
    prefixCacheHitRate:
      parts.perf?.prefixCacheHitRate ??
      parts.replay?.run.engineReuse ??
      parts.replay?.run.prefixReuse ??
      null,
    prefixSpeedup: parts.perf?.prefixSpeedup ?? null,
    qualityPassRate: parts.quality?.passRate ?? null,
    toolCallPassRate: categoryRate(parts, 'tool-calling'),
    codingPassRate: categoryRate(parts, 'coding'),
    reasoningPassRate: categoryRate(parts, 'reasoning'),
    tasksResolvedRate: tasksRate,
    peakGpuTempC: thermal?.gpuTempC?.max ?? null,
    steadyStateGpuTempC: thermal?.steadyState.meanGpuTempC ?? null,
    minTLimitHeadroomC: thermal?.tLimitHeadroomC?.min ?? null,
    meanPowerWatts: thermal?.powerWatts?.mean ?? null,
    maxFanPercent: thermal?.fanPercent?.max ?? null,
    maxFanRpm: thermal?.fanRpm?.max ?? null,
    anyThermalThrottleSeconds: thermal
      ? Number(
          (
            thermal.throttleSeconds.swThermal + thermal.throttleSeconds.hwThermal
          ).toFixed(2)
        )
      : null,
    anyPowerThrottleSeconds: thermal
      ? Number(
          (
            thermal.throttleSeconds.swPowerCap +
            thermal.throttleSeconds.hwPowerBrake
          ).toFixed(2)
        )
      : null,
    throughputRetention: parts.soak?.throughputRetention ?? null,
    cooldownTimeToHalfDropSeconds:
      thermal?.cooldown?.timeToHalfDropSeconds ?? null,
    ambientDriftC: thermal?.ambientDrift.ambientDriftC ?? null,
    peakMemoryGiB: peakMemCandidates.length
      ? Number(Math.max(...peakMemCandidates).toFixed(3))
      : null,
  };
}

function fmt(value: number | null, suffix = ''): string {
  return value === null ? '—' : `${Number(value.toFixed(3))}${suffix}`;
}

function fmtPct(value: number | null): string {
  return value === null ? '—' : `${(value * 100).toFixed(1)}%`;
}

/** Renders a single run bundle as human-readable Markdown. */
export function renderBundleMarkdown(bundle: EvalBundle): string {
  const { metadata: m, summary: s } = bundle;
  const labels =
    Object.entries(m.labels)
      .map(([k, v]) => `\`${k}=${v}\``)
      .join(', ') || 'none';
  const lines: string[] = [
    `# Evaluation Run: \`${m.runId}\``,
    '',
    `- **Started**: ${m.startedAt} (${m.durationSeconds.toFixed(1)} s)`,
    `- **Status**: ${s.status}`,
    `- **Modes**: ${m.modes.join(', ')}`,
    `- **Endpoint**: \`${m.endpoint}\``,
    `- **Model**: \`${m.model.name}\` (quant: ${m.model.quantization ?? '—'}, KV: ${m.model.kvCacheDtype ?? '—'}, spec: ${m.model.speculative ?? '—'})`,
    `- **Engine**: \`${m.software.engine.kind}\` (version: ${m.software.engine.version ?? '—'}, residency: ${m.software.engine.residencyRules ?? '—'})`,
    `- **Hardware**: ${m.hardware.name ?? '—'} (cooling: ${m.hardware.cooling ?? '—'})`,
    `- **Software**: OS ${m.software.os ?? '—'}, kernel ${m.software.kernel ?? '—'}, driver ${m.software.driverVersion ?? '—'}, CUDA ${m.software.cudaVersion ?? '—'}`,
    `- **Labels**: ${labels}`,
  ];
  if (m.notes) lines.push(`- **Notes**: ${m.notes}`);

  lines.push(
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
    `| Peak GPU memory | ${fmt(s.peakMemoryGiB, ' GiB')} |`
  );

  if (bundle.sweep?.cells.length) {
    lines.push(
      '',
      '## Context × Concurrency Sweep',
      '',
      '| Context | Concurrency | Cold Prefill (tok/s) | Decode (tok/s) | Cold TTFT med (s) | Warm TTFT med (s) | Status |',
      '| --- | ---: | ---: | ---: | ---: | ---: | --- |',
      ...bundle.sweep.cells.map(
        (c) =>
          `| ${lengthName(c.context)} | ${c.concurrency} | ${fmt(c.coldTokensPerSecond)} | ${fmt(c.decodeTokensPerSecond)} | ${fmt(c.cold?.firstToken?.median ?? null)} | ${fmt(c.warm?.firstToken?.median ?? null)} | ${c.skipped ?? 'ok'} |`
      )
    );
  }

  if (bundle.quality) {
    lines.push(
      '',
      '## Quality Evaluation',
      '',
      `Overall: ${bundle.quality.passed}/${bundle.quality.total - bundle.quality.invalid} passed (${fmtPct(bundle.quality.passRate)}, 95% Wilson CI ${fmtPct(bundle.quality.wilsonLow95)}–${fmtPct(bundle.quality.wilsonHigh95)})`,
      '',
      '| Category | Passed | Total | Pass Rate | 95% CI | Median Latency |',
      '| --- | ---: | ---: | ---: | --- | ---: |',
      ...bundle.quality.categories.map(
        (c) =>
          `| ${c.category} | ${c.passed} | ${c.total - c.invalid} | ${fmtPct(c.passRate)} | ${fmtPct(c.wilsonLow95)}–${fmtPct(c.wilsonHigh95)} | ${fmt(c.medianLatencySeconds, ' s')} |`
      )
    );
  }

  const thermal = bundle.thermal ?? bundle.soak?.thermal ?? null;
  if (thermal) {
    lines.push(
      '',
      '## Thermal, Power & Cooling',
      '',
      '| Metric | Value |',
      '| --- | ---: |',
      `| Peak / steady-state GPU temp | ${fmt(thermal.gpuTempC?.max ?? null, ' °C')} / ${fmt(thermal.steadyState.meanGpuTempC, ' °C')} |`,
      `| Min / median T.Limit headroom | ${fmt(thermal.tLimitHeadroomC?.min ?? null, ' °C')} / ${fmt(thermal.tLimitHeadroomC?.median ?? null, ' °C')} |`,
      `| Mean / max GPU power (cap) | ${fmt(thermal.powerWatts?.mean ?? null, ' W')} / ${fmt(thermal.powerWatts?.max ?? null, ' W')} (${fmt(thermal.powerCapWatts, ' W')}) |`,
      `| Max fan % / RPM | ${fmt(thermal.fanPercent?.max ?? null, '%')} / ${fmt(thermal.fanRpm?.max ?? null, ' RPM')} |`,
      `| Mean SM clock | ${fmt(thermal.smClockMhz?.mean ?? null, ' MHz')} |`,
      `| SW / HW thermal throttle | ${thermal.throttleSeconds.swThermal} s / ${thermal.throttleSeconds.hwThermal} s |`,
      `| SW power cap / HW power brake | ${thermal.throttleSeconds.swPowerCap} s / ${thermal.throttleSeconds.hwPowerBrake} s |`,
      `| Soak throughput retention | ${fmtPct(bundle.soak?.throughputRetention ?? null)} |`,
      `| Cooldown t50 / τ | ${fmt(thermal.cooldown?.timeToHalfDropSeconds ?? null, ' s')} / ${fmt(thermal.cooldown?.tauSeconds ?? null, ' s')} |`,
      `| Ambient drift | ${fmt(thermal.ambientDrift.ambientDriftC, ' °C')} |`
    );
  }

  return `${lines.join('\n')}\n`;
}

function writeAtomic(path: string, content: string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true, mode: mode === 0o600 ? 0o700 : 0o755 });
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

  const bundleFile = put('bundle.json', `${JSON.stringify(withRefs, null, 2)}\n`);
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
    if (withRefs.benchmarks.length) assumptionsDoc['benchmarks'] = withRefs.benchmarks;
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
    const parsed = evalBundleSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
    return parsed as EvalBundle;
  } catch {
    throw new Error('EVAL_BUNDLE_INVALID');
  }
}

/** Lists saved eval bundles under a root directory, newest first. */
export function listBundles(root: string): { path: string; bundle: EvalBundle }[] {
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
