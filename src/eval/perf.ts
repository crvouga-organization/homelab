import { Prompts } from '../workload/prompts';
import {
  Observer,
  send,
  summarizeRun,
  type Outcome,
  type RunnerOptions,
  type RunnerServices,
} from '../workload/runner';
import { summarize } from '../workload/statistics';
import { sum } from '../workload/metrics';
import type { TelemetrySampler } from './telemetry';
import { analyzeThermal } from './telemetry';
import type { PerfResult, RequestRecord, SoakResult } from './types';

export interface PerfStageOptions {
  endpoint: string;
  model: string;
  key?: string;
  concurrency: number;
  promptTokens: number;
  warmDeltaTokens: number;
  outputTokens: number;
  wordsPerToken: number;
  runStartMs: number;
}

interface RecordInput {
  id: string;
  stage: RequestRecord['stage'];
  outcome: Outcome;
  due: number;
  runStartMs: number;
  concurrency: number;
  contextTarget: number;
}

function roundOrNull(value: number | null, digits: number): number | null {
  return value === null ? null : Number(value.toFixed(digits));
}

function computeRates(outcome: Outcome, due: number, e2e: number) {
  if (!outcome.ok) {
    return { ttft: null, itl: null, outTps: null, promptTps: null };
  }
  const ttft =
    outcome.first !== null ? Math.max(0, (outcome.first - due) / 1000) : null;
  const decodeMs =
    outcome.first !== null && outcome.end > outcome.first
      ? outcome.end - outcome.first
      : 0;
  const hasMulti = outcome.output > 1 && decodeMs > 0;
  const itl = hasMulti ? decodeMs / 1000 / (outcome.output - 1) : null;
  const outTps = hasMulti
    ? ((outcome.output - 1) * 1000) / decodeMs
    : outcome.output > 0 && e2e > 0
      ? outcome.output / e2e
      : null;
  const uncached = Math.max(0, outcome.prompt - outcome.cached);
  const promptTps = ttft && uncached > 0 ? uncached / ttft : null;
  return { ttft, itl, outTps, promptTps };
}

function toRecord(input: RecordInput): RequestRecord {
  const { outcome, runStartMs, due } = input;
  const e2e = Math.max(0, (outcome.end - due) / 1000);
  const rates = computeRates(outcome, due, e2e);
  return {
    id: input.id,
    stage: input.stage,
    startedAtMs: Math.max(0, Math.round(outcome.start - runStartMs)),
    firstTokenMs:
      outcome.first === null
        ? null
        : Math.max(0, Math.round(outcome.first - runStartMs)),
    endedAtMs: Math.max(0, Math.round(outcome.end - runStartMs)),
    ok: outcome.ok,
    httpStatus: outcome.ok ? 200 : null,
    errorKind: outcome.ok ? null : 'http',
    promptTokens: outcome.prompt,
    cachedTokens: outcome.cached,
    outputTokens: outcome.output,
    ttftSeconds: roundOrNull(rates.ttft, 5),
    itlSeconds: roundOrNull(rates.itl, 6),
    e2eSeconds: Number(e2e.toFixed(5)),
    pauseSeconds:
      outcome.ok && outcome.pause > 0
        ? Number((outcome.pause / 1000).toFixed(5))
        : null,
    outputTokensPerSecond: roundOrNull(rates.outTps, 3),
    promptTokensPerSecond: roundOrNull(rates.promptTps, 3),
    concurrency: input.concurrency,
    contextTarget: input.contextTarget,
  };
}

function concurrentDecodeSpeed(sent: readonly (Outcome & { due: number })[]) {
  const wrote = sent.filter(
    (entry): entry is Outcome & { due: number; first: number } =>
      entry.ok && entry.first !== null && entry.output > 1
  );
  if (!wrote.length || wrote.length < sent.length) return null;
  const from = Math.max(...wrote.map(({ first }) => first));
  const to = Math.min(...wrote.map(({ end }) => end));
  if (to <= from) return null;
  return Number(
    sum(
      wrote.map(
        ({ first, end, output }) =>
          ((output - 1) * 1000) / Math.max(1, end - first)
      )
    ).toFixed(3)
  );
}

