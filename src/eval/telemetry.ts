import type { Runner } from '../types';
import {
  detectEngineKind,
  judge,
  type DetectedEngineKind,
} from '../workload/engine';
import { summarize } from '../workload/statistics';
import { sanitizeLaunchFlags } from './sanitize';
import type {
  AmbientDriftCheck,
  CooldownCurve,
  GpuProvenance,
  HardwareProvenance,
  SoftwareProvenance,
  TelemetrySample,
  ThermalSummary,
} from './types';

/** Safe SSH host pattern matching `src/workload/engine.ts`. */
const HOST = /^(?!-)[A-Za-z0-9._@:-]{1,200}$/;

/** Lightweight 1 Hz telemetry sample script: reads GPU, CPU and chassis
 * sensors in one call without writing anything on the target machine. */
const TELEMETRY_SCRIPT = `echo '#gpu_csv'
if command -v nvidia-smi >/dev/null 2>&1; then
  nvidia-smi --query-gpu=temperature.gpu,temperature.memory,fan.speed,power.draw,power.limit,clocks.current.sm,clocks.current.memory,utilization.gpu,memory.used,memory.total,clocks_event_reasons.sw_thermal_slowdown,clocks_event_reasons.hw_thermal_slowdown,clocks_event_reasons.sw_power_cap,clocks_event_reasons.hw_power_brake_slowdown,clocks_event_reasons.active --format=csv,noheader,nounits 2>/dev/null || \
  nvidia-smi --query-gpu=temperature.gpu,temperature.memory,fan.speed,power.draw,power.limit,clocks.current.sm,clocks.current.memory,utilization.gpu,memory.used,memory.total,clocks_throttle_reasons.sw_thermal_slowdown,clocks_throttle_reasons.hw_thermal_slowdown,clocks_throttle_reasons.sw_power_cap,clocks_throttle_reasons.hw_power_brake_slowdown,clocks_throttle_reasons.active --format=csv,noheader,nounits 2>/dev/null || true
  echo '#gpu_q'
  nvidia-smi -q -d TEMPERATURE,FAN 2>/dev/null | grep -E 'T\\.Limit|Max Operating|Slowdown Temp|Fan Speed|Fan RPM' || true
fi
echo '#cpu'
awk '/^cpu / {u=$2+$3+$4; t=$2+$3+$4+$5+$6+$7+$8; if (t>0) printf "util=%.2f\\n", (u*100)/t}' /proc/stat 2>/dev/null || true
awk '/^cpu MHz/ {sum+=$4; n++} END {if (n>0) printf "mhz=%.1f\\n", sum/n}' /proc/cpuinfo 2>/dev/null || true
awk '/^(SwapTotal|SwapFree):/ {a[$1]=$2} END {if ("SwapTotal:" in a) printf "swap_mib=%.1f\\n", (a["SwapTotal:"]-a["SwapFree:"])/1024}' /proc/meminfo 2>/dev/null || true
echo '#hwmon'
for d in /sys/class/hwmon/hwmon*; do
  [ -d "$d" ] || continue
  n=$(cat "$d/name" 2>/dev/null || echo unknown)
  for f in "$d"/temp*_input; do
    [ -r "$f" ] || continue
    v=$(cat "$f" 2>/dev/null || continue)
    l=$(cat "\${f%_input}_label" 2>/dev/null || basename "$f" _input)
    echo "temp|$n|$l|$v"
  done
  for f in "$d"/fan*_input; do
    [ -r "$f" ] || continue
    v=$(cat "$f" 2>/dev/null || continue)
    l=$(cat "\${f%_input}_label" 2>/dev/null || basename "$f" _input)
    echo "fan|$n|$l|$v"
  done
done
echo '#end'`;

/** One-shot provenance probe: OS, kernel, driver, CUDA/Vulkan/Metal, GPU
 * PCIe & power caps, CPU model/cores, RAM, and active inference engine flags. */
