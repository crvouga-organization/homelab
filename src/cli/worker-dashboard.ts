import { inventory } from './capabilities';
import { workerAdmission } from '../workload-policy';
import { inferenceDashboard, inferenceHtml } from './inference-dashboard';
import type { Inference } from '../inference';
import { readFile } from 'node:fs/promises';
import policy from '../../ansible/ubuntu/policy.json';
import type { MachineDefinition } from '../definition';
import { parseProbe } from '../machine-health';
import { PACKAGE_ROOT } from '../package-info';
import { watchdogSummary, T3_WATCHDOG_LOG } from '../platform/t3-service';
import { mapBounded } from '../report';
import { sshArgs } from '../ssh';
import type { FleetNode, Runner } from '../types';

const watchdogTail = `tail -n ${policy.t3Service.watchdogLogLines} "$HOME/${T3_WATCHDOG_LOG}"`;
const restartLimit = policy.t3Stability.maxRestarts24h;

function percent(value?: number) {
  return value !== undefined && value >= 0 && value <= 100 ? value : null;
}

function dashboardSignals(health: string, log: string) {
  const sample = parseProbe(health);
  const cpuPsiAvg10Pct = percent(sample.cpuPressure);
  const memoryPsiAvg10Pct = percent(sample.memoryPressure);
  const ioPsiAvg10Pct = percent(sample.ioPressure);
  const ioFullPsiAvg10Pct = percent(sample.ioFullPressure);
  const { t3Restarts24h, t3Probes24h } = watchdogSummary(log, Date.now());
  const limits = policy.resourceSafety.admission;
  const findings: { id: string; remedy: { action: string } }[] = [];
  if (cpuPsiAvg10Pct !== null && cpuPsiAvg10Pct >= limits.hostCpuPercent)
    findings.push({
      id: 'cpu-pressure',
      remedy: { action: 'Reduce build parallelism before starting more work.' },
    });
  if (memoryPsiAvg10Pct !== null && memoryPsiAvg10Pct >= limits.pressurePercent)
    findings.push({
      id: 'memory-pressure',
      remedy: {
        action: 'Check available memory and defer new memory-intensive jobs.',
      },
    });
  if (ioPsiAvg10Pct !== null && ioPsiAvg10Pct >= limits.pressurePercent)
    findings.push({
      id: 'io-pressure',
      remedy: {
        action:
          'Stagger new builds and installs. Check storage latency if stalls persist.',
      },
    });
  if (t3Probes24h?.lastOk === false)
    findings.push({
      id: 't3-probe-failed',
      remedy: {
        action:
          'The last recorded T3 probe failed. Check worker:t3-health before assigning work. Allow the watchdog to retry.',
      },
    });
  return {
    cpuPsiAvg10Pct,
    memoryPsiAvg10Pct,
    ioPsiAvg10Pct,
    ioFullPsiAvg10Pct,
    t3Restarts24h,
    t3Probes24h,
    findings,
    // Neither host PSI nor elapsed time between watchdog probes measures work lost.
    blockedWorkMs: null,
    cpuLoad: sample.load ?? null,
    memoryAvailablePct: percent(sample.memFreePct),
  };
}

async function dashboardMetrics(
  inference: Inference,
  workers: MachineDefinition[],
  {
    selected,
    readInferenceMetrics,
    run,
    parked,
    nodes,
  }: {
    selected: string[] | undefined;
    readInferenceMetrics: (() => Promise<string>) | undefined;
    run: Runner;
    parked: Record<string, string>;
    nodes: FleetNode[];
  }
) {
  if (inference.gateway !== 'cloudflare-worker')
    return inferenceDashboard(
      inference,
      selected,
      readInferenceMetrics,
      workers
    );
  const origins = workers.filter(
    (w) =>
      Object.hasOwn(inference.nodes, w.id) && nodes.some((n) => n.id === w.id)
  );
  const rows = await inventory(origins, inference, { run, parked, local: '' });
  return {
    status: 'Available' as const,
    sampledAt: Date.now() / 1000,
    queue: null,
    rejected: null,
    nodes: Object.fromEntries(
      rows.map((row) => [
        row.id,
        row.availability?.inference ?? { status: 'Unavailable' as const },
      ])
    ),
  };
}

