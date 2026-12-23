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

const model = z.strictObject({
  name,
  /** The Hugging Face commit the figures were read from. */
  revision: z.string().optional(),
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
  variants: z
    .array(
      z.strictObject({
        precision: name,
        weightsBytes: positive,
        basis: z.enum(['published', 'estimated']),
      })
    )
    .min(1),
  note: z.string().optional(),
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
});
export type BenchmarkResult = z.infer<typeof benchmarkResult>;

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
  monthlySubscriptionUsd: price,
  electricityUsdPerKwh: price,
  /** Mean share of its rated power a unit draws over a month. */
  powerDutyCycle: ratio,
  servedShares: z.array(ratio),
  /** Client model names whose list price goes by another name. */
  rateAliases: z.record(z.string(), z.string()),
  /** Variants clients append to a model name; tried in this order. */
  rateSuffixes: z.array(z.string().min(2)),
  hardware: z.array(hardware),
  models: z.array(model),
  benchmarks: z.array(benchmarkResult),
});
export type Assumptions = z.infer<typeof assumptions>;
export type Hardware = Assumptions['hardware'][number];
export type Model = Assumptions['models'][number];

const NAMED = ['hardware', 'models'] as const;

/** The defaults with a file's own values over them. Hardware and models are
 * added to the known ones, or replace the one of the same name. */
export function loadAssumptions(file?: string): Assumptions {
  if (!file) return assumptions.parse(defaults);
  let given: Record<string, unknown>;
  try {
    given = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch {
    throw new Error('WORKLOAD_ASSUMPTIONS_UNREADABLE');
  }
  const merged: Record<string, unknown> = { ...defaults, ...given };
  for (const key of NAMED) {
    const own = given[key];
    if (!Array.isArray(own)) continue;
    const entries = own as { name?: unknown }[];
    const known = defaults[key].map((entry) => ({
      ...entry,
      ...entries.find(({ name }) => name === entry.name),
    }));
    const names = new Set<unknown>(known.map(({ name }) => name));
    merged[key] = [...known, ...entries.filter(({ name }) => !names.has(name))];
  }
  const parsed = assumptions.safeParse(merged);
  if (!parsed.success) throw new Error('WORKLOAD_ASSUMPTIONS_INVALID');
  return parsed.data;
}