const PROVENANCE_SCRIPT = `echo '#sys'
uname -sr 2>/dev/null | sed 's/^/kernel=/'
uname -m 2>/dev/null | sed 's/^/arch=/'
if [ -r /etc/os-release ]; then
  awk -F= '/^PRETTY_NAME=/ {gsub(/"/,"",$2); print "os="$2}' /etc/os-release
elif command -v sw_vers >/dev/null 2>&1; then
  echo "os=$(sw_vers -productName) $(sw_vers -productVersion)"
fi
echo '#cpu'
awk -F: '/^model name/ {gsub(/^ +/,"",$2); print "model="$2; exit}' /proc/cpuinfo 2>/dev/null || true
nproc 2>/dev/null | sed 's/^/cores=/' || sysctl -n hw.ncpu 2>/dev/null | sed 's/^/cores=/' || true
awk '/^MemTotal:/ {printf "mem_gib=%.2f\\n", $2/1048576}' /proc/meminfo 2>/dev/null || true
echo '#gpu'
if command -v nvidia-smi >/dev/null 2>&1; then
  nvidia-smi --query-gpu=name,memory.total,pcie.link.gen.current,pcie.link.width.current,power.limit,power.default_limit,driver_version --format=csv,noheader,nounits 2>/dev/null || true
  echo '#cuda'
  nvidia-smi 2>/dev/null | grep -oE 'CUDA Version: [0-9.]+' | head -n 1 || true
  echo '#gpu_q'
  nvidia-smi -q -d TEMPERATURE 2>/dev/null | grep -E 'Max Operating|Slowdown Temp|T\\.Limit' || true
fi
echo '#vulkan'
if command -v vulkaninfo >/dev/null 2>&1; then
  vulkaninfo --summary 2>/dev/null | grep -i 'Vulkan Instance Version' | head -n 1 || true
fi
echo '#engines'
for d in /proc/[0-9]*; do
  [ -r "$d/cmdline" ] || continue
  tr '\\0' '\\n' <"$d/cmdline" 2>/dev/null | grep -qE '(^|/)(vllm|llama-server|sglang|mlx_lm\\.server|mlx-lm|onnxruntime|onnx-genai)$|^(vllm|sglang|mlx_lm)\\.' || continue
  tr '\\n\\0' ' \\n' <"$d/cmdline" 2>/dev/null
  echo "#swapped $(awk '/^VmSwap:/ {print $2}' "$d/status" 2>/dev/null)"
done
echo '#end'`;

function execScript(host: string, script: string, run: Runner) {
  if (!HOST.test(host)) throw new Error('EVAL_ENGINE_UNREACHABLE');
  const command =
    host === 'local'
      ? ['sh', '-s']
      : ['ssh', '-T', '-o', 'BatchMode=yes', '--', host, 'sh', '-s'];
  return run(command, { input: script, timeoutMs: 20_000 });
}

function splitSections(output: string): Map<string, string[]> {
  const sections = new Map<string, string[]>();
  let current: string[] = [];
  for (const raw of output.split('\n')) {
    const line = raw.trim();
    const header = /^#([a-z_]+)$/.exec(line)?.[1];
    if (header) {
      current = [];
      sections.set(header, current);
    } else if (line) {
      current.push(line);
    }
  }
  return sections;
}

function num(value: string | undefined): number | null {
  if (!value) return null;
  const cleaned = value.trim();
  if (!cleaned || /^\[?N\/A\]?$/i.test(cleaned)) return null;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : null;
}

function activeFlag(value: string | undefined): boolean | null {
  if (!value) return null;
  const cleaned = value.trim().toLowerCase();
  if (cleaned === 'active') return true;
  if (cleaned === 'not active') return false;
  return null;
}

function parseGpuQuery(lines: readonly string[]): {
  tLimitDirectHeadroomC: number | null;
  maxOpTempC: number | null;
  fanRpm: number | null;
} {
  let tLimitDirectHeadroomC: number | null = null;
  let maxOpTempC: number | null = null;
  let fanRpm: number | null = null;
  for (const line of lines) {
    const tLimit = /T\.Limit Temp\s*:\s*(-?\d+(?:\.\d+)?)\s*C/i.exec(line);
    if (tLimit) tLimitDirectHeadroomC = Number(tLimit[1]);
    const maxOp =
      /(?:Max Operating|Slowdown) Temp\s*:\s*(\d+(?:\.\d+)?)\s*C/i.exec(line);
    if (maxOp && maxOpTempC === null) maxOpTempC = Number(maxOp[1]);
    const rpm = /Fan RPM\s*:\s*(\d+)/i.exec(line);
    if (rpm) fanRpm = Number(rpm[1]);
  }
  return { tLimitDirectHeadroomC, maxOpTempC, fanRpm };
}

