import type { Assumptions, Cache, Hardware, Model } from './assumptions';
import { sum, table, type Cell, type Table } from './metrics';

/** What a model takes of a GPU's memory. Nothing else may hold any of it:
 * weights, drafts, tables, states and cache are all counted here. */
export const GIB = 2 ** 30;

export type Variant = Model['variants'][number];

export interface Fit {
  /** Bytes left for the KV cache; not above 0 when the model does not fit. */
  budget: number;
  perToken: number;
  /** Bytes of a sequence whatever its length: windows, states, drafts. */
  perSequence: number;
  /** The longest context of one request alone. */
  longest: number;
}

/** The cache precisions of a model, the one to plan with first. */
export const cachesOf = (
  model: Model,
  { kvBytesPerValue }: Pick<Assumptions, 'kvBytesPerValue'>
): Cache[] =>
  model.caches ?? [
    { name: `${kvBytesPerValue} bytes`, bytesPerValue: kvBytesPerValue },
  ];

export interface CacheSize {
  /** Bytes a token takes by the model's shape alone. */
  formula: number;
  /** Of those, what speculative decoding adds. */
  draft: number;
  /** An engine's pool over the tokens it said it holds. */
  engine: number | null;
  /** What is planned with: the formula, raised to what engines needed. */
  planned: number;
  perSequence: number;
}

/** What engines took over the formula, at the worst of the precisions one was
 * seen with. A precision nobody logged is taken to need as much more. */
function excess(model: Model, formulas: Map<string, number>): number {
  return Math.max(
    1,
    ...(model.caches ?? []).flatMap(({ name, engine }) =>
      engine
        ? [(engine.poolGiB * GIB) / engine.tokens / formulas.get(name)!]
        : []
    )
  );
}

const layersOf = ({ attention }: Model, weigh: (window: number) => number) =>
  sum(attention.map(({ layers, window }) => layers * weigh(window ?? 0)));

/** What the layers of speculative decoding keep of one token. */
function draftOf(model: Model, cache: Cache, index: number): number {
  const { drafter } = model;
  if (!drafter) return 0;
  const { kvHeads, headDim, layers, window } = drafter;
  const bytes = drafter.bytesPerValue ?? cache.bytesPerValue;
  // A draft layer with the model's own attention has its index as well.
  return layers * (2 * kvHeads * headDim * bytes + (window ? 0 : index));
}

function shape(model: Model, cache: Cache) {
  const perLayer = 2 * model.kvHeads * model.headDim;
  const index = (model.indexValues ?? 0) * (cache.indexBytesPerValue ?? 2);
  const drafted = draftOf(model, cache, index);
  const window = model.drafter?.window ?? 0;
  const draft = window ? 0 : drafted;
  const every = layersOf(model, (window) => (window ? 0 : 1));
  const windowed = layersOf(model, (window) => window);
  return {
    formula: every * (perLayer * cache.bytesPerValue + index) + draft,
    draft,
    perSequence:
      windowed * perLayer * (cache.windowBytesPerValue ?? cache.bytesPerValue) +
      (model.stateBytes ?? 0) +
      drafted * window,
  };
}

export function cacheSize(model: Model, cache: Cache): CacheSize {
  const own = shape(model, cache);
  const formulas = new Map(
    (model.caches ?? []).map((entry) => [
      entry.name,
      shape(model, entry).formula,
    ])
  );
  const { engine } = cache;
  const logged = engine ? (engine.poolGiB * GIB) / engine.tokens : null;
  return {
    ...own,
    engine: logged,
    planned: Math.max(
      own.formula,
      logged ?? own.formula * excess(model, formulas)
    ),
  };
}

export function fit(
  hardware: Hardware,
  model: Model,
  variant: Variant,
  assumptions: Pick<Assumptions, 'kvBytesPerValue' | 'overheadGiB'> & {
    /** The model's first when absent. */
    cache?: Cache;
  }
): Fit {
  const cache = assumptions.cache ?? cachesOf(model, assumptions)[0]!;
  const { planned: perToken, perSequence } = cacheSize(model, cache);
  const budget =
    hardware.memoryGiB * GIB * hardware.usableShare -
    variant.weightsBytes -
    (model.drafter?.weightsBytes ?? 0) -
    assumptions.overheadGiB * GIB;
  return {
    budget,
    perToken,
    perSequence,
    longest: Math.max(
      0,
      Math.min(model.maxContext, Math.floor((budget - perSequence) / perToken))
    ),
  };
}

export const LENGTHS = [32, 64, 128, 256, 512, 1024].map((k) => k * 1024);
export const lengthName = (tokens: number): string =>
  tokens >= 2 ** 20 ? `${tokens / 2 ** 20}M` : `${tokens / 1024}K`;

export function cacheTable(assumptions: Assumptions, window: string): Table {
  return table({
    id: 'capacity_kv',
    title: 'KV cache of one token and of one request',
    window,
    basis: 'estimated',
    sources: ['model configurations', 'published engine logs'],
    columns: [
      'Model',
      'KV precision',
      'By the formula (bytes/token)',
      'Of it for drafts',
      'In an engine’s log (bytes/token)',
      'Planned with (bytes/token)',
      'Fixed for each request (MiB)',
      ...LENGTHS.map((tokens) => `${lengthName(tokens)} context (GiB)`),
    ],
    rows: assumptions.models.flatMap((model) =>
      cachesOf(model, assumptions).map((cache): Cell[] => {
        const size = cacheSize(model, cache);
        return [
          model.name,
          cache.name,
          size.formula,
          size.draft,
          size.engine,
          size.planned,
          size.perSequence / 2 ** 20,
          ...LENGTHS.map((tokens) =>
            tokens > model.maxContext
              ? null
              : (tokens * size.planned + size.perSequence) / GIB
          ),
        ];
      })
    ),
    note: 'The formula: 2 × KV heads × head size × bytes for each value, over the layers that keep every token, with the index of sparse attention. Fixed parts are sliding windows, recurrent states and the drafter’s window. An engine’s log is its cache in bytes over the tokens it says it holds, as others published it; it includes padding and state checkpoints. The plan uses the larger, and applies the excess to precisions without a log. A blank length is beyond the model.',
  });
}
