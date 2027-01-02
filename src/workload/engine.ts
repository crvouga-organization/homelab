import type { Runner } from '../types';

/** What serves the model under test: whether it keeps the rule this capacity
 * plan stands on, one GPU and nothing outside its memory, and what it says
 * of itself while it works. Command lines and answers are read for these
 * facts alone and never kept: a key can be in them. */

/** Prints the GPUs, the memory and the command line of each engine. */
const SCRIPT = `echo '#gpus'
nvidia-smi --query-gpu=name,memory.total,memory.used --format=csv,noheader,nounits
echo '#memory'
grep -E '^(MemTotal|MemAvailable):' /proc/meminfo
echo '#engines'
for d in /proc/[0-9]*; do
  [ -r "$d/cmdline" ] || continue
  tr '\\0' '\\n' <"$d/cmdline" 2>/dev/null | grep -qE '(^|/)(vllm|llama-server|sglang|mlx_lm\\.server|mlx-lm|onnxruntime|onnx-genai)$|^(vllm|sglang|mlx_lm)\\.' || continue
  tr '\\n\\0' ' \\n' <"$d/cmdline" 2>/dev/null
  echo "#swapped $(awk '/^VmSwap:/ {print $2}' "$d/status" 2>/dev/null)"
done`;

/** A name `ssh` takes, never an option of it. */
const HOST = /^(?!-)[A-Za-z0-9._@:-]{1,200}$/;

export interface Gpu {
  name: string;
  /** GiB. Null where the driver does not say. */
  total: number | null;
  used: number | null;
}

export type Verdict = 'verified' | 'unverified' | 'violated';

export interface EngineState {
  gpus: Gpu[];
  /** GiB in use: of the busiest GPU, or of a unified memory. */
  used: number | null;
  rules: Verdict;
  /** Why, in closed phrases. */
  reasons: string[];
}

/** The arguments of an engine, whichever way they were written. */
class Arguments {
  constructor(private readonly given: string[]) {}

  private static plain(name: string): string {
    return name.startsWith('--') ? name.replaceAll('_', '-') : name;
  }
  /** The value of the last such flag; '' for one without. */
  value(...names: string[]): string | null {
    let found: string | null = null;
    this.given.forEach((argument, index) => {
      const [name, ...rest] = argument.split('=');
      if (!names.includes(Arguments.plain(name!))) return;
      const next = this.given[index + 1];
      if (rest.length) found = rest.join('=');
      else found = next === undefined || /^--?[a-z]/i.test(next) ? '' : next;
    });
    return found;
  }
  has(pattern: RegExp): boolean {
    return this.given.some((argument) =>
      pattern.test(Arguments.plain(argument.split('=')[0]!))
    );
  }
  /** Whether some flag's number is above what is allowed. */
  above(most: number, ...names: string[]): boolean {
    return Number(this.value(...names) ?? 0) > most;
  }
  get text(): string {
    return this.given.join(' ');
  }
}

type Rule = readonly [
  reason: string,
  verdict: 'violated' | 'unverified',
  broken: (given: Arguments) => boolean,
];

/** Qwen 4 has a table of n-grams that engines leave in host memory or on
 * disk unless they are told not to. */
const hasTable = ({ text }: Arguments) => /qwen-?4/i.test(text);

const EVERY: Rule[] = [
  [
    'the model is split across GPUs',
    'violated',
    (given) =>
      given.above(
        1,
        '--tensor-parallel-size',
        '-tp',
        '--tp',
        '--tp-size',
        '--pipeline-parallel-size',
        '-pp',
        '--pp-size',
        '--data-parallel-size',
        '-dp',
        '--dp',
        '--dp-size',
        '--nnodes'
      ),
  ],
  [
    'a configuration file holds options that were not read',
    'unverified',
    (given) => given.has(/^--config$/),
  ],
];