function classifyTemp(
  key: string,
  celsius: number,
  state: {
    cpuTempC: number | null;
    ambientTempC: number | null;
    chassisTempC: number | null;
  }
): void {
  if (
    state.cpuTempC === null &&
    /k10temp|coretemp|tctl|package|cpu/i.test(key)
  ) {
    state.cpuTempC = celsius;
  }
  if (state.ambientTempC === null && /ambient|intake|inlet|room/i.test(key)) {
    state.ambientTempC = celsius;
  }
  if (
    state.chassisTempC === null &&
    /chassis|systin|motherboard|board|case|ec/i.test(key)
  ) {
    state.chassisTempC = celsius;
  }
}

function parseHwmon(lines: readonly string[]): {
  cpuTempC: number | null;
  ambientTempC: number | null;
  chassisTempC: number | null;
  gpuFanRpm: number | null;
  sensors: Record<string, number>;
} {
  const state = {
    cpuTempC: null as number | null,
    ambientTempC: null as number | null,
    chassisTempC: null as number | null,
    gpuFanRpm: null as number | null,
    sensors: {} as Record<string, number>,
  };
  for (const line of lines) {
    const [kind, chip = '', label = '', rawVal = ''] = line.split('|');
    const value = num(rawVal);
    if (value === null) continue;
    const key = `${chip}:${label}`.toLowerCase();
    if (kind === 'temp') {
      const celsius = Math.abs(value) > 1000 ? value / 1000 : value;
      state.sensors[key] = Number(celsius.toFixed(2));
      classifyTemp(key, celsius, state);
    } else if (kind === 'fan' && /gpu|nvidia|amdgpu|fan1/i.test(key)) {
      state.gpuFanRpm ??= value;
    }
  }
  return state;
}

function parseKeyValues(lines: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of lines) {
    const idx = line.indexOf('=');
    if (idx > 0) out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return out;
}

export interface TelemetryParseOptions {
  atMs: number;
  timestamp: string;
  phase: TelemetrySample['phase'];
  tLimitOverrideC?: number | null;
}

function resolveTLimitHeadroom(
  tempC: number | null,
  query: ReturnType<typeof parseGpuQuery>,
  tLimitOverrideC?: number | null
): { tLimitC: number | null; tLimitHeadroomC: number | null } {
  if (tLimitOverrideC != null && tempC !== null) {
    return {
      tLimitC: tLimitOverrideC,
      tLimitHeadroomC: Number((tLimitOverrideC - tempC).toFixed(2)),
    };
  }
  if (query.tLimitDirectHeadroomC !== null) {
    return {
      tLimitC:
        tempC !== null
          ? Number((tempC + query.tLimitDirectHeadroomC).toFixed(2))
          : null,
      tLimitHeadroomC: query.tLimitDirectHeadroomC,
    };
  }
  if (query.maxOpTempC !== null && tempC !== null) {
    return {
      tLimitC: query.maxOpTempC,
      tLimitHeadroomC: Number((query.maxOpTempC - tempC).toFixed(2)),
    };
  }
  return {
    tLimitC: query.maxOpTempC ?? tLimitOverrideC ?? null,
    tLimitHeadroomC: null,
  };
}

function toGiB(mib: number | null): number | null {
  return mib === null ? null : Number((mib / 1024).toFixed(3));
}

function buildGpuSample(
  cols: readonly string[],
  query: ReturnType<typeof parseGpuQuery>,
  hwmonFanRpm: number | null,
  tLimitOverrideC?: number | null
): TelemetrySample['gpu'] {
  const tempC = num(cols[0]);
  const powerWatts = num(cols[3]);
  const powerCapWatts = num(cols[4]);
  const { tLimitC, tLimitHeadroomC } = resolveTLimitHeadroom(
    tempC,
    query,
    tLimitOverrideC
  );
  const bitmask = cols[14];
  return {
    tempC,
    memoryTempC: num(cols[1]),
    tLimitC,
    tLimitHeadroomC,
    fanPercent: num(cols[2]),
    fanRpm: query.fanRpm ?? hwmonFanRpm,
    powerWatts,
    powerCapWatts,
    powerRatio:
      powerWatts !== null && powerCapWatts
        ? Number((powerWatts / powerCapWatts).toFixed(4))
        : null,
    smClockMhz: num(cols[5]),
    memClockMhz: num(cols[6]),
    utilizationPercent: num(cols[7]),
    memUsedGiB: toGiB(num(cols[8])),
    memTotalGiB: toGiB(num(cols[9])),
    throttleSwThermal: activeFlag(cols[10]),
    throttleHwThermal: activeFlag(cols[11]),
    throttleSwPowerCap: activeFlag(cols[12]),
    throttleHwPowerBrake: activeFlag(cols[13]),
    throttleBitmask: bitmask && !/^\[?N\/A\]?$/i.test(bitmask) ? bitmask : null,
  };
}

