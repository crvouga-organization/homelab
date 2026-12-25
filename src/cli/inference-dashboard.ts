import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { MachineDefinition, WorkerBilling } from '../definition';
import { inferenceNodes, type Inference } from '../inference';

const count = z.int().nonnegative();
const measurement = z.number().nonnegative();
const entries = z.record(z.string(), z.unknown());
const health = z.enum([
  'healthy',
  'busy',
  'degraded',
  'draining',
  'recovering',
  'unavailable',
]);
const snapshot = z.object({
  sampledAt: measurement,
  queue: count,
  rejected: count,
  nodes: entries,
});
const node = z.object({
  sampledAt: measurement.optional(),
  health: health.optional(),
  building: z.boolean().optional(),
  draining: z.boolean().optional(),
  rented: z.boolean().optional(),
  hardware: z.object({
    ramMiB: count,
    availableMiB: count,
    gpuUtilization: measurement.max(100).nullable(),
    gpuPowerWatts: measurement.optional(),
    gpuTemperatureC: measurement.optional(),
    vramMiB: count,
    vramFreeMiB: count,
  }),
  models: entries,
});
const engine = z.enum([
  'llama.cpp',
  'ik_llama.cpp',
  'mlx',
  'onnx',
  'vllm',
  'sglang',
  'tensorrt-llm',
]);
const fraction = measurement.max(1);
export const vllmMetrics = z.object({
  sampledAt: measurement,
  requestsRunning: count.optional(),
  requestsWaiting: count.optional(),
  requestsFailedTotal: count.optional(),
  requestsAbortedTotal: count.optional(),
  preemptionsTotal: count.optional(),
  kvCacheUtilization: fraction.optional(),
  promptTokensTotal: count.optional(),
  generatedTokensTotal: count.optional(),
  windowSeconds: measurement.positive().optional(),
  promptTokens: count.optional(),
  generatedTokens: count.optional(),
  promptTokensPerSecond: measurement.optional(),
  generatedTokensPerSecond: measurement.optional(),
  ttftSecondsSum: measurement.optional(),
  ttftSamples: count.optional(),
  ttftMeanMs: measurement.optional(),
  prefixCacheQueriesTotal: count.optional(),
  prefixCacheHitsTotal: count.optional(),
  prefixCacheHitRate: fraction.optional(),
  dflashDraftsTotal: count.optional(),
  dflashDraftTokensTotal: count.optional(),
  dflashAcceptedTokensTotal: count.optional(),
  dflashAcceptanceRate: fraction.optional(),
  dflashMeanAcceptanceLength: measurement.min(1).optional(),
});

// A worker rate is the cost of the entire worker. Using one model's measured
// throughput gives a comparison for that model, never a share of an invoice.
export function inferenceCost(
  sample: z.infer<typeof vllmMetrics> | undefined,
  billing: WorkerBilling | undefined
) {
  if (!sample?.windowSeconds || !billing?.currency) return;
  const { hourlyRate, currency } = billing;
  const { windowSeconds, promptTokens, generatedTokens } = sample;
  const amount = (hourlyRate * windowSeconds) / 3600;
  if (!Number.isFinite(amount * 1_000_000)) return;
  const total =
    promptTokens !== undefined && generatedTokens !== undefined
      ? promptTokens + generatedTokens
      : null;
  if (!total && !generatedTokens) return;
  return {
    currency,
    hourlyRate,
    windowSeconds,
    promptTokens,
    generatedTokens,
    perMillionTokens: total ? (amount * 1_000_000) / total : null,
    perMillionGeneratedTokens: generatedTokens
      ? (amount * 1_000_000) / generatedTokens
      : null,
  };
}

