/** What would have waited, had the recorded requests met a fixed number of
 * slots. Served first come, first served; nothing is random. */
export interface Arrival {
  /** Milliseconds. */
  at: number;
  service: number;
}

/** A heap of the instants the slots fall free. */
class Slots {
  private readonly free: Float64Array;
  constructor(count: number) {
    this.free = new Float64Array(count);
  }
  /** Takes the slot that is free first, until `serve` says it is done. */
  take(serve: (free: number) => number): void {
    const heap = this.free;
    const value = serve(heap[0]!);
    let index = 0;
    for (;;) {
      let child = 2 * index + 1;
      if (child >= heap.length) break;
      if (child + 1 < heap.length && heap[child + 1]! < heap[child]!) child++;
      if (heap[child]! >= value) break;
      heap[index] = heap[child]!;
      index = child;
    }
    heap[index] = value;
  }
}

/** How long each arrival waits, in their order. Arrivals are sorted. */
export function waits(
  arrivals: readonly Arrival[],
  slots: number
): Float64Array {
  const waited = new Float64Array(arrivals.length);
  const pool = new Slots(slots);
  arrivals.forEach(({ at, service }, index) => {
    pool.take((free) => {
      const start = Math.max(free, at);
      waited[index] = start - at;
      return start + service;
    });
  });
  return waited;
}

/** Seconds between two copies of the same day. Far enough apart that a burst
 * does not repeat at the same instant, close enough to keep its hour. */
const SHIFT_MS = 397_000;

/** `growth` times the work: copies of the same arrivals, each a little later.
 */
export function grown(arrivals: readonly Arrival[], growth: number): Arrival[] {
  const copies: Arrival[] = [];
  for (let copy = 0; copy < growth; copy++)
    for (const { at, service } of arrivals)
      copies.push({ at: at + copy * SHIFT_MS, service });
  return copies.sort((a, b) => a.at - b.at || a.service - b.service);
}

export const quantile = (values: Float64Array, share: number): number =>
  values.length
    ? values.slice().sort()[Math.max(0, Math.ceil(share * values.length) - 1)]!
    : 0;

/** The fewest slots with which the given share waits no longer than that. */
export function slotsFor(
  arrivals: readonly Arrival[],
  target: { wait: number; share: number }
): number {
  const enough = (slots: number) =>
    quantile(waits(arrivals, slots), target.share) <= target.wait;
  let high = 1;
  while (!enough(high)) high *= 2;
  let low = Math.floor(high / 2);
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (enough(middle)) high = middle;
    else low = middle;
  }
  return high;
}