const RULES: Record<'vllm' | 'sglang' | 'llama' | 'mlx' | 'onnx', Rule[]> = {
  vllm: [
    [
      'weights are offloaded to host memory',
      'violated',
      (given) => given.above(0, '--cpu-offload-gb') || given.has(/^--offload-/),
    ],
    [
      'the KV cache is offloaded',
      'violated',
      (given) =>
        given.above(0, '--swap-space', '--kv-offloading-size') ||
        given.has(/^--(kv-transfer-config|kv-offloading-backend)/),
    ],
    [
      'the n-gram table is not kept on the GPU: --engram-config \'{"cpu_offload":false}\'',
      'violated',
      (given) => hasTable(given) && !/cpu_offload\W+false/i.test(given.text),
    ],
    [
      'the n-gram table is read from disk',
      'violated',
      ({ text }) => /disk_offload\W+true/i.test(text),
    ],
  ],
  sglang: [
    [
      'the KV cache is offloaded',
      'violated',
      (given) => given.has(/^--(enable-hierarchical-cache|hicache-)/),
    ],
    [
      'weights are offloaded to host memory',
      'violated',
      (given) =>
        given.has(/^--(cpu-offload|offload-|kt-)/) ||
        given.has(/^--ple-offload/),
    ],
    [
      'the n-gram table is not kept on the GPU: --no-ple-offload-embedding',
      'violated',
      (given) => hasTable(given) && !given.has(/^--no-ple-offload-embedding$/),
    ],
  ],
  llama: [
    [
      'layers may run on the CPU: --n-gpu-layers all',
      'violated',
      (given) => {
        const layers = given.value('-ngl', '--gpu-layers', '--n-gpu-layers');
        return layers !== 'all' && !(Number(layers ?? 0) >= 99);
      },
    ],
    [
      'experts or tensors are placed on the CPU',
      'violated',
      (given) =>
        given.has(/^(--cpu-moe|-cmoe)$/) ||
        given.above(0, '--n-cpu-moe', '-ncmoe') ||
        /CPU/.test(given.value('-ot', '--override-tensor') ?? ''),
    ],
    [
      'the KV cache is in host memory',
      'violated',
      (given) => given.has(/^(--no-kv-offload|-nkvo)$/),
    ],
    [
      'prompts are cached in host memory: --cache-ram 0',
      'violated',
      (given) => given.value('--cache-ram', '-cram') !== '0',
    ],
    [
      'the model may be split across GPUs: --split-mode none',
      'violated',
      (given) => given.value('-sm', '--split-mode') !== 'none',
    ],
  ],
  mlx: [],
  onnx: [],
};

const kindOf = (given: string[]): keyof typeof RULES => {
  if (given.some((argument) => argument.endsWith('llama-server')))
    return 'llama';
  if (given.some((argument) => /sglang/.test(argument.split('/').at(-1)!)))
    return 'sglang';
  if (given.some((argument) => /mlx[_-]?lm/i.test(argument.split('/').at(-1)!)))
    return 'mlx';
  if (given.some((argument) => /onnx/i.test(argument.split('/').at(-1)!)))
    return 'onnx';
  return 'vllm';
};

export type DetectedEngineKind =
  | 'llama.cpp'
  | 'vllm'
  | 'sglang'
  | 'mlx'
  | 'onnx'
  | 'other';

/** Identifies a known inference engine from its argv tokens. */
export function detectEngineKind(given: string[]): DetectedEngineKind {
  if (given.some((arg) => /llama-server|ik_llama/i.test(arg)))
    return 'llama.cpp';
  if (given.some((arg) => /sglang/i.test(arg))) return 'sglang';
  if (given.some((arg) => /mlx[_-]?lm/i.test(arg))) return 'mlx';
  if (given.some((arg) => /onnx/i.test(arg))) return 'onnx';
  if (given.some((arg) => /(^|\/)vllm(\b|\.)/i.test(arg))) return 'vllm';
  return 'other';
}

/** Judges one engine by its command line. */
export function judge(given: string[]): Pick<EngineState, 'rules' | 'reasons'> {
  const options = new Arguments(given);
  const broken = [...EVERY, ...RULES[kindOf(given)]].filter(([, , test]) =>
    test(options)
  );
  return {
    rules: broken.some(([, verdict]) => verdict === 'violated')
      ? 'violated'
      : broken.length
        ? 'unverified'
        : 'verified',
    reasons: broken.map(([reason]) => reason),
  };
}

const gib = (mebibytes: string | undefined): number | null =>
  mebibytes && /^\d+$/.test(mebibytes.trim()) ? Number(mebibytes) / 1024 : null;

function gpusOf(lines: string[]): Gpu[] {
  return lines.flatMap((line) => {
    const [name, total, used] = line.split(', ');
    return name && used !== undefined
      ? [{ name: name.trim(), total: gib(total), used: gib(used) }]
      : [];
  });
}

/** GiB in use of a memory the GPU shares with the system. */
function unified(lines: string[]): number | null {
  const of = (name: string) =>
    Number(
      lines.find((line) => line.startsWith(name))?.match(/\d+/)?.[0] ?? NaN
    );
  const used = of('MemTotal') - of('MemAvailable');
  return Number.isFinite(used) ? used / 2 ** 20 : null;
}

/** An engine's helpers repeat its command line or have one of their own. */
function enginesOf(lines: string[]): { given: string[]; swapped: number }[] {
  const found: { given: string[]; swapped: number }[] = [];
  let given: string[] = [];
  for (const line of lines) {
    if (!line.startsWith('#swapped')) {
      given.push(line);
      continue;
    }
    const swapped = Number(line.split(' ')[1] ?? 0) || 0;
    if (given.some((argument) => /^--?[a-z]/i.test(argument)))
      found.push({ given, swapped });
    given = [];
  }
  return found;
}

const SWAPPED = 'the engine is partly swapped to disk';
/** KiB. A little of a process at rest is swapped out anywhere. */
const SWAP_ALLOWED = 2 ** 20;

