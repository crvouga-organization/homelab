import { readFileSync } from 'node:fs';
import { z } from 'zod';
import defaults from './assumptions.json';

/** Everything a report uses that was not measured here: prices, hardware,
 * models and planning targets. The defaults hold published figures only; a
 * price or a speed nobody gave stays unknown. */
const positive = z.number().positive();
const ratio = z.number().positive().max(1);
const price = z.number().nonnegative().nullable();
const name = z.string().min(1).max(100);

const hardware = z.strictObject({
  name,
  memoryGiB: positive,
  /** What an inference engine may take of it. */
  usableShare: ratio,
  watts: positive,
  priceUsd: price,
  note: z.string().optional(),
});

const link = z.url({ protocol: /^https$/ }).max(300);
const day = z.string().regex(/^\d{4}-\d\d-\d\d$/);

/** How an engine stores keys and values: bytes for each value, block scales
 * included. */
const cache = z.strictObject({
  name,
  bytesPerValue: positive,
  /** Of the layers with a window; as the others when absent. */
  windowBytesPerValue: positive.optional(),
  indexBytesPerValue: positive.optional(),
  /** What an engine's own log came to: its pool divided by the tokens it said
   * it holds. Padding, state checkpoints and drafts are in it. */
  engine: z
    .strictObject({ poolGiB: positive, tokens: positive, source: link })
    .optional(),
});
export type Cache = z.infer<typeof cache>;

const model = z.strictObject({
  name,
  repository: z.string().max(200).optional(),
  /** The Hugging Face commit the figures were read from. */
  revision: z.string().optional(),
  /** When they were read. */
  checked: day.optional(),
  /** Layers that keep keys and values: of every token, or of a window. */
  attention: z
    .array(
      z.strictObject({
        layers: z.number().int().positive(),
        window: z.number().int().positive().nullable(),
      })
    )
    .min(1),
  kvHeads: z.number().int().positive(),
  headDim: z.number().int().positive(),
  maxContext: z.number().int().positive(),
  /** Values a sparse-attention index keeps of each token in each layer
   * without a window. */
  indexValues: positive.optional(),
  /** Recurrent state of the linear-attention layers, for each sequence. */
  stateBytes: z.number().nonnegative().optional(),
  /** What speculative decoding adds: weights and a cache of its own. */
  drafter: z
    .strictObject({
      name,
      revision: z.string().optional(),
      weightsBytes: z.number().nonnegative(),
      layers: z.number().int().positive(),
      window: z.number().int().positive().nullable(),
      kvHeads: z.number().int().positive(),
      headDim: z.number().int().positive(),
      /** As the model's own cache when absent. */
      bytesPerValue: positive.optional(),
    })
    .optional(),
  /** Cache precisions the engines offer, the vendor's own choice first.
   * Without any, `kvBytesPerValue` holds. */
  caches: z.array(cache).min(1).optional(),
  variants: z
    .array(
      z.strictObject({
        precision: name,
        repository: z.string().max(200).optional(),
        revision: z.string().optional(),
        weightsBytes: positive,
        basis: z.enum(['published', 'estimated']),
        note: z.string().max(300).optional(),
      })
    )
    .min(1),
  note: z.string().optional(),
});

const percentiles = z.strictObject({
  median: z.number().nonnegative(),
  p95: z.number().nonnegative(),
});

/** One measured run, as `--benchmark` writes it. */
export const benchmarkResult = z.strictObject({
  hardware: name,
  model: name,
  precision: name,
  concurrency: positive,
  outputTokensPerSecond: positive,
  /** Uncached prompt tokens. */
  promptTokensPerSecond: positive.nullable(),
  source: z.string().min(1).max(200),
  /** The cache precision the engine ran with. */
  cache: name.optional(),
  /** Tokens of one prompt, when all were of one length. */
  promptTokens: positive.optional(),
  /** Output while decoding, prompts not counted. */
  decodeTokensPerSecond: positive.nullable().optional(),
  firstTokenSeconds: percentiles.nullable().optional(),
  interTokenSeconds: percentiles.nullable().optional(),
  queueSeconds: z.number().nonnegative().nullable().optional(),
  cacheHitRate: z.number().min(0).max(1).nullable().optional(),
  memoryGiB: positive.nullable().optional(),
  /** Whether the engine was seen to keep to one GPU and its memory. */
  rules: z.enum(['verified', 'unverified']).optional(),
});
export type BenchmarkResult = z.infer<typeof benchmarkResult>;