/** Parses one telemetry snapshot into a normalized `TelemetrySample`. */
export function parseTelemetrySample(
  output: string,
  options: TelemetryParseOptions
): TelemetrySample {
  const sections = splitSections(output);
  const csvLine = (sections.get('gpu_csv') ?? [])[0] ?? '';
  const cols = csvLine ? csvLine.split(',').map((part) => part.trim()) : [];
  const query = parseGpuQuery(sections.get('gpu_q') ?? []);
  const cpuKv = parseKeyValues(sections.get('cpu') ?? []);
  const hwmon = parseHwmon(sections.get('hwmon') ?? []);

  return {
    atMs: options.atMs,
    timestamp: options.timestamp,
    phase: options.phase,
    gpu: buildGpuSample(cols, query, hwmon.gpuFanRpm, options.tLimitOverrideC),
    cpu: {
      tempC: hwmon.cpuTempC,
      utilizationPercent: num(cpuKv['util']),
      packagePowerWatts: num(cpuKv['power_w']),
      freqMhz: num(cpuKv['mhz']),
      hostSwapMiB: num(cpuKv['swap_mib']),
    },
    chassis: {
      ambientTempC: hwmon.ambientTempC,
      chassisTempC: hwmon.chassisTempC,
      sensors: hwmon.sensors,
    },
  };
}

export interface ProbedProvenance {
  hardware: HardwareProvenance;
  software: SoftwareProvenance;
}

function parseEnginesSection(lines: readonly string[]): {
  kind: DetectedEngineKind;
  residencyRules: 'verified' | 'unverified' | 'violated';
  residencyReasons: string[];
  launchFlags: string[];
} {
  const found: { args: string[]; swapped: number }[] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (!line.startsWith('#swapped')) {
      current.push(line);
      continue;
    }
    const swapped = Number(line.split(' ')[1] ?? 0) || 0;
    if (current.some((arg) => /^--?[a-z]/i.test(arg))) {
      found.push({ args: current, swapped });
    }
    current = [];
  }
  if (!found.length) {
    return {
      kind: 'other',
      residencyRules: 'unverified',
      residencyReasons: ['no engine was found on that machine'],
      launchFlags: [],
    };
  }
  const judgements = found.map(({ args }) => judge(args));
  const swapped = found.some(({ swapped }) => swapped > 2 ** 20);
  const reasons = [
    ...new Set(judgements.flatMap((j) => j.reasons)),
    ...(swapped ? ['the engine is partly swapped to disk'] : []),
  ];
  const violated = swapped || judgements.some((j) => j.rules === 'violated');
  const first = found[0]!.args;
  return {
    kind: detectEngineKind(first),
    residencyRules: violated
      ? 'violated'
      : reasons.length
        ? 'unverified'
        : 'verified',
    residencyReasons: reasons,
    launchFlags: sanitizeLaunchFlags(first),
  };
}