export async function workerDashboard(
  workers: MachineDefinition[],
  nodes: FleetNode[],
  {
    inference,
    selected,
    readInferenceMetrics,
    parked,
    run,
    timeoutMs,
  }: {
    inference: Inference | undefined;
    selected: string[] | undefined;
    readInferenceMetrics: (() => Promise<string>) | undefined;
    parked: Record<string, string>;
    run: Runner;
    timeoutMs: number;
  }
) {
  const probe = await readFile(
    `${PACKAGE_ROOT}/ansible/net/remote-probe.sh`,
    'utf8'
  );
  const missing = dashboardSignals('', '');
  const rows = await mapBounded(workers, async (worker) => {
    const { id } = worker;
    const policy = workerAdmission(worker);
    const unavailable = { id, policy, ...missing };
    if (parked[id]) return { ...unavailable, status: 'Parked' };
    const node = nodes.find((entry) => entry.id === id);
    if (!node) return { ...unavailable, status: 'Not enrolled' };

    const ssh = sshArgs(node);
    const [health, log] = await Promise.all([
      run([...ssh, 'sh -s -- dashboard'], { input: probe, timeoutMs }),
      run([...ssh, watchdogTail], { timeoutMs }),
    ]);
    const signals = dashboardSignals(
      health.ok ? health.stdout : '',
      log.ok ? log.stdout : ''
    );
    const { t3Restarts24h } = signals;
    return {
      id,
      policy,
      status:
        t3Restarts24h !== null && t3Restarts24h > restartLimit
          ? 'Degraded'
          : health.ok || log.ok
            ? 'Reached'
            : 'Unavailable',
      ...signals,
    };
  });
  const metrics =
    inference &&
    (await dashboardMetrics(inference, workers, {
      selected,
      readInferenceMetrics,
      run,
      parked,
      nodes,
    }));
  const sampledAt = new Date().toISOString();
  const cell = (value: number | null, suffix = '') =>
    value === null ? 'Unavailable' : `${value}${suffix}`;
  const body = rows.map(
    (row) =>
      `<tr><th scope="row">${escapeHtml(row.id)}</th><td>${row.policy.workloads.join(', ') || 'Management'}</td><td>${row.policy.draining ? 'Draining' : row.status}</td><td>${cell(row.cpuLoad)}</td><td>${cell(row.memoryAvailablePct, '%')}</td><td>${cell(row.cpuPsiAvg10Pct, '%')}</td><td>${cell(row.t3Restarts24h)}</td></tr>`
  );
  const details = rows.map((row) => {
    const probes = row.t3Probes24h;
    const history = probes
      ? `${probes.answered} answered, ${probes.failed} failed probes in ${probes.episodes} episodes, ${probes.repeatFailures} repeat failures, ${probes.recoveries} confirmed ${probes.recoveries === 1 ? 'recovery' : 'recoveries'}. Latest recovery (first failure to next answer): ${cell(probes.lastRecoveryIntervalSeconds, ' s')}`
      : 'Unavailable';
    return `<h3>${escapeHtml(row.id)}</h3>
<p>Memory PSI: ${cell(row.memoryPsiAvg10Pct, '%')} · I/O PSI: ${cell(row.ioPsiAvg10Pct, '%')} · Full I/O stalls: ${cell(row.ioFullPsiAvg10Pct, '%')}</p>
<p>T3 probes (24 h): ${history}</p>
${row.findings.map(({ remedy }) => `<p>${escapeHtml(remedy.action)}</p>`).join('')}`;
  });
  return {
    exitCode: 0,
    data: {
      version: 1,
      sampledAt,
      workers: rows,
      ...(metrics && { inference: metrics }),
    },
    text: `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Worker monitoring</title>
<style>
  :root { color-scheme: light dark; font: 1rem system-ui, sans-serif; }
  body { margin: 2rem auto; max-width: 72rem; padding: 0 1rem; }
  .measurements { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; }
  th, td { padding: .65rem; border-bottom: 1px solid GrayText; text-align: left; }
  td { font-variant-numeric: tabular-nums; }
</style>
<h1>Worker monitoring</h1>
<p>Snapshot completed <time datetime="${sampledAt}">${sampledAt}</time>.</p>
<div class="measurements"><table>
<thead><tr><th scope="col">Worker</th><th scope="col">Workloads</th><th scope="col">Status</th><th scope="col">CPU load (1 min)</th><th scope="col">Available memory</th><th scope="col">CPU PSI (10 s)</th><th scope="col">T3 restarts (24 h)</th></tr></thead>
<tbody>${body.join('\n')}</tbody>
</table></div>
<p>Counts are watchdog restarts after T3 stopped responding. More than ${restartLimit} in 24 hours marks a worker degraded.</p>
<h2>Pressure and recovery</h2>
<p>PSI measures stalls over 10 seconds. Full I/O stalls affect all non-idle tasks. Time blocked on development work is unknown.</p>
${details.join('\n')}${metrics ? inferenceHtml(metrics) : ''}
</html>`,
  };
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}