const model = z.object({
  engine: engine.nullable().optional(),
  device: z
    .string()
    .regex(/^(?:cpu|(?:Vulkan|CUDA|MTL)(?:0|[1-9][0-9]?))$/)
    .optional(),
  state: z.enum(['cached', 'serve', 'absent']).optional(),
  downloadedBytes: count.optional(),
  health: health.optional(),
  effectiveSlots: count.optional(),
  recoveries: count.optional(),
  candidates: z.array(engine).optional(),
  benchmark: z.partialRecord(engine, measurement).optional(),
  degraded: z.boolean().optional(),
  startFailed: z.boolean().optional(),
  loaded: z.boolean(),
  cached: z.boolean(),
  failed: z.boolean(),
  active: count,
  slots: count,
  requests: count,
  errors: count,
  latencyMs: measurement,
  tokensPerSecond: measurement.nullable().optional(),
  stats: z
    .object({
      memoryMiB: count.optional(),
      peakMiB: count.optional(),
      active: count.optional(),
      completed: count.optional(),
      slots: count.optional(),
      vllm: vllmMetrics.optional().catch(undefined),
    })
    .optional(),
});

function modelMetrics(
  raw: unknown,
  billing: WorkerBilling | undefined,
  now: number
) {
  const parsed = model.safeParse(raw);
  if (!parsed.success) return null;
  const data = parsed.data;
  const stats = data.stats;
  if (stats?.vllm) {
    const age = now - stats.vllm.sampledAt;
    if (data.engine !== 'vllm' || !data.loaded || age < 0 || age > 45)
      delete stats.vllm;
  }
  const native = stats?.vllm;
  const tokensPerSecond =
    data.engine === 'vllm'
      ? (native?.generatedTokensPerSecond ?? null)
      : data.tokensPerSecond;
  return {
    ...data,
    tokensPerSecond,
    cost: inferenceCost(native, billing),
  };
}

export function nodeMetrics(
  raw: unknown,
  settings: Inference['nodes'][string],
  {
    billing,
    now = Date.now() / 1000,
    placements = [],
  }: {
    billing: WorkerBilling | undefined;
    now?: number;
    placements: Inference['placements'];
  }
) {
  const parsed = node.safeParse(raw);
  if (!parsed.success) return { status: 'Unavailable' } as const;
  const { models, ...details } = parsed.data;
  // Project files omit assignments. Display a reported alias only if its
  // rule allows it on this backend. Keep untrusted metric names out of HTML.
  const observed = placements
    .filter(
      (rule) =>
        !rule.assigned &&
        rule.backend === settings.backend &&
        Object.hasOwn(models, rule.model)
    )
    .map(({ model }) => ({ model, state: 'serve' as const }));
  const assigned = [...settings.models, ...observed].flatMap(
    ({ model: alias, state }) => {
      if (state === 'absent') return [];
      return [[alias, modelMetrics(models[alias], billing, now)] as const];
    }
  );
  return {
    status: 'Available',
    ...details,
    models: Object.fromEntries(assigned),
  } as const;
}

export async function inferenceDashboard(
  settings: Inference,
  selected: string[] | undefined,
  read = () =>
    readFile(
      join(homedir(), '.local/share/homelab/inference/metrics.json'),
      'utf8'
    ),
  workers: Pick<MachineDefinition, 'id' | 'billing'>[] = []
) {
  try {
    const { sampledAt, queue, rejected, nodes } = snapshot.parse(
      JSON.parse(await read())
    );
    const age = Date.now() / 1000 - sampledAt;
    if (age < 0) return { status: 'Unavailable' } as const;
    if (age > 45) return { status: 'Stale', sampledAt } as const;
    const rows = Object.entries(inferenceNodes(settings))
      .filter(([id]) => !selected?.length || selected.includes(id))
      .map(([id, config]) => {
        const billing = workers.find((worker) => worker.id === id)?.billing;
        return [
          id,
          nodeMetrics(nodes[id], config, {
            billing,
            placements: settings.placements,
          }),
        ] as const;
      });
    return {
      status: 'Available',
      sampledAt,
      queue,
      rejected,
      nodes: Object.fromEntries(rows),
    } as const;
  } catch {
    return { status: 'Unavailable' } as const;
  }
}

function display(value: number | null | undefined, unit = '') {
  return value == null
    ? 'Unavailable'
    : `${Number(value.toPrecision(5))}${unit}`;
}

function percentage(fraction?: number) {
  return display(fraction === undefined ? undefined : fraction * 100, '%');
}