/** A speed someone else published. Never mixed with one measured here. */
const publishedResult = z.strictObject({
  hardware: name,
  model: name,
  precision: name,
  cache: name.optional(),
  workload: z.string().min(1).max(120),
  concurrency: positive.nullable(),
  promptTokens: positive.nullable(),
  /** While decoding when `decode`, else with the prompts in the time. */
  outputTokensPerSecond: positive.nullable(),
  decode: z.boolean(),
  promptTokensPerSecond: positive.nullable(),
  gpus: z.number().int().positive(),
  offload: z.enum(['none', 'cpu', 'disk']),
  source: link,
  checked: day,
});
/** How far an engine was shown to go on some hardware. */
const serving = z.strictObject({
  hardware: name,
  model: name,
  /** The most requests at once it was run with at a full context. */
  maxSequences: z.number().int().positive(),
  /** Sequences whose sliding windows its cache keeps. */
  resumable: z.number().int().positive().optional(),
  /** Nanoseconds a step takes more for each token of context in the batch. */
  contextNanoseconds: positive.optional(),
  /** Tokens a step writes, with speculative decoding. */
  tokensPerStep: positive.default(1),
  /** Measured decode speeds of one stream by context, to check that against. */
  depth: z.array(z.tuple([positive, positive])).default([]),
  source: link,
  checked: day,
  note: z.string().max(400).optional(),
});
export type Serving = z.infer<typeof serving>;
export type PublishedResult = z.infer<typeof publishedResult>;

/** One set of engineering tasks one model worked through. */
export const evaluationResult = z.strictObject({
  model: name,
  precision: name,
  cache: name.optional(),
  tasks: z.number().int().positive(),
  resolved: z.number().int().nonnegative(),
  /** Runs that failed for a reason other than the model. */
  invalid: z.number().int().nonnegative(),
  medianSeconds: z.number().nonnegative().nullable(),
  medianOutputTokens: z.number().nonnegative().nullable(),
  /** Digest of the task set: only results over the same one compare. */
  set: z.string().regex(/^[0-9a-f]{16}$/),
  source: z.string().min(1).max(200),
});
export type EvaluationResult = z.infer<typeof evaluationResult>;