function parseGpusProvenance(
  lines: readonly string[],
  tLimitC: number | null
): { gpus: GpuProvenance[]; driverVersion: string | null } {
  let driverVersion: string | null = null;
  const gpus: GpuProvenance[] = [];
  for (const line of lines) {
    const cols = line.split(',').map((part) => part.trim());
    const name = cols[0];
    if (!name) continue;
    const vramMiB = num(cols[1]);
    const pcieGen = num(cols[2]);
    const pcieWidth = num(cols[3]);
    const driver = cols[6] && !/^\[?N\/A\]?$/i.test(cols[6]) ? cols[6] : null;
    driverVersion ??= driver;
    gpus.push({
      name,
      vramTotalGiB:
        vramMiB !== null ? Number((vramMiB / 1024).toFixed(2)) : null,
      pcieGen: pcieGen !== null ? Math.round(pcieGen) : null,
      pcieWidth: pcieWidth !== null ? Math.round(pcieWidth) : null,
      pcieLink:
        pcieGen !== null && pcieWidth !== null
          ? `PCIe Gen${Math.round(pcieGen)} x${Math.round(pcieWidth)}`
          : null,
      powerLimitWatts: num(cols[4]),
      defaultPowerLimitWatts: num(cols[5]),
      tLimitC,
    });
  }
  return { gpus, driverVersion };
}

function matchFirst(
  lines: readonly string[] | undefined,
  pattern: RegExp
): string | null {
  const first = lines?.[0] ?? '';
  return pattern.exec(first)?.[1] ?? null;
}

function strOrNull(value: string | undefined): string | null {
  return value ?? null;
}

/** Parses one provenance probe output into sanitized hardware & software provenance. */
export function parseProvenance(
  output: string,
  host: string
): ProbedProvenance {
  const sections = splitSections(output);
  const sysKv = parseKeyValues(sections.get('sys') ?? []);
  const cpuKv = parseKeyValues(sections.get('cpu') ?? []);
  const query = parseGpuQuery(sections.get('gpu_q') ?? []);
  const { gpus, driverVersion } = parseGpusProvenance(
    sections.get('gpu') ?? [],
    query.maxOpTempC
  );
  const coresVal = num(cpuKv['cores']);
  const engine = parseEnginesSection(sections.get('engines') ?? []);
  const cpuModel = strOrNull(cpuKv['model']);

  return {
    hardware: {
      name: gpus[0] ? gpus[0].name : cpuModel,
      gpus,
      cpu: {
        model: cpuModel,
        cores: coresVal === null ? null : Math.round(coresVal),
        architecture: strOrNull(sysKv['arch']),
      },
      memoryTotalGiB: num(cpuKv['mem_gib']),
      cooling: null,
    },
    software: {
      os: strOrNull(sysKv['os']),
      kernel: strOrNull(sysKv['kernel']),
      driverVersion,
      cudaVersion: matchFirst(
        sections.get('cuda'),
        /CUDA Version:\s*([0-9.]+)/i
      ),
      vulkanVersion: matchFirst(
        sections.get('vulkan'),
        /([0-9]+\.[0-9]+(?:\.[0-9]+)?)/
      ),
      metalVersion: null,
      engine: {
        kind: engine.kind,
        version: null,
        build: null,
        host,
        residencyRules: engine.residencyRules,
        residencyReasons: engine.residencyReasons,
        launchFlags: engine.launchFlags,
      },
    },
  };
}

/** Probes hardware, software and engine provenance on `local` or an SSH host. */
export async function probeProvenance(
  host: string,
  run: Runner
): Promise<ProbedProvenance> {
  const result = await execScript(host, PROVENANCE_SCRIPT, run);
  if (!result.stdout.includes('#end')) {
    throw new Error('EVAL_ENGINE_UNREACHABLE');
  }
  return parseProvenance(result.stdout, host);
}

/** Polls 1 Hz telemetry across baseline, load and cooldown phases. */
export class TelemetrySampler {
  private readonly samples: TelemetrySample[] = [];
  private phase: TelemetrySample['phase'] = 'baseline';
  private stopped = false;
  private startMs = 0;
  private loop: Promise<void> | null = null;

  constructor(
    private readonly host: string,
    private readonly services: {
      run: Runner;
      now: () => number;
      wallNow: () => Date;
      sleep: (ms: number) => Promise<void>;
    },
    private readonly options: {
      intervalMs?: number;
      tLimitOverrideC?: number | null;
    } = {}
  ) {}

  setPhase(phase: TelemetrySample['phase']): void {
    this.phase = phase;
  }

  async sampleOnce(): Promise<TelemetrySample | null> {
    try {
      const result = await execScript(
        this.host,
        TELEMETRY_SCRIPT,
        this.services.run
      );
      if (!result.stdout.includes('#end')) return null;
      const sample = parseTelemetrySample(result.stdout, {
        atMs: Math.max(0, this.services.now() - this.startMs),
        timestamp: this.services.wallNow().toISOString(),
        phase: this.phase,
        tLimitOverrideC: this.options.tLimitOverrideC ?? null,
      });
      this.samples.push(sample);
      return sample;
    } catch {
      return null;
    }
  }

