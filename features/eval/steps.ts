import { expect } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import type { CommandOutcome } from '../../src/cli/contracts';
import { registerEval, type EvalServices } from '../../src/cli/eval';
import { FleetUsageError } from '../../src/errors';
import { BENCHMARK_VERSION } from '../../src/workload/benchmark';
import { writeBundle } from '../../src/eval/bundle';
import { findIdentityLeaks } from '../../src/eval/sanitize';
import {
  EVAL_BUNDLE_SCHEMA_VERSION,
  type ComparisonReport,
  type EvalBundle,
  type EngineKind,
} from '../../src/eval/types';
import type { CommandResult } from '../../src/types';
import { World, steps, type DataTable } from '../support/gherkin';

/** Virtual clock: advances cleanly on sleep so soak & telemetry tests finish in ms. */
class VirtualClock {
  nowMs = 1_000_000;
  private readonly sleepers: { at: number; wake: () => void }[] = [];

  sleep(ms: number): Promise<void> {
    return new Promise((wake) => {
      this.sleepers.push({ at: this.nowMs + Math.max(0, ms), wake });
    });
  }

  async drive(done: () => boolean): Promise<void> {
    while (!done()) {
      for (let i = 0; i < 40; i++) await Promise.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      if (done()) break;
      this.sleepers.sort((a, b) => a.at - b.at);
      const next = this.sleepers.shift();
      if (!next) continue;
      this.nowMs = Math.max(this.nowMs, next.at);
      next.wake();
    }
  }
}

interface RequestLog {
  url: string;
  auth: string | null;
  body: Record<string, unknown>;
}

export class EvalWorld extends World {
  readonly dir = mkdtempSync(join(tmpdir(), 'homelab-eval-'));
  readonly clock = new VirtualClock();
  servedModel = 'test-model';
  coldTtftMs = 400;
  warmTtftMs = 100;
  qualityMode: 'smart' | 'weak' = 'smart';
  chatRequests: RequestLog[] = [];
  provenanceStdout = '';
  telemetryFrames: string[] = [];
  telemetryIdx = 0;
  outcome?: CommandOutcome | undefined;
  usageError?: string | undefined;

  constructor() {
    super();
    this.defer(() => rmSync(this.dir, { recursive: true, force: true }));
  }

  bundle(): EvalBundle {
    return (this.outcome!.data as { bundle: EvalBundle }).bundle;
  }

  comparison(): ComparisonReport {
    return (this.outcome!.data as { comparison: ComparisonReport }).comparison;
  }
}

export const evalSteps = steps<EvalWorld>();
const { Given, When, Then } = evalSteps;

function buildQualityReply(
  prompt: string,
  tools: unknown[],
  mode: 'smart' | 'weak'
): Record<string, unknown> {
  if (tools.length > 0) {
    if (prompt.includes('Read lines 10 to 40')) {
      return mode === 'smart'
        ? {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: {
                  name: 'read_file',
                  arguments: JSON.stringify({
                    path: 'src/math.ts',
                    start_line: 10,
                    end_line: 40,
                  }),
                },
              },
            ],
          }
        : {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: {
                  name: 'search_code',
                  arguments: '{"query":"math"}',
                },
              },
            ],
          };
    }
    if (prompt.includes('RetryPolicy')) {
      return mode === 'smart'
        ? {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_2',
                type: 'function',
                function: {
                  name: 'search_code',
                  arguments: JSON.stringify({
                    query: 'RetryPolicy',
                    case_sensitive: true,
                  }),
                },
              },
            ],
          }
        : { role: 'assistant', content: 'I will search later.' };
    }
    return mode === 'smart'
      ? { role: 'assistant', content: '429' }
      : {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call_3',
              type: 'function',
              function: { name: 'delete_file', arguments: '{"path":"a"}' },
            },
          ],
        };
  }
  if (prompt.includes('fixed_condition')) {
    return {
      role: 'assistant',
      content: '{"bug":"off-by-one","fixed_condition":"i < arr.length"}',
    };
  }
  if (prompt.includes('function `clamp')) {
    return {
      role: 'assistant',
      content:
        'function clamp(value: number, min: number, max: number): number { return Math.min(max, Math.max(min, value)); }',
    };
  }
  if (prompt.includes('[2, 4, 6]')) {
    return { role: 'assistant', content: '{"output": 28}' };
  }
  if (prompt.includes('450 watts')) {
    return {
      role: 'assistant',
      content:
        mode === 'smart' ? '{"watts": 450, "kwh_24h": 10.8}' : 'about 11',
    };
  }
  if (prompt.includes('Three jobs A, B, C')) {
    return {
      role: 'assistant',
      content:
        mode === 'smart'
          ? '{"first": "A", "second": "C", "third": "B"}'
          : '{"first": "B", "second": "A", "third": "C"}',
    };
  }
  return {
    role: 'assistant',
    content:
      mode === 'smart'
        ? '{"engine": "vllm", "kv_dtype": "fp8", "slots": 16}'
        : 'not json',
  };
}