const assumptions = z.strictObject({
  version: z.literal(1),
  /** Multiples of today's demand to plan for. */
  growth: z.array(positive).min(1),
  /** What is added on top of a demand. */
  headroom: z.number().nonnegative(),
  /** 2 for FP16 keys and values. */
  kvBytesPerValue: positive,
  /** Taken by the engine besides weights and cache. */
  overheadGiB: z.number().nonnegative(),
  contextQuantile: z.union([z.literal(0.9), z.literal(0.95), z.literal(0.99)]),
  concurrencyQuantile: z.union([
    z.literal(0.9),
    z.literal(0.95),
    z.literal(0.99),
  ]),
  waitTargetSeconds: z.number().nonnegative(),
  waitQuantile: ratio,
  /** The time to the first token that share of requests may take. */
  firstTokenTargetSeconds: positive,
  /** How much longer than recorded the agents may work: 1.5 is half more. */
  slowdownTarget: z.number().min(1),
  /** Requests one engine runs at once. */
  maxSequences: z.number().int().positive(),
  /** The most replicas looked at. */
  maxReplicas: z.number().int().positive().max(256),
  monthlySubscriptionUsd: price,
  /** The same by plan. When there is any, their sum is what is paid. */
  subscriptions: z.array(
    z.strictObject({
      name,
      monthlyUsd: z.number().nonnegative(),
      count: z.number().int().positive().default(1),
      /** Whose requests it pays for. */
      source: z.enum(['claude', 'codex', 'grok', 'antigravity']).optional(),
      /** What one lets through in a week, at list price: providers meter by
       * a weight they do not publish, and list prices come closest. */
      weeklyListUsd: positive.optional(),
    })
  ),
  electricityUsdPerKwh: price,
  /** Mean share of its rated power a unit draws over a month. */
  powerDutyCycle: ratio,
  servedShares: z.array(ratio),
  /** Client model names whose list price goes by another name. */
  rateAliases: z.record(z.string(), z.string()),
  /** Variants clients append to a model name; tried in this order. */
  rateSuffixes: z.array(z.string().min(2)),
  /** One GPU with the cloud behind it. */
  hybrid: z.strictObject({
    hardware: z.array(name).min(1),
    model: name,
    precision: name,
    /** Shares of the known speed to look at. */
    speeds: z.array(ratio).min(1),
    /** The one to decide by, of those. */
    plannedSpeed: ratio,
    /** All agents' time over the recorded one that is still acceptable. */
    slowdownTarget: z.number().min(1),
    /** Shares of the tasks a local model may be trusted with. */
    trusted: z.array(ratio),
  }),
  hardware: z.array(hardware),
  models: z.array(model),
  benchmarks: z.array(benchmarkResult),
  published: z.array(publishedResult),
  serving: z.array(serving),
  evaluations: z.array(evaluationResult),
});
export type Assumptions = z.infer<typeof assumptions>;
export type Hardware = Assumptions['hardware'][number];
export type Model = Assumptions['models'][number];

/** US dollars a month for all subscriptions, or null when nobody said. */
export const subscriptionSpend = ({
  subscriptions,
  monthlySubscriptionUsd,
}: Pick<Assumptions, 'subscriptions' | 'monthlySubscriptionUsd'>):
  number | null =>
  subscriptions.length
    ? subscriptions.reduce(
        (total, { monthlyUsd, count }) => total + monthlyUsd * count,
        0
      )
    : monthlySubscriptionUsd;

const NAMED = ['hardware', 'models'] as const;
const ADDED = ['benchmarks', 'evaluations'] as const;

type Given = Record<string, unknown>;

function readGiven(file: string): Given {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Given;
  } catch {
    throw new Error('WORKLOAD_ASSUMPTIONS_UNREADABLE');
  }
}

/** One file's values over what is known. Hardware and models are added, or
 * complete the one of the same name; measured results add up. */
function over(known: Given, given: Given): Given {
  const merged: Given = { ...known, ...given };
  if (given['hybrid'] && typeof given['hybrid'] === 'object')
    merged['hybrid'] = { ...(known['hybrid'] as Given), ...given['hybrid'] };
  for (const key of NAMED) {
    const own = given[key];
    if (!Array.isArray(own)) continue;
    const entries = own as { name?: unknown }[];
    const before = (known[key] as { name: string }[]).map((entry) => ({
      ...entry,
      ...entries.find(({ name }) => name === entry.name),
    }));
    const names = new Set<unknown>(before.map(({ name }) => name));
    merged[key] = [
      ...before,
      ...entries.filter(({ name }) => !names.has(name)),
    ];
  }
  for (const key of ADDED)
    if (Array.isArray(given[key]))
      merged[key] = [
        ...(known[key] as unknown[]),
        ...(given[key] as unknown[]),
      ];
  return merged;
}

/** The defaults with each file's own values over them, in turn. */
export function loadAssumptions(files: string | string[] = []): Assumptions {
  const merged = [files]
    .flat()
    .map(readGiven)
    .reduce(over, defaults as Given);
  const parsed = assumptions.safeParse(merged);
  if (!parsed.success) throw new Error('WORKLOAD_ASSUMPTIONS_INVALID');
  return parsed.data;
}