  async start(): Promise<void> {
    this.startMs = this.services.now();
    this.stopped = false;
    await this.sampleOnce();
    this.loop = this.poll();
  }

  private async poll(): Promise<void> {
    const intervalMs = this.options.intervalMs ?? 1000;
    while (!this.stopped) {
      await this.services.sleep(intervalMs);
      if (!this.stopped) await this.sampleOnce();
    }
  }

  async stop(): Promise<TelemetrySample[]> {
    this.stopped = true;
    await this.loop?.catch(() => undefined);
    return [...this.samples];
  }
}

function nums(values: readonly (number | null)[]): number[] {
  return values.filter((v): v is number => v !== null && Number.isFinite(v));
}

function meanOf(values: readonly number[]): number | null {
  if (!values.length) return null;
  const total = values.reduce((acc, v) => acc + v, 0);
  return Number((total / values.length).toFixed(3));
}

function slopeCPerMinute(samples: readonly TelemetrySample[]): number | null {
  const points = samples
    .filter((s) => s.gpu.tempC !== null)
    .map((s) => [s.atMs / 60_000, s.gpu.tempC!] as const);
  if (points.length < 2) return null;
  const meanX = points.reduce((s, [x]) => s + x, 0) / points.length;
  const meanY = points.reduce((s, [, y]) => s + y, 0) / points.length;
  let numSum = 0;
  let denSum = 0;
  for (const [x, y] of points) {
    numSum += (x - meanX) * (y - meanY);
    denSum += (x - meanX) ** 2;
  }
  return denSum > 0 ? Number((numSum / denSum).toFixed(3)) : null;
}

function cooldownReference(
  startTempC: number,
  endTempC: number | null,
  baselineTempC: number | null
): number | null {
  if (baselineTempC !== null && startTempC > baselineTempC)
    return baselineTempC;
  if (endTempC !== null && startTempC > endTempC) return endTempC;
  return null;
}

function cooldownMilestones(
  valid: readonly { elapsedSeconds: number; gpuTempC: number | null }[],
  baselineTempC: number | null
): {
  timeToHalfDropSeconds: number | null;
  timeToWithin5CSeconds: number | null;
} {
  const startTempC = valid[0]?.gpuTempC ?? null;
  if (startTempC === null) {
    return { timeToHalfDropSeconds: null, timeToWithin5CSeconds: null };
  }
  const endTempC = valid.at(-1)?.gpuTempC ?? null;
  const reference = cooldownReference(startTempC, endTempC, baselineTempC);
  const halfHit =
    reference === null
      ? undefined
      : valid.find(
          (p) => p.gpuTempC! <= reference + (startTempC - reference) / 2
        );
  const nearHit =
    baselineTempC === null
      ? undefined
      : valid.find((p) => p.gpuTempC! <= baselineTempC + 5);
  return {
    timeToHalfDropSeconds: halfHit ? halfHit.elapsedSeconds : null,
    timeToWithin5CSeconds: nearHit ? nearHit.elapsedSeconds : null,
  };
}

function analyzeCooldown(
  samples: readonly TelemetrySample[]
): CooldownCurve | null {
  const cool = samples.filter((s) => s.phase === 'cooldown');
  if (!cool.length) return null;
  const baselineTempC = meanOf(
    nums(samples.filter((s) => s.phase === 'baseline').map((s) => s.gpu.tempC))
  );
  const startAt = cool[0]!.atMs;
  const points = cool.map((s) => ({
    elapsedSeconds: Number(((s.atMs - startAt) / 1000).toFixed(2)),
    gpuTempC: s.gpu.tempC,
    fanPercent: s.gpu.fanPercent,
    fanRpm: s.gpu.fanRpm,
    powerWatts: s.gpu.powerWatts,
  }));
  const valid = points.filter((p) => p.gpuTempC !== null);
  const startTempC = valid[0]?.gpuTempC ?? null;
  const endTempC = valid.at(-1)?.gpuTempC ?? null;
  const durationSeconds = points.at(-1)?.elapsedSeconds ?? 0;
  const dropC =
    startTempC !== null && endTempC !== null
      ? Number((startTempC - endTempC).toFixed(2))
      : null;
  const milestones = cooldownMilestones(valid, baselineTempC);
  return {
    startTempC,
    endTempC,
    baselineTempC,
    durationSeconds,
    dropC,
    ...milestones,
    decayRateCPerSecond:
      dropC !== null && durationSeconds > 0
        ? Number((dropC / durationSeconds).toFixed(4))
        : null,
    tauSeconds: estimateCoolingTau(valid, baselineTempC),
    points,
  };
}