async function runBurst(
  stage: 'perf-cold' | 'perf-warm',
  prompts: readonly string[],
  options: PerfStageOptions,
  services: RunnerServices
) {
  const runnerOpts: Pick<RunnerOptions, 'endpoint' | 'model' | 'key'> = {
    endpoint: options.endpoint,
    model: options.model,
    ...(options.key ? { key: options.key } : {}),
  };
  const observer = new Observer(runnerOpts, services);
  await observer.start();
  const due = services.now();
  const sent = await Promise.all(
    prompts.map(async (prompt) => ({
      ...(await send(
        { prompt, output: options.outputTokens },
        runnerOpts,
        services
      )),
      due,
    }))
  );
  const seconds = Math.max(
    0,
    (Math.max(...sent.map((s) => s.end)) - due) / 1000
  );
  const observed = await observer.stop();
  const run = {
    ...summarizeRun(stage, sent, { skipped: 0, seconds }),
    ...observed,
  };
  const contextTarget =
    stage === 'perf-cold'
      ? options.promptTokens
      : options.promptTokens + options.warmDeltaTokens;
  const records = sent.map((entry, idx) =>
    toRecord({
      id: `${stage}-${idx + 1}`,
      stage,
      outcome: entry,
      due,
      runStartMs: options.runStartMs,
      concurrency: options.concurrency,
      contextTarget,
    })
  );
  return { sent, run, records };
}

/** Runs cold + warm prefix-cache probes to measure throughput, latency and
 * KV prefix-cache reuse on any OpenAI-compatible endpoint. */
export async function runPerfStage(
  options: PerfStageOptions,
  services: RunnerServices
): Promise<{ result: PerfResult; records: RequestRecord[] }> {
  const warmTokens = options.promptTokens + options.warmDeltaTokens;
  const specs = Array.from({ length: options.concurrency }, (_, index) => ({
    session: 10_000 + index,
    epoch: 0,
    base: null,
    prompt: warmTokens,
  }));
  const prompts = new Prompts(specs, options.wordsPerToken);
  const coldTexts = specs.map((spec) => prompts.of(spec, options.promptTokens));
  const warmTexts = specs.map((spec) => prompts.of(spec, warmTokens));

  const cold = await runBurst('perf-cold', coldTexts, options, services);
  const warm = await runBurst('perf-warm', warmTexts, options, services);
  const records = [...cold.records, ...warm.records];

  const coldFirsts = cold.sent.flatMap((s) =>
    s.ok && s.first !== null ? [s.first - s.due] : []
  );
  const coldRead = sum(
    cold.sent.map((s) => (s.ok ? Math.max(0, s.prompt - s.cached) : 0))
  );
  const coldPrefill =
    coldFirsts.length === options.concurrency && coldRead > 0
      ? Number(((coldRead * 1000) / Math.max(1, ...coldFirsts)).toFixed(3))
      : null;

  const coldTtftMed = cold.run.firstToken?.median ?? null;
  const warmTtftMed = warm.run.firstToken?.median ?? null;
  const prefixSpeedup =
    coldTtftMed !== null && warmTtftMed !== null && warmTtftMed > 0
      ? Number((coldTtftMed / warmTtftMed).toFixed(3))
      : null;

  const okRecords = records.filter((r) => r.ok);
  const ttft = summarize(
    okRecords.flatMap((r) => (r.ttftSeconds !== null ? [r.ttftSeconds] : []))
  );
  const itl = summarize(
    okRecords.flatMap((r) => (r.itlSeconds !== null ? [r.itlSeconds] : []))
  );
  const e2e = summarize(okRecords.map((r) => r.e2eSeconds));

  return {
    records,
    result: {
      wordsPerToken: options.wordsPerToken,
      promptTokens: options.promptTokens,
      warmDeltaTokens: options.warmDeltaTokens,
      outputTokens: options.outputTokens,
      concurrency: options.concurrency,
      cold: cold.run,
      warm: warm.run,
      prefixCacheHitRate: warm.run.engineReuse ?? warm.run.prefixReuse,
      prefixSpeedup,
      decodeTokensPerSecond: concurrentDecodeSpeed(warm.sent),
      coldPrefillTokensPerSecond: coldPrefill,
      ttftSeconds: ttft,
      itlSeconds: itl,
      e2eSeconds: e2e,
    },
  };
}

export interface SoakStageOptions {
  endpoint: string;
  model: string;
  key?: string;
  durationSeconds: number;
  cooldownSeconds: number;
  concurrency: number;
  promptTokens: number;
  outputTokens: number;
  wordsPerToken: number;
  runStartMs: number;
  telemetryIntervalMs?: number;
}

