import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { Inference } from '../inference';

const count = z.int().nonnegative();
const measurement = z.number().nonnegative();
const entries = z.record(z.string(), z.unknown());
const snapshot = z.object({
  sampledAt: measurement,
  queue: count,
  rejected: count,
  nodes: entries,
});
const node = z.object({
  hardware: z.object({
    ramMiB: count,
    availableMiB: count,
    gpuUtilization: measurement.max(100).nullable(),
    vramMiB: count,
    vramFreeMiB: count,
  }),
  models: entries,
});
const engine = z.enum(['llama.cpp', 'ik_llama.cpp', 'mlx', 'onnx']);
const model = z.object({
  engine: engine.nullable().optional(),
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
  tokensPerSecond: measurement,
  stats: z
    .object({ memoryMiB: count.optional(), peakMiB: count.optional() })
    .optional(),
});

function nodeMetrics(raw: unknown, settings: Inference['nodes'][string]) {
  const parsed = node.safeParse(raw);
  if (!parsed.success) return { status: 'Unavailable' } as const;
  const { hardware, models } = parsed.data;
  const assigned = settings.models.flatMap(({ model: alias, state }) => {
    if (state === 'absent') return [];
    const metrics = model.safeParse(models[alias]);
    return [[alias, metrics.success ? metrics.data : null] as const];
  });
  return {
    status: 'Available',
    hardware,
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
    )
) {
  try {
    const { sampledAt, queue, rejected, nodes } = snapshot.parse(
      JSON.parse(await read())
    );
    const age = Date.now() / 1000 - sampledAt;
    if (age < 0) return { status: 'Unavailable' } as const;
    if (age > 45) return { status: 'Stale', sampledAt } as const;
    const rows = Object.entries(settings.nodes)
      .filter(([id]) => !selected?.length || selected.includes(id))
      .map(([id, config]) => [id, nodeMetrics(nodes[id], config)] as const);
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

export function inferenceHtml(
  report: Awaited<ReturnType<typeof inferenceDashboard>>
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
      const state =
        [
          m.loaded && 'Loaded',
          m.cached && 'Cached',
          (m.failed || m.startFailed) && 'Failed',
          m.degraded && 'Degraded',
        ]
          .filter(Boolean)
          .join(', ') || 'Idle';
      return `<tr>${name}<td>${state}</td><td>${m.active} / ${m.slots}</td><td>${m.stats?.memoryMiB ?? 'Unavailable'}</td><td>${m.requests}</td><td>${m.errors}</td><td>${m.latencyMs}</td><td>${m.tokensPerSecond}</td><td>${m.engine ?? 'Pending'}</td></tr>`;
    });
    return `${title}
<p>Available RAM: ${h.availableMiB} / ${h.ramMiB} MiB · GPU utilization: ${gpu} · Free VRAM: ${h.vramFreeMiB} / ${h.vramMiB} MiB</p>
<div class="measurements"><table>
<thead><tr><th>Model</th><th>Status</th><th>Active / slots</th><th>Memory (MiB)</th><th>Requests</th><th>Errors</th><th>Latency (ms)</th><th>Tokens/s</th><th>Engine</th></tr></thead>
<tbody>${rows.join('\n')}</tbody></table></div>`;
  });
  return `${heading}<p>Gateway queue: ${report.queue} · Rejected: ${report.rejected}</p>\n${sections.join('\n')}`;
}