function estimateCoolingTau(
  valid: readonly { elapsedSeconds: number; gpuTempC: number | null }[],
  baselineTempC: number | null
): number | null {
  if (valid.length < 2 || baselineTempC === null) return null;
  const t0 = valid[0]!.gpuTempC!;
  const delta0 = t0 - baselineTempC;
  if (delta0 <= 2) return null;
  let sumT2 = 0;
  let sumTY = 0;
  for (const point of valid) {
    if (point.elapsedSeconds <= 0) continue;
    const delta = point.gpuTempC! - baselineTempC;
    if (delta <= 0.5) continue;
    const y = Math.log(delta / delta0);
    sumT2 += point.elapsedSeconds * point.elapsedSeconds;
    sumTY += point.elapsedSeconds * y;
  }
  if (sumT2 <= 0 || sumTY >= 0) return null;
  const k = -sumTY / sumT2;
  return k > 0 ? Number((1 / k).toFixed(2)) : null;
}

const SIGNIFICANT_DRIFT_C = 2.0;

function driftWarnings(
  ambientDriftC: number | null,
  minAmbientC: number | null,
  maxAmbientC: number | null,
  chassisDriftC: number | null
): string[] {
  const warnings: string[] = [];
  if (ambientDriftC !== null && ambientDriftC >= SIGNIFICANT_DRIFT_C) {
    warnings.push(
      `Ambient sensor drifted ${ambientDriftC}°C during the run (${minAmbientC}°C to ${maxAmbientC}°C).`
    );
  }
  if (
    chassisDriftC !== null &&
    Math.abs(chassisDriftC) >= SIGNIFICANT_DRIFT_C * 2
  ) {
    const sign = chassisDriftC > 0 ? '+' : '';
    warnings.push(
      `Chassis sensor shifted ${sign}${chassisDriftC}°C from baseline.`
    );
  }
  return warnings;
}

function analyzeAmbientDrift(
  samples: readonly TelemetrySample[]
): AmbientDriftCheck {
  const ambient = nums(samples.map((s) => s.chassis.ambientTempC));
  const chassis = nums(samples.map((s) => s.chassis.chassisTempC));
  const minAmbientC = ambient.length ? Math.min(...ambient) : null;
  const maxAmbientC = ambient.length ? Math.max(...ambient) : null;
  const ambientDriftC =
    minAmbientC !== null && maxAmbientC !== null
      ? Number((maxAmbientC - minAmbientC).toFixed(2))
      : null;
  const baselineChassisC = chassis[0] ?? null;
  const endChassisC = chassis.at(-1) ?? null;
  const chassisDriftC =
    baselineChassisC !== null && endChassisC !== null
      ? Number((endChassisC - baselineChassisC).toFixed(2))
      : null;
  const warnings = driftWarnings(
    ambientDriftC,
    minAmbientC,
    maxAmbientC,
    chassisDriftC
  );
  return {
    baselineAmbientC: ambient[0] ?? null,
    endAmbientC: ambient.at(-1) ?? null,
    minAmbientC,
    maxAmbientC,
    ambientDriftC,
    baselineChassisC,
    endChassisC,
    chassisDriftC,
    significantDrift: warnings.length > 0,
    warnings,
  };
}

function summarizeHeadroom(values: readonly number[]) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const p05Idx = Math.max(0, Math.ceil(0.05 * sorted.length) - 1);
  const medIdx = Math.max(0, Math.ceil(0.5 * sorted.length) - 1);
  return {
    min: sorted[0]!,
    p05: sorted[p05Idx]!,
    median: sorted[medIdx]!,
    max: sorted.at(-1)!,
  };
}