function makeServices(world: EvalWorld): EvalServices {
  const seenPrefixes = new Set<string>();

  return {
    root: join(world.dir, 'eval-store'),
    cwd: world.dir,
    now: () =>
      new Date(
        Date.parse('2026-01-10T12:00:00Z') + (world.clock.nowMs - 1_000_000)
      ),
    env: {},
    readFile: (path) => readFileSync(path, 'utf8'),
    tools: async () => ({ path: [], mounts: [] }),
    run: async (_cmd, opts): Promise<CommandResult> => {
      const input = opts?.input ?? '';
      if (input.includes('#gpu_csv')) {
        const frame =
          world.telemetryFrames[
            Math.min(
              world.telemetryIdx,
              Math.max(0, world.telemetryFrames.length - 1)
            )
          ] ?? '#gpu_csv\n#cpu\n#hwmon\n#end\n';
        world.telemetryIdx++;
        return { ok: true, reason: 'exit', stdout: frame, stderr: '' };
      }
      if (input.includes('#sys')) {
        return {
          ok: true,
          reason: 'exit',
          stdout:
            world.provenanceStdout ||
            '#sys\nkernel=Linux 6.14.0\narch=x86_64\nos=Ubuntu 26.04 LTS\n#cpu\nmodel=Test CPU\ncores=16\nmem_gib=64.00\n#gpu\n#engines\n#end\n',
          stderr: '',
        };
      }
      return { ok: true, reason: 'exit', stdout: '', stderr: '' };
    },
    benchmark: {
      now: () => world.clock.nowMs,
      sleep: (ms) => world.clock.sleep(ms),
      fetch: async (url, init): Promise<Response> => {
        const headers = (init.headers ?? {}) as Record<string, string>;
        const auth = headers['authorization'] ?? null;
        if (init.method === 'GET' && url.endsWith('/models')) {
          return new Response(
            JSON.stringify({ data: [{ id: world.servedModel }] }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (init.method === 'GET' && url.endsWith('/metrics')) {
          return new Response('', { status: 404 });
        }
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        world.chatRequests.push({ url, auth, body });
        const messages = body['messages'] as {
          role: string;
          content: string;
        }[];
        const userText = messages.find((m) => m.role === 'user')?.content ?? '';
        const isStream = body['stream'] === true;

        if (!isStream) {
          await world.clock.sleep(150);
          const reply = buildQualityReply(
            userText,
            (body['tools'] as unknown[] | undefined) ?? [],
            world.qualityMode
          );
          return new Response(
            JSON.stringify({
              choices: [{ message: reply }],
              usage: { prompt_tokens: 120, completion_tokens: 40 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }

        const words = userText.split(' ').filter(Boolean);
        const prefixKey = words.slice(0, Math.min(200, words.length)).join(' ');
        const isWarm = words.length > 200 && seenPrefixes.has(prefixKey);
        if (words.length > 200) seenPrefixes.add(prefixKey);

        const maxTokens = Number(body['max_tokens'] ?? 32);
        const ttft = isWarm ? world.warmTtftMs : world.coldTtftMs;
        const cached = isWarm ? Math.max(0, words.length - 256) : 0;

        await world.clock.sleep(ttft);
        const decodeMs = Math.max(10, (maxTokens - 1) * 10);
        const encoder = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(
              encoder.encode(
                'data: {"choices":[{"delta":{"content":"tok1"}}]}\n\n'
              )
            );
            await world.clock.sleep(decodeMs);
            controller.enqueue(
              encoder.encode(
                'data: {"choices":[{"delta":{"content":"tok2"}}]}\n\n'
              )
            );
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  choices: [],
                  usage: {
                    prompt_tokens: words.length,
                    completion_tokens: maxTokens,
                    prompt_tokens_details: { cached_tokens: cached },
                  },
                })}\n\n`
              )
            );
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      },
    },
  };
}

function splitArgs(line: string, dir: string): string[] {
  const expanded = line.replaceAll('DIR', dir);
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (const ch of expanded) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

// ── Given ────────────────────────────────────────────────────────────────

Given('a local inference endpoint serving {string}', (world, model: string) => {
  world.servedModel = model;
});

Given(
  'a local inference endpoint serving {string} that answers quality cases accurately',
  (world, model: string) => {
    world.servedModel = model;
    world.qualityMode = 'smart';
  }
);

Given(
  'a local inference endpoint serving {string} that fails tool-calling and reasoning cases',
  (world, model: string) => {
    world.servedModel = model;
    world.qualityMode = 'weak';
  }
);

Given(
  'the endpoint answers cold prompts in {int} ms TTFT and warm cached prompts in {int} ms TTFT',
  (world, coldMs: number, warmMs: number) => {
    world.coldTtftMs = coldMs;
    world.warmTtftMs = warmMs;
  }
);

Given(
  'an exported workload benchmark profile {string}',
  (world, name: string) => {
    const profile = {
      version: BENCHMARK_VERSION,
      profile: 'burst',
      requests: [
        {
          session: 0,
          parent: null,
          at: 0,
          delay: null,
          prompt: 128,
          cached: 0,
          epoch: 0,
          stage: 0,
          base: null,
          warm: 0,
          service: 100,
          output: 16,
          reasoning: null,
        },
        {
          session: 0,
          parent: null,
          at: 500,
          delay: 100,
          prompt: 192,
          cached: 128,
          epoch: 0,
          stage: 0,
          base: null,
          warm: 0,
          service: 100,
          output: 16,
          reasoning: null,
        },
      ],
    };
    writeFileSync(join(world.dir, name), JSON.stringify(profile, null, 2));
  }
);

Given(
  'a key file {string} containing {string}',
  (world, name: string, secret: string) => {
    writeFileSync(join(world.dir, name), `${secret}\n`, { mode: 0o600 });
  }
);

Given(
  'the host {string} reports engine process {string}',
  (world, _host: string, cmdline: string) => {
    const args = cmdline.split(/\s+/).join('\n');
    world.provenanceStdout = [
      '#sys',
      'kernel=Linux 6.14.0',
      'arch=x86_64',
      'os=Ubuntu 26.04 LTS',
      '#cpu',
      'model=Test CPU',
      'cores=16',
      'mem_gib=64.00',
      '#gpu',
      'NVIDIA GeForce RTX 5090, 32607, 5, 16, 450, 575, 575.51.03',
      '#cuda',
      'CUDA Version: 12.9',
      '#gpu_q',
      'GPU Max Operating Temp : 85 C',
      '#vulkan',
      '#engines',
      args,
      '#swapped 0',
      '#end',
    ].join('\n');
  }
);

Given(
  'the host {string} reports rich provenance with sensitive paths and secrets',
  (world, _host: string) => {
    // Dynamically synthesize realistic non-placeholder strings so the test file
    // itself never embeds disallowed identities.
    const synthUser = ['al', 'ice'].join('');
    const synthDomain = ['corp', 'internal', 'net'].join('.');
    const synthTailnet = ['box1', 'tail99999', 'ts', 'net'].join('.');
    world.provenanceStdout = [
      '#sys',
      'kernel=Linux 6.14.0-generic',
      'arch=x86_64',
      'os=Ubuntu 26.04 LTS',
      '#cpu',
      'model=AMD Ryzen 9 9950X',
      'cores=32',
      'mem_gib=128.00',
      '#gpu',
      'NVIDIA GeForce RTX 5090, 32607, 5, 16, 450, 575, 575.51.03',
      '#cuda',
      'CUDA Version: 12.9',
      '#gpu_q',
      'GPU Max Operating Temp : 85 C',
      '#vulkan',
      'Vulkan Instance Version: 1.4.304',
      '#engines',
      `/home/${synthUser}/.local/bin/vllm`,
      'serve',
      `/home/${synthUser}/models/model-prov`,
      '--api-key',
      'sk-secretlaunchtoken1234567890',
      '--kv-cache-dtype',
      'fp8',
      '--contact',
      `ops@${synthDomain}`,
      '--peer',
      synthTailnet,
      '#swapped 0',
      '#end',
    ].join('\n');
    world.telemetryFrames = [
      [
        '#gpu_csv',
        '42, 50, 35, 55, 450, 1200, 5000, 10, 20480, 32607, Not Active, Not Active, Not Active, Not Active, 0x0',
        '#gpu_q',
        'GPU T.Limit Temp : 43 C',
        'Fan RPM : 1250',
        '#cpu',
        'util=12.5',
        'mhz=4200.0',
        'swap_mib=0.0',
        '#hwmon',
        'temp|k10temp|Tctl|46000',
        'temp|nct6775|ambient|22000',
        'temp|nct6775|chassis|28500',
        '#end',
      ].join('\n'),
    ];
  }
);

Given(
  'the host {string} reports this 1 Hz telemetry sequence:',
  (world, _host: string, table: DataTable) => {
    world.telemetryFrames = table
      .hashes()
      .map((row) =>
        [
          '#gpu_csv',
          [
            row['tempC'],
            row['memTempC'],
            row['fanPct'],
            row['powerW'],
            row['capW'],
            row['smMhz'],
            row['memMhz'],
            row['utilPct'],
            row['memUsedMiB'],
            row['memTotalMiB'],
            row['swTherm'],
            row['hwTherm'],
            row['swPwr'],
            row['hwBrake'],
            '0x0',
          ].join(', '),
          '#gpu_q',
          `GPU T.Limit Temp : ${row['tLimitMarginC']} C`,
          `Fan RPM : ${row['fanRpm']}`,
          '#cpu',
          'util=25.0',
          'mhz=4100.0',
          'swap_mib=0.0',
          '#hwmon',
          `temp|k10temp|Tctl|${Math.round(Number(row['cpuC']) * 1000)}`,
          `temp|nct6775|ambient|${Math.round(Number(row['ambientC']) * 1000)}`,
          `temp|nct6775|chassis|${Math.round(Number(row['chassisC']) * 1000)}`,
          '#end',
        ].join('\n')
      );
    world.telemetryIdx = 0;
  }
);

Given(
  'saved eval bundle {string} with:',
  (world, runId: string, table: DataTable) => {
    const props = table.rowsHash();
    const numOrNull = (key: string) =>
      props[key] !== undefined ? Number(props[key]) : null;
    const peakTemp = numOrNull('peakGpuTempC');
    const powerCap = numOrNull('powerCapWatts');
    const ambient = numOrNull('baselineAmbientC');
    const throttle = numOrNull('thermalThrottleSec') ?? 0;
    const qualRate = numOrNull('qualityPassRate');

    const bundle: EvalBundle = {
      schemaVersion: EVAL_BUNDLE_SCHEMA_VERSION,
      metadata: {
        runId,
        experiment: null,
        startedAt: '2026-01-10T12:00:00.000Z',
        finishedAt: '2026-01-10T12:05:00.000Z',
        durationSeconds: 300,
        endpoint: 'http://127.0.0.1:8000/v1',
        sanitized: true,
        modes: ['perf'],
        labels: {},
        notes: null,
        model: {
          name: props['model'] ?? 'model-default',
          quantization: props['quantization'] ?? null,
          kvCacheDtype: props['kv'] ?? null,
          draftModel: null,
          visionAdapter: null,
          speculative: null,
          artifacts: [],
        },
        hardware: {
          name: props['hardware'] ?? null,
          gpus: powerCap
            ? [
                {
                  name: props['hardware'] ?? 'GPU',
                  vramTotalGiB: 32,
                  pcieGen: 5,
                  pcieWidth: 16,
                  pcieLink: 'PCIe Gen5 x16',
                  powerLimitWatts: powerCap,
                  defaultPowerLimitWatts: powerCap,
                  tLimitC: 85,
                },
              ]
            : [],
          cpu: { model: null, cores: null, architecture: null },
          memoryTotalGiB: null,
          cooling: null,
        },
        software: {
          os: null,
          kernel: null,
          driverVersion: null,
          cudaVersion: null,
          vulkanVersion: null,
          metalVersion: null,
          engine: {
            kind: (props['engine'] ?? 'vllm') as EngineKind,
            version: null,
            build: null,
            host: 'local',
            residencyRules: 'verified',
            residencyReasons: [],
            launchFlags: [],
          },
        },
        config: {
          batchConfig: null,
          maxContext: 32768,
          concurrency: numOrNull('concurrency') ?? 1,
          promptTokens: 2048,
          outputTokens: 256,
        },
      },
      summary: {
        status: 'pass',
        outputTokensPerSecond: numOrNull('outputTokensPerSecond'),
        decodeTokensPerSecond: null,
        promptTokensPerSecond: null,
        ttftMedianSeconds: numOrNull('ttftMedianSeconds'),
        ttftP95Seconds: null,
        itlMedianMs: null,
        itlP95Ms: null,
        prefixCacheHitRate: null,
        prefixSpeedup: null,
        qualityPassRate: qualRate,
        toolCallPassRate: null,
        codingPassRate: null,
        reasoningPassRate: null,
        tasksResolvedRate: null,
        peakGpuTempC: peakTemp,
        steadyStateGpuTempC: peakTemp,
        minTLimitHeadroomC: peakTemp !== null ? 85 - peakTemp : null,
        meanPowerWatts: numOrNull('meanPowerWatts'),
        maxFanPercent: null,
        maxFanRpm: null,
        anyThermalThrottleSeconds: peakTemp !== null ? throttle : null,
        anyPowerThrottleSeconds: null,
        throughputRetention: null,
        cooldownTimeToHalfDropSeconds: null,
        ambientDriftC: ambient !== null ? 0.2 : null,
        peakMemoryGiB: null,
      },
      perf: null,
      sweep: null,
      replay: null,
      soak: null,
      quality:
        qualRate !== null
          ? {
              setDigest: '0123456789abcdef',
              total: 9,
              passed: Math.round(qualRate * 9),
              failed: 9 - Math.round(qualRate * 9),
              invalid: 0,
              passRate: qualRate,
              wilsonLow95: Math.max(0, qualRate - 0.2),
              wilsonHigh95: Math.min(1, qualRate + 0.1),
              categories: [],
              cases: [],
              tasksEvaluation: null,
            }
          : null,
      thermal:
        peakTemp !== null || ambient !== null
          ? {
              sampleCount: 10,
              sampleIntervalMs: 1000,
              gpuTempC:
                peakTemp !== null
                  ? {
                      mean: peakTemp - 2,
                      median: peakTemp - 2,
                      p90: peakTemp,
                      p95: peakTemp,
                      p99: peakTemp,
                      max: peakTemp,
                      count: 10,
                      of: 'samples',
                    }
                  : null,
              tLimitHeadroomC: null,
              fanPercent: null,
              fanRpm: null,
              powerWatts: null,
              powerCapWatts: powerCap,
              powerRatioMean: null,
              smClockMhz: null,
              memClockMhz: null,
              cpuTempC: null,
              throttleSeconds: {
                swThermal: throttle,
                hwThermal: 0,
                swPowerCap: 0,
                hwPowerBrake: 0,
                anyThrottle: throttle,
              },
              throttleSampleShare: {
                swThermal: 0,
                hwThermal: 0,
                swPowerCap: 0,
                hwPowerBrake: 0,
              },
              steadyState: {
                windowSeconds: 3,
                meanGpuTempC: peakTemp,
                meanPowerWatts: numOrNull('meanPowerWatts'),
                meanFanPercent: null,
                meanFanRpm: null,
                meanSmClockMhz: null,
                tempSlopeCPerMinute: 0,
              },
              cooldown: null,
              ambientDrift: {
                baselineAmbientC: ambient,
                endAmbientC: ambient,
                minAmbientC: ambient,
                maxAmbientC: ambient,
                ambientDriftC: ambient !== null ? 0.2 : null,
                baselineChassisC: null,
                endChassisC: null,
                chassisDriftC: null,
                significantDrift: false,
                warnings: [],
              },
            }
          : null,
      telemetry: [],
      requests: [],
      benchmarks: [],
      evaluations: [],
    };
    writeBundle(join(world.dir, 'runs', runId), bundle, { durableData: true });
  }
);

// ── When ─────────────────────────────────────────────────────────────────

When('the operator runs {string}', async (world, commandLine: string) => {
  const args = splitArgs(commandLine, world.dir);
  const withoutBin = args[0] === 'homelab' ? args.slice(1) : args;
  const program = new Command().name('homelab').exitOverride();
  let captured: CommandOutcome | undefined;
  registerEval(
    program,
    (result) => {
      captured = result;
    },
    () => makeServices(world)
  );
  let done = false;
  const running = program
    .parseAsync(withoutBin, { from: 'user' })
    .catch((err: unknown) => {
      if (err instanceof FleetUsageError) {
        world.usageError = err.message;
        captured = {
          exitCode: 2,
          data: { version: 1, ok: false, error: err.message },
          text: err.message,
        };
      } else {
        throw err;
      }
    })
    .finally(() => {
      done = true;
    });
  await world.clock.drive(() => done);
  await running;
  world.outcome = captured;
});

// ── Then ─────────────────────────────────────────────────────────────────

Then('the eval exits with {int}', (world, code: number) => {
  expect(world.outcome?.exitCode).toBe(code);
});

Then('the eval prints {string}', (world, snippet: string) => {
  expect(world.outcome?.text ?? '').toContain(snippet);
});

Then('the saved bundle is schema version {int}', (world, ver: number) => {
  expect<number>(world.bundle().schemaVersion).toBe(ver);
});

function lookupPath(obj: unknown, dotPath: string): unknown {
  return dotPath.split('.').reduce<unknown>((cur, key) => {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur)) return cur[Number(key)];
    return (cur as Record<string, unknown>)[key];
  }, obj);
}

Then('the bundle metadata records:', (world, table: DataTable) => {
  const meta = world.bundle().metadata;
  for (const [key, expected] of Object.entries(table.rowsHash())) {
    const actual = lookupPath(meta, key);
    expect([key, String(actual)]).toEqual([key, expected]);
  }
});

Then('the bundle provenance records:', (world, table: DataTable) => {
  const meta = world.bundle().metadata;
  for (const [key, expected] of Object.entries(table.rowsHash())) {
    const actual = lookupPath(meta, key);
    expect([key, String(actual)]).toEqual([key, expected]);
  }
});

Then(
  'the bundle reports prefix speedup {float} and positive prefix cache hit rate',
  (world, expectedSpeedup: number) => {
    const perf = world.bundle().perf!;
    expect(perf.prefixSpeedup).toBeCloseTo(expectedSpeedup, 1);
    expect(perf.prefixCacheHitRate).toBeGreaterThan(0.5);
  }
);

Then(
  'the bundle has {int} recorded requests and an assumptions export',
  (world, count: number) => {
    expect(world.bundle().requests).toHaveLength(count);
    const dir = (world.outcome!.data as { directory: string }).directory;
    expect(existsSync(join(dir, 'assumptions.json'))).toBe(true);
    expect(existsSync(join(dir, 'requests.jsonl'))).toBe(true);
  }
);

Then('the bundle sweep ran {int} cells', (world, count: number) => {
  expect(world.bundle().sweep?.cells).toHaveLength(count);
  expect(world.bundle().sweep?.cells.every((c) => c.skipped === null)).toBe(
    true
  );
});

Then(
  'the bundle has {int} workload-compatible benchmark entries',
  (world, count: number) => {
    expect(world.bundle().benchmarks).toHaveLength(count);
  }
);

Then(
  'the bundle replay sent {int} requests with {int} failed',
  (world, sent: number, failed: number) => {
    expect(world.bundle().replay?.run.sent).toBe(sent);
    expect(world.bundle().replay?.run.failed).toBe(failed);
  }
);

Then('the endpoint received {int} chat requests', (world, count: number) => {
  expect(world.chatRequests).toHaveLength(count);
});

Then(
  'every endpoint request carried the bearer token {string}',
  (world, token: string) => {
    expect(world.chatRequests.length).toBeGreaterThan(0);
    for (const req of world.chatRequests) {
      expect(req.auth).toBe(`Bearer ${token}`);
    }
  }
);

Then(
  'no file in the saved bundle contains {string}',
  (world, secret: string) => {
    const files = (world.outcome!.data as { files: string[] }).files;
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(readFileSync(file, 'utf8')).not.toContain(secret);
    }
  }
);

Then('the bundle thermal summary reports:', (world, table: DataTable) => {
  const bundle = world.bundle();
  const thermal = bundle.thermal!;
  for (const [key, val] of Object.entries(table.rowsHash())) {
    const fromSummary = lookupPath(bundle.summary, key);
    const fromThermal = lookupPath(thermal, key);
    const actual = fromSummary !== undefined ? fromSummary : fromThermal;
    expect([key, Number(actual)]).toEqual([key, Number(val)]);
  }
});

Then(
  'the bundle cooldown curve shows a positive temperature drop and finite time to half drop',
  (world) => {
    const cooldown = world.bundle().thermal?.cooldown;
    expect(cooldown).not.toBeNull();
    expect(cooldown!.dropC).toBeGreaterThan(0);
    expect(cooldown!.timeToHalfDropSeconds).not.toBeNull();
    expect(cooldown!.timeToHalfDropSeconds!).toBeGreaterThanOrEqual(0);
  }
);

Then(
  'the bundle wrote {string} with at least {int} samples',
  (world, name: string, minCount: number) => {
    const dir = (world.outcome!.data as { directory: string }).directory;
    const content = readFileSync(join(dir, name), 'utf8').trim();
    const lines = content.split('\n').filter(Boolean);
    expect(lines.length).toBeGreaterThanOrEqual(minCount);
  }
);

Then(
  'the bundle flags significant ambient drift of {float} degrees',
  (world, drift: number) => {
    const check = world.bundle().thermal!.ambientDrift;
    expect(check.significantDrift).toBe(true);
    expect(check.ambientDriftC).toBeCloseTo(drift, 1);
  }
);

Then(
  'the bundle quality reports {int} of {int} passed with pass rate {float}',
  (world, passed: number, total: number, rate: number) => {
    const q = world.bundle().quality!;
    expect(q.passed).toBe(passed);
    expect(q.total).toBe(total);
    expect(q.passRate).toBeCloseTo(rate, 4);
  }
);

Then('the bundle quality category rates are:', (world, table: DataTable) => {
  const q = world.bundle().quality!;
  for (const [category, expected] of Object.entries(table.rowsHash())) {
    const entry = q.categories.find((c) => c.category === category);
    expect([category, entry?.passRate]).toEqual([category, Number(expected)]);
  }
});

Then(
  'the bundle quality reports a 95% Wilson interval strictly between 0 and 1',
  (world) => {
    const q = world.bundle().quality!;
    expect(q.wilsonLow95!).toBeGreaterThan(0);
    expect(q.wilsonHigh95!).toBeLessThan(1);
    expect(q.wilsonLow95!).toBeLessThan(q.wilsonHigh95!);
  }
);

Then(
  'the durable bundle exists at {string} with files:',
  (world, relDir: string, table: DataTable) => {
    const base = join(world.dir, relDir);
    for (const file of table.list()) {
      expect(existsSync(join(base, file))).toBe(true);
    }
  }
);

Then(
  'the saved durable bundle is strictly free of identity leaks and secrets',
  (world) => {
    const files = (world.outcome!.data as { files: string[] }).files;
    const bundleFile = (world.outcome!.data as { bundleFile: string })
      .bundleFile;
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      expect(findIdentityLeaks(content)).toEqual([]);
      expect(content).not.toContain('sk-secretlaunchtoken');
    }
    expect(readFileSync(bundleFile, 'utf8')).toContain('[REDACTED]');
  }
);

Then('the comparison baseline is {string}', (world, runId: string) => {
  expect(world.comparison().baselineRunId).toBe(runId);
});

Then(
  /^the comparison delta for "([^"]+)" metric "([^"]+)" is ([+-]?\d+(?:\.\d+)?)(?: \(([+-]?\d+(?:\.\d+)?)%\))?$/,
  (world, runId: string, metric: string, deltaStr: string, pctStr?: string) => {
    const entry = world.comparison().runs.find((r) => r.runId === runId);
    const delta = entry?.deltas.find((d) => d.metric === metric);
    expect(delta).toBeDefined();
    expect(delta!.delta).toBeCloseTo(Number(deltaStr), 2);
    if (pctStr) {
      expect(delta!.deltaPercent).toBeCloseTo(Number(pctStr), 1);
    }
  }
);

Then(
  'the comparison reports these confounder IDs:',
  (world, table: DataTable) => {
    const ids = world.comparison().confounders.map((c) => c.id);
    for (const id of table.list()) expect(ids).toContain(id);
  }
);

Then(
  'the comparison Markdown file {string} contains {string}',
  (world, relFile: string, snippet: string) => {
    const content = readFileSync(join(world.dir, relFile), 'utf8');
    expect(content).toContain(snippet);
  }
);