/** Judges every engine found: one that breaks a rule is enough. */
function judged(
  engines: ReturnType<typeof enginesOf>
): Pick<EngineState, 'rules' | 'reasons'> {
  const all = engines.map(({ given }) => judge(given));
  const swapped = engines.some(({ swapped }) => swapped > SWAP_ALLOWED);
  const reasons = [
    ...new Set(all.flatMap(({ reasons }) => reasons)),
    ...(engines.length ? [] : ['no engine was found on that machine']),
    ...(swapped ? [SWAPPED] : []),
  ];
  const violated = swapped || all.some(({ rules }) => rules === 'violated');
  return {
    rules: violated ? 'violated' : reasons.length ? 'unverified' : 'verified',
    reasons,
  };
}

export function readEngine(output: string): EngineState {
  const parts = new Map<string, string[]>();
  let part: string[] = [];
  for (const line of output.split('\n')) {
    const title = /^#(gpus|memory|engines)$/.exec(line)?.[1];
    if (title) parts.set(title, (part = []));
    else part.push(line);
  }
  const gpus = gpusOf(parts.get('gpus') ?? []);
  const memories = gpus.flatMap(({ used }) => (used === null ? [] : [used]));
  const used = memories.length
    ? Math.max(...memories)
    : gpus.length
      ? unified(parts.get('memory') ?? [])
      : null;
  return { gpus, used, ...judged(enginesOf(parts.get('engines') ?? [])) };
}

/** Looks at the machine an engine runs on: this one, or one `ssh` reaches. */
export async function probeEngine(
  host: string,
  run: Runner
): Promise<EngineState> {
  if (!HOST.test(host)) throw new Error('WORKLOAD_ENGINE_UNREACHABLE');
  const command =
    host === 'local'
      ? ['sh', '-s']
      : ['ssh', '-T', '-o', 'BatchMode=yes', '--', host, 'sh', '-s'];
  const result = await run(command, { input: SCRIPT, timeoutMs: 30_000 });
  if (!result.stdout.includes('#engines'))
    throw new Error('WORKLOAD_ENGINE_UNREACHABLE');
  return readEngine(result.stdout);
}

/** Counters and gauges of an engine, by the names it gives them. */
export interface EngineMetrics {
  running: number | null;
  waiting: number | null;
  /** Prompt tokens looked up in the prefix cache, and found. */
  queried: number | null;
  hit: number | null;
  /** The share of the KV cache in use. */
  cache: number | null;
  /** Tokens the KV cache holds. */
  capacity: number | null;
  preemptions: number | null;
  queueSeconds: number | null;
  queueCount: number | null;
}

const NAMES: Record<keyof Omit<EngineMetrics, 'capacity'>, string[]> = {
  running: [
    'vllm:num_requests_running',
    'sglang:num_running_reqs',
    'llamacpp:requests_processing',
  ],
  waiting: [
    'vllm:num_requests_waiting',
    'sglang:num_queue_reqs',
    'llamacpp:requests_deferred',
  ],
  queried: [
    'vllm:prefix_cache_queries_total',
    'sglang:prompt_tokens_total',
    'llamacpp:prompt_tokens_total',
  ],
  hit: ['vllm:prefix_cache_hits_total', 'sglang:cached_tokens_total'],
  cache: [
    'vllm:kv_cache_usage_perc',
    'sglang:token_usage',
    'llamacpp:kv_cache_usage_ratio',
  ],
  preemptions: [
    'vllm:num_preemptions_total',
    'sglang:num_retracted_requests_total',
  ],
  queueSeconds: [
    'vllm:request_queue_time_seconds_sum',
    'sglang:queue_time_seconds_sum',
  ],
  queueCount: [
    'vllm:request_queue_time_seconds_count',
    'sglang:queue_time_seconds_count',
  ],
};

/** Reads the Prometheus text both engines export. */
export function readMetrics(text: string): EngineMetrics {
  const totals = new Map<string, number>();
  let capacity: number | null = null;
  for (const line of text.split('\n')) {
    const found = /^([a-z_:]+)(?:\{(.*)\})? ([-+0-9.eE]+)$/.exec(line.trim());
    if (!found) continue;
    const [, name = '', labels = '', value] = found;
    totals.set(name, (totals.get(name) ?? 0) + Number(value));
    if (name === 'sglang:max_total_num_tokens') capacity = Number(value);
    if (name !== 'vllm:cache_config_info') continue;
    const label = (key: string) =>
      Number(new RegExp(`\\b${key}="(\\d+)"`).exec(labels)?.[1] ?? NaN);
    const tokens = label('num_gpu_blocks') * label('block_size');
    if (Number.isFinite(tokens)) capacity = tokens;
  }
  const values = Object.fromEntries(
    Object.entries(NAMES).map(([key, names]) => {
      const name = names.find((entry) => totals.has(entry));
      return [key, name === undefined ? null : totals.get(name)!];
    })
  ) as Omit<EngineMetrics, 'capacity'>;
  return { ...values, capacity };
}