/** Computes thermal, power, fan, slowdown, steady-state, cooldown and drift metrics. */
export function analyzeThermal(
  samples: readonly TelemetrySample[],
  sampleIntervalMs = 1000
): ThermalSummary | null {
  if (!samples.length) return null;
  const load = samples.filter((s) => s.phase === 'load');
  const active = load.length ? load : samples;
  const dtSec = sampleIntervalMs / 1000;

  const countFlag = (pick: (s: TelemetrySample) => boolean | null) =>
    active.filter((s) => pick(s) === true).length;

  const swThermalCount = countFlag((s) => s.gpu.throttleSwThermal);
  const hwThermalCount = countFlag((s) => s.gpu.throttleHwThermal);
  const swPowerCount = countFlag((s) => s.gpu.throttleSwPowerCap);
  const hwPowerCount = countFlag((s) => s.gpu.throttleHwPowerBrake);
  const anyThrottleCount = active.filter(
    (s) =>
      s.gpu.throttleSwThermal === true ||
      s.gpu.throttleHwThermal === true ||
      s.gpu.throttleSwPowerCap === true ||
      s.gpu.throttleHwPowerBrake === true
  ).length;

  const steadyStart = Math.floor(active.length * 0.7);
  const steadySlice = active.slice(steadyStart);
  const steadyWindowSec =
    steadySlice.length >= 2
      ? Number(
          ((steadySlice.at(-1)!.atMs - steadySlice[0]!.atMs) / 1000).toFixed(2)
        )
      : Number((steadySlice.length * dtSec).toFixed(2));

  const powerCaps = nums(active.map((s) => s.gpu.powerCapWatts));
  const powerRatios = nums(active.map((s) => s.gpu.powerRatio));
  const denom = Math.max(1, active.length);

  return {
    sampleCount: samples.length,
    sampleIntervalMs,
    gpuTempC: summarize(nums(active.map((s) => s.gpu.tempC))),
    tLimitHeadroomC: summarizeHeadroom(
      nums(active.map((s) => s.gpu.tLimitHeadroomC))
    ),
    fanPercent: summarize(nums(active.map((s) => s.gpu.fanPercent))),
    fanRpm: summarize(nums(active.map((s) => s.gpu.fanRpm))),
    powerWatts: summarize(nums(active.map((s) => s.gpu.powerWatts))),
    powerCapWatts: powerCaps[0] ?? null,
    powerRatioMean: meanOf(powerRatios),
    smClockMhz: summarize(nums(active.map((s) => s.gpu.smClockMhz))),
    memClockMhz: summarize(nums(active.map((s) => s.gpu.memClockMhz))),
    cpuTempC: summarize(nums(active.map((s) => s.cpu.tempC))),
    throttleSeconds: {
      swThermal: Number((swThermalCount * dtSec).toFixed(2)),
      hwThermal: Number((hwThermalCount * dtSec).toFixed(2)),
      swPowerCap: Number((swPowerCount * dtSec).toFixed(2)),
      hwPowerBrake: Number((hwPowerCount * dtSec).toFixed(2)),
      anyThrottle: Number((anyThrottleCount * dtSec).toFixed(2)),
    },
    throttleSampleShare: {
      swThermal: Number((swThermalCount / denom).toFixed(4)),
      hwThermal: Number((hwThermalCount / denom).toFixed(4)),
      swPowerCap: Number((swPowerCount / denom).toFixed(4)),
      hwPowerBrake: Number((hwPowerCount / denom).toFixed(4)),
    },
    steadyState: {
      windowSeconds: steadyWindowSec,
      meanGpuTempC: meanOf(nums(steadySlice.map((s) => s.gpu.tempC))),
      meanPowerWatts: meanOf(nums(steadySlice.map((s) => s.gpu.powerWatts))),
      meanFanPercent: meanOf(nums(steadySlice.map((s) => s.gpu.fanPercent))),
      meanFanRpm: meanOf(nums(steadySlice.map((s) => s.gpu.fanRpm))),
      meanSmClockMhz: meanOf(nums(steadySlice.map((s) => s.gpu.smClockMhz))),
      tempSlopeCPerMinute: slopeCPerMinute(steadySlice),
    },
    cooldown: analyzeCooldown(samples),
    ambientDrift: analyzeAmbientDrift(samples),
  };
}
