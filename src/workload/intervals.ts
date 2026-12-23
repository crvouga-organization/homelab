/** Arithmetic on half-open intervals of milliseconds. Concurrency is always
 * what overlapped, never how many things existed. */
export type Interval = readonly [start: number, end: number];

export const clip = (
  intervals: readonly Interval[],
  [from, to]: Interval
): Interval[] =>
  intervals.flatMap(([start, end]): Interval[] =>
    end > from && start < to && end > start
      ? [[Math.max(start, from), Math.min(end, to)]]
      : []
  );

/** The union, joining intervals no further apart than `gap`. */
export function union(intervals: readonly Interval[], gap = 0): Interval[] {
  const sorted = [...intervals].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const joined: [number, number][] = [];
  for (const [start, end] of sorted) {
    const last = joined.at(-1);
    if (last && start <= last[1] + gap) last[1] = Math.max(last[1], end);
    else joined.push([start, end]);
  }
  return joined;
}

export const total = (intervals: readonly Interval[]): number =>
  intervals.reduce((sum, [start, end]) => sum + end - start, 0);

/** A step function: `value[i]` holds from `at[i]` until `at[i + 1]`. */
export interface Steps {
  at: Float64Array;
  value: Float64Array;
}

/** The order of the indices by their keys. Requests come almost sorted, which
 * the engine's sort makes use of. */
const orderBy = (keys: Float64Array): Uint32Array =>
  Uint32Array.from(
    Array.from(keys, (_, index) => index).sort(
      (a, b) => keys[a]! - keys[b]! || a - b
    )
  );

/** Intervals with their ends in order, to add up again and again. */
export class Timeline {
  private readonly starts: Float64Array;
  private readonly ends: Float64Array;
  private readonly byStart: Uint32Array;
  private readonly byEnd: Uint32Array;

  constructor(intervals: readonly Interval[]) {
    this.starts = Float64Array.from(intervals, ([start]) => start);
    this.ends = Float64Array.from(intervals, ([, end]) => end);
    this.byStart = orderBy(this.starts);
    this.byEnd = orderBy(this.ends);
  }

  /** What the intervals add up to at every instant. */
  steps(weight: (index: number) => number = () => 1): Steps {
    const { starts, ends, byStart, byEnd } = this;
    const count = starts.length;
    const at = new Float64Array(2 * count);
    const values = new Float64Array(2 * count);
    let size = 0;
    let value = 0;
    let begun = 0;
    let ended = 0;
    while (ended < count) {
      const start = begun < count ? starts[byStart[begun]!]! : Infinity;
      const now = Math.min(start, ends[byEnd[ended]!]!);
      // Half-open: what ends now is gone before what starts now counts.
      while (ended < count && ends[byEnd[ended]!] === now)
        value -= weight(byEnd[ended++]!);
      while (begun < count && starts[byStart[begun]!] === now)
        value += weight(byStart[begun++]!);
      at[size] = now;
      values[size++] = value;
    }
    return { at: at.subarray(0, size), value: values.subarray(0, size) };
  }
}

export const overlap = (
  intervals: readonly Interval[],
  weight?: (index: number) => number
): Steps => new Timeline(intervals).steps(weight);

/** The highest value and when it was first reached. */
export function highest({ at, value }: Steps): { at: number; value: number } {
  let best = 0;
  for (let index = 1; index < value.length; index++)
    if (value[index]! > value[best]!) best = index;
  return { at: at[best] ?? 0, value: value[best] ?? 0 };
}

/** Every value and how long it held within the window, the time before the
 * first step included as 0. */
export function pieces(
  { at, value }: Steps,
  [from, to]: Interval
): { value: Float64Array; ms: Float64Array } {
  const ms = new Float64Array(at.length + 1);
  const values = new Float64Array(at.length + 1);
  ms[0] = Math.max(0, Math.min(at[0] ?? to, to) - from);
  for (let index = 0; index < at.length; index++) {
    const start = Math.max(at[index]!, from);
    const end = Math.min(at[index + 1] ?? to, to);
    values[index + 1] = value[index]!;
    ms[index + 1] = Math.max(0, end - start);
  }
  return { value: values, ms };
}

/** How long each value held within the window, the zero included. */
export function durations(
  steps: Steps,
  window: Interval
): { value: number; ms: number }[] {
  const held = new Map<number, number>();
  const { value, ms } = pieces(steps, window);
  value.forEach((level, index) => {
    if (ms[index]! > 0) held.set(level, (held.get(level) ?? 0) + ms[index]!);
  });
  return [...held]
    .map(([level, length]) => ({ value: level, ms: length }))
    .sort((a, b) => a.value - b.value);
}

/** The mean of the steps in consecutive buckets of the window. */
export function buckets(
  { at, value }: Steps,
  [from, to]: Interval,
  size: number
): Float64Array {
  const means = new Float64Array(Math.max(0, Math.ceil((to - from) / size)));
  for (let step = 0; step + 1 < at.length; step++) {
    const level = value[step]!;
    if (level === 0) continue;
    const end = Math.min(at[step + 1]!, to);
    for (let now = Math.max(at[step]!, from); now < end;) {
      const index = Math.floor((now - from) / size);
      const next = Math.min(from + (index + 1) * size, end);
      means[index] = means[index]! + ((next - now) * level) / size;
      now = next;
    }
  }
  return means;
}

/** Amounts spread evenly over their intervals, as a rate for each bucket. */
export function rates(
  items: readonly { interval: Interval; amount: number }[],
  window: Interval,
  size: number
): Float64Array {
  const [from, to] = window;
  const sums = new Float64Array(Math.max(0, Math.ceil((to - from) / size)));
  for (const { interval, amount } of items) {
    const [start, end] = interval;
    const length = Math.max(1, end - start);
    for (let at = Math.max(start, from); at < Math.min(start + length, to);) {
      const index = Math.floor((at - from) / size);
      const next = Math.min(from + (index + 1) * size, start + length, to);
      sums[index] = sums[index]! + (amount * (next - at)) / length;
      at = next;
    }
  }
  return sums.map((sum) => sum / (size / 1000));
}

/** The highest mean over any run of `length` consecutive buckets. */
export function sustained(values: Float64Array, length: number): number {
  if (length > values.length) length = values.length;
  if (length === 0) return 0;
  let sum = 0;
  let best = 0;
  for (let index = 0; index < values.length; index++) {
    sum += values[index]!;
    if (index >= length) sum -= values[index - length]!;
    if (index >= length - 1) best = Math.max(best, sum / length);
  }
  return best;
}
