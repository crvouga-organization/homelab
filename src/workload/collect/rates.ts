import { z } from 'zod';
import type { FactOf } from '../schema';
import type { Emit } from './files';
import { known, name, row } from './names';

/** The price list T3 Code keeps for its usage page: published list prices by
 * model. They price tokens; they are not a bill. */
const MILLION = 1e6;

const price = (entry: Record<string, unknown>, field: string) => {
  const value = entry[field];
  return typeof value === 'number' && value >= 0
    ? Number((value * MILLION).toFixed(6))
    : null;
};

const TIER = /^input_cost_per_token_above_(\d+)k_tokens$/;

function rateOf(
  model: string,
  entry: Record<string, unknown>,
  fetched: number
): FactOf<'rate'> | null {
  const input = price(entry, 'input_cost_per_token');
  const output = price(entry, 'output_cost_per_token');
  if (input === null || output === null) return null;
  const tier = Object.keys(entry)
    .map((field) => TIER.exec(field)?.[1])
    .find((found) => found !== undefined);
  const above = (field: string) =>
    tier ? price(entry, `${field}_above_${tier}k_tokens`) : null;
  return {
    kind: 'rate',
    key: model,
    fetched,
    input,
    output,
    // No separate price: the tokens are billed as any other input.
    cached: price(entry, 'cache_read_input_token_cost') ?? input,
    cacheWrite: price(entry, 'cache_creation_input_token_cost') ?? input,
    tier: tier ? Number(tier) * 1000 : null,
    tierInput: above('input_cost_per_token'),
    tierOutput: above('output_cost_per_token'),
    tierCached: above('cache_read_input_token_cost'),
    tierCacheWrite: above('cache_creation_input_token_cost'),
  };
}

/** Emits the price of each model of the providers the profiler knows; false
 * when the file is not the price list it knows. */
export function rates(value: unknown, emit: Emit): boolean {
  const fetched = known(row(value)['fetchedAtMs']);
  const document = row(row(value)['document']);
  if (fetched === null || !Object.keys(document).length) return false;
  for (const [key, entry] of Object.entries(document)) {
    const model = name(key.replace(/^(?:xai|gemini)\//, ''));
    if (!model || !/^(?:claude|gpt|grok|gemini)-[\w.-]+$/.test(model)) continue;
    const found = rateOf(model, row(entry), fetched);
    if (found) emit(found);
  }
  return true;
}

const count = z.number().int().nonnegative();
const summary = z.object({
  entries: z.array(
    z.object({
      summary: z.object({
        readAt: z.iso.datetime(),
        buckets: z.array(
          z.object({
            day: z.string().regex(/^\d{4}-\d\d-\d\d$/),
            provider: z.string(),
            model: z.string(),
            totals: z.object({
              uncachedInputTokens: count,
              cachedInputTokens: count,
              cacheCreationTokens: count,
              outputTokens: count,
            }),
            costUsd: z.number().nonnegative().nullish(),
          })
        ),
      }),
    })
  ),
});

const PROVIDERS = new Set(['claude', 'codex', 'grok', 'antigravity']);

/** T3's own count of the same tokens by day. It remembers days whose
 * transcripts the provider's client has since deleted, so comparing the two
 * says how much of the past the profiler can still see. */
export function daily(value: unknown, machine: string, emit: Emit): boolean {
  const parsed = summary.safeParse(value);
  if (!parsed.success) return false;
  const days = new Map<string, FactOf<'daily'>>();
  for (const { summary: entry } of parsed.data.entries)
    for (const { day, provider, totals, costUsd } of entry.buckets) {
      if (!PROVIDERS.has(provider)) continue;
      const key = `${machine}:${provider}:${day}`;
      const found = days.get(key) ?? {
        kind: 'daily',
        key,
        source: provider as 'claude',
        day,
        read: Date.parse(entry.readAt),
        input: 0,
        output: 0,
        cost: 0,
      };
      found.input +=
        totals.uncachedInputTokens +
        totals.cachedInputTokens +
        totals.cacheCreationTokens;
      found.output += totals.outputTokens;
      found.cost += costUsd ?? 0;
      days.set(key, found);
    }
  for (const day of days.values()) emit(day);
  return true;
}
