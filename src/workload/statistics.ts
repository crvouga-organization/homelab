/** Summaries. Percentiles are nearest-rank: every one is a value that was
 * observed, and the same samples give the same numbers in any order. */
export interface Summary {
  mean: number;
  median: number;
  p90: number;
  p95: number;
  p99: number;
  max: number;
  count: number;
  /** What was counted: samples, or for a time-weighted summary the
   * milliseconds it covers. */
  of: 'samples' | 'ms';
}

export interface Weighted {
  value: number;
  ms: number;
}

const rounded = (value: number): number => Number(value.toPrecision(12));

export function summarize(values: readonly number[]): Summary | null {
  if (!values.length) return null;
  const sorted = Float64Array.from(values).sort();
  const at = (share: number) =>
    sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)]!;
  let sum = 0;
  // Ascending order, so the sum does not depend on how the samples came.
  for (const value of sorted) sum += value;
  return {
    mean: rounded(sum / sorted.length),
    median: at(0.5),
    p90: at(0.9),
    p95: at(0.95),
    p99: at(0.99),
    max: sorted.at(-1)!,
    count: sorted.length,
    of: 'samples',
  };
}

/** The indices in the order of their values. Values and indices are packed in
 * one number each where they fit, which sorts many times faster. */
function ranked(values: Float64Array): Float64Array {
  const size = values.length;
  let most = 0;
  let whole = true;
  for (const value of values) {
    most = Math.max(most, value);
    whole &&= Number.isInteger(value) && value >= 0;
  }
  if (whole && most * size + size < Number.MAX_SAFE_INTEGER)
    return values
      .map((value, index) => value * size + index)
      .sort()
      .map((packed) => packed % size);
  return Float64Array.from(
    Array.from(values, (_, index) => index).sort(
      (a, b) => values[a]! - values[b]! || a - b
    )
  );
}

/** Each value weighs as long as it held. */
export function summarizeHeld(
  value: Float64Array,
  ms: Float64Array
): Summary | null {
  let length = 0;
  for (const each of ms) length += each;
  if (!length) return null;
  const shares = [0.5, 0.9, 0.95, 0.99];
  const found: number[] = [];
  let seen = 0;
  let sum = 0;
  let max = 0;
  for (const index of ranked(value)) {
    if (!ms[index]) continue;
    seen += ms[index]!;
    max = value[index]!;
    sum += max * ms[index]!;
    while (
      found.length < shares.length &&
      seen >= shares[found.length]! * length
    )
      found.push(max);
  }
  return {
    mean: rounded(sum / length),
    median: found[0] ?? max,
    p90: found[1] ?? max,
    p95: found[2] ?? max,
    p99: found[3] ?? max,
    max,
    count: length,
    of: 'ms',
  };
}

/** One quantile alone, as `summarizeHeld` would give it, without sorting all:
 * the bin it falls in is found first, and only that bin is ranked. */
export function quantileHeld(
  value: Float64Array,
  ms: Float64Array,
  share: number
): number {
  const bins = new Float64Array(4096);
  let most = 0;
  for (const each of value) most = Math.max(most, each);
  const binOf = (each: number) =>
    most ? Math.floor((each / most) * (bins.length - 1)) : 0;
  let length = 0;
  value.forEach((each, index) => {
    bins[binOf(each)]! += ms[index]!;
    length += ms[index]!;
  });
  if (!length) return 0;
  let before = 0;
  let bin = 0;
  while (bin < bins.length - 1 && before + bins[bin]! < share * length)
    before += bins[bin++]!;
  const within: [value: number, ms: number][] = [];
  value.forEach((each, index) => {
    if (ms[index]! > 0 && binOf(each) === bin) within.push([each, ms[index]!]);
  });
  within.sort((a, b) => a[0] - b[0]);
  for (const [each, held] of within) {
    before += held;
    if (before >= share * length) return each;
  }
  return within.at(-1)?.[0] ?? 0;
}

export const summarizeTime = (values: readonly Weighted[]): Summary | null =>
  summarizeHeld(
    Float64Array.from(values, ({ value }) => value),
    Float64Array.from(values, ({ ms }) => Math.max(0, ms))
  );

export function correlation(pairs: readonly (readonly [number, number])[]) {
  const count = pairs.length;
  if (count < 3) return null;
  const mean = (index: 0 | 1) =>
    pairs.reduce((sum, pair) => sum + pair[index], 0) / count;
  const [x, y] = [mean(0), mean(1)];
  let [xy, xx, yy] = [0, 0, 0];
  for (const [a, b] of pairs) {
    xy += (a - x) * (b - y);
    xx += (a - x) ** 2;
    yy += (b - y) ** 2;
  }
  return xx && yy ? rounded(xy / Math.sqrt(xx * yy)) : null;
}