function windowThroughput(
  records: readonly RequestRecord[],
  fromMs: number,
  toMs: number
): number | null {
  const slice = records.filter(
    (r) => r.ok && r.endedAtMs >= fromMs && r.endedAtMs <= toMs
  );
  const spanSec = (toMs - fromMs) / 1000;
  if (!slice.length || spanSec <= 0) return null;
  return Number((sum(slice.map((r) => r.outputTokens)) / spanSec).toFixed(3));
}

/** Deterministic sustained thermal/power soak with continuous concurrency,
 * 1 Hz telemetry during baseline/load/cooldown, and throughput retention check. */
export async function runSoakStage(
  options: SoakStageOptions,
  services: RunnerServices,
  sampler?: TelemetrySampler | null
): Promise<{ result: SoakResult; records: RequestRecord[] }> {
  const runnerOpts: Pick<RunnerOptions, 'endpoint' | 'model' | 'key'> = {
    endpoint: options.endpoint,
    model: options.model,
    ...(options.key ? { key: options.key } : {}),
  };

  sampler?.setPhase('load');
  const soakStart = services.now();
  const soakEnd = soakStart + options.durationSeconds * 1000;
  const records: RequestRecord[] = [];
  let seq = 0;

  await Promise.all(
    Array.from({ length: options.concurrency }, async (_, workerIdx) => {
      let iter = 0;
      while (services.now() < soakEnd) {
        const spec = {
          session: 50_000 + workerIdx * 10_000 + iter,
          epoch: iter,
          base: null,
          prompt: options.promptTokens,
        };
        const prompt = new Prompts([spec], options.wordsPerToken).of(spec);
        const due = services.now();
        const id = `soak-${++seq}`;
        const outcome = await send(
          { prompt, output: options.outputTokens },
          runnerOpts,
          services
        );
        records.push(
          toRecord({
            id,
            stage: 'soak',
            outcome,
            due,
            runStartMs: options.runStartMs,
            concurrency: options.concurrency,
            contextTarget: options.promptTokens,
          })
        );
        iter++;
      }
    })
  );

  const actualLoadEnd = services.now();
  const elapsedSeconds = Math.max(0.001, (actualLoadEnd - soakStart) / 1000);

  if (options.cooldownSeconds > 0 && sampler) {
    sampler.setPhase('cooldown');
    await sampler.sampleOnce();
    await services.sleep(options.cooldownSeconds * 1000);
    await sampler.sampleOnce();
  }

  const samples = sampler ? await sampler.stop() : [];
  const thermal = analyzeThermal(samples, options.telemetryIntervalMs ?? 1000);

  const ok = records.filter((r) => r.ok);
  const failed = records.length - ok.length;
  const totalOut = sum(ok.map((r) => r.outputTokens));
  const outTps = Number((totalOut / elapsedSeconds).toFixed(3));

  const relStart = soakStart - options.runStartMs;
  const relEnd = actualLoadEnd - options.runStartMs;
  const sliceMs = Math.max(1, (relEnd - relStart) * 0.2);
  const firstTps =
    ok.length >= 4 ? windowThroughput(ok, relStart, relStart + sliceMs) : null;
  const lastTps =
    ok.length >= 4 ? windowThroughput(ok, relEnd - sliceMs, relEnd) : null;
  const retention =
    firstTps !== null && lastTps !== null && firstTps > 0
      ? Number((lastTps / firstTps).toFixed(4))
      : null;

  return {
    records,
    result: {
      durationSeconds: Number(elapsedSeconds.toFixed(2)),
      cooldownSeconds: options.cooldownSeconds,
      concurrency: options.concurrency,
      promptTokens: options.promptTokens,
      outputTokens: options.outputTokens,
      requestsSent: records.length,
      requestsFailed: failed,
      outputTokensPerSecond: outTps,
      firstWindowOutputTokensPerSecond: firstTps,
      lastWindowOutputTokensPerSecond: lastTps,
      throughputRetention: retention,
      ttftSeconds: summarize(
        ok.flatMap((r) => (r.ttftSeconds !== null ? [r.ttftSeconds] : []))
      ),
      itlSeconds: summarize(
        ok.flatMap((r) => (r.itlSeconds !== null ? [r.itlSeconds] : []))
      ),
      e2eSeconds: summarize(ok.map((r) => r.e2eSeconds)),
      thermal,
    },
  };
}