function vllmHtml(
  sample: z.infer<typeof vllmMetrics> | undefined,
  cost: ReturnType<typeof inferenceCost>
) {
  if (!sample) return '';
  const price = cost
    ? `<br>Full worker at ${cost.hourlyRate} ${cost.currency}/h · Estimated cost per million tokens: ${display(cost.perMillionTokens, ' ' + cost.currency)} (prompt + generated) · ${display(cost.perMillionGeneratedTokens, ' ' + cost.currency)} (generated only)`
    : '';
  return `<tr><td colspan="9">vLLM · Sampling interval: ${display(sample.windowSeconds, ' s')} · Prompt: ${display(sample.promptTokensPerSecond, ' tokens/s')} · Running: ${display(sample.requestsRunning)} · Waiting: ${display(sample.requestsWaiting)} · KV cache used: ${percentage(sample.kvCacheUtilization)}
<br>Since load · Mean time to first token: ${display(sample.ttftMeanMs, ' ms')} · Prefix cache hits: ${percentage(sample.prefixCacheHitRate)} · DFlash acceptance: ${percentage(sample.dflashAcceptanceRate)} · Failures: ${display(sample.requestsFailedTotal)} · Aborts: ${display(sample.requestsAbortedTotal)}${price}</td></tr>`;
}

function modelState(m: NonNullable<ReturnType<typeof modelMetrics>>) {
  return (
    [
      m.loaded && 'Loaded',
      m.cached && 'Cached',
      (m.failed || m.startFailed) && 'Failed',
      m.degraded && m.health !== 'degraded' && 'Degraded',
      m.health,
      m.recoveries &&
        `${m.recoveries} ${m.recoveries === 1 ? 'recovery' : 'recoveries'}`,
    ]
      .filter(Boolean)
      .join(', ') || 'Idle'
  );
}

export function inferenceHtml(
  report:
    | Awaited<ReturnType<typeof inferenceDashboard>>
    | {
        status: 'Available';
        queue: null;
        rejected: null;
        nodes: Record<string, ReturnType<typeof nodeMetrics>>;
      }
) {
  const heading = '<h2>Inference</h2>';
  if (report.status !== 'Available')
    return `${heading}<p>Gateway metrics: ${report.status}</p>`;
  // Names come only from the fleet's validated node IDs and model aliases.
  const sections = Object.entries(report.nodes).map(([id, metrics]) => {
    const title = `<h3>${id}</h3>`;
    if (metrics.status !== 'Available') return `${title}<p>Unavailable</p>`;
    const h = metrics.hardware;
    const gpu =
      h.gpuUtilization === null ? 'Unavailable' : `${h.gpuUtilization}%`;
    const rows = Object.entries(metrics.models).map(([alias, m]) => {
      const name = `<th scope="row">${alias}</th>`;
      if (!m) return `<tr>${name}<td colspan="8">Unavailable</td></tr>`;
      const native = m.stats?.vllm;
      const speed = display(m.tokensPerSecond);
      return `<tr>${name}<td>${modelState(m)}</td><td>${m.active} / ${m.effectiveSlots ?? m.slots}</td><td>${m.stats?.memoryMiB ?? 'Unavailable'}</td><td>${m.requests}</td><td>${m.errors}</td><td>${m.latencyMs}</td><td>${speed}</td><td>${m.engine ?? 'Pending'}</td></tr>${vllmHtml(native, m.cost)}`;
    });
    return `${title}${metrics.health ? `<p>Health: ${metrics.health}</p>` : ''}
<p>Available RAM: ${h.availableMiB} / ${h.ramMiB} MiB · GPU utilization: ${gpu} · Free VRAM: ${h.vramFreeMiB} / ${h.vramMiB} MiB · GPU temperature: ${display(h.gpuTemperatureC, '°C')}</p>
<div class="measurements"><table>
<thead><tr><th>Model</th><th>Status</th><th>Active / slots</th><th>Memory (MiB)</th><th>Requests</th><th>Errors</th><th>Latency (ms)</th><th>Generated tokens/s</th><th>Engine</th></tr></thead>
<tbody>${rows.join('\n')}</tbody></table></div>`;
  });
  if (report.queue === null) return heading + sections.join('\n');
  return `${heading}<p>Gateway queue: ${report.queue} · Rejected: ${report.rejected}</p>\n${sections.join('\n')}`;
}
