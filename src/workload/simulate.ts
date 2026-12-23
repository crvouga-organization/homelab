import { summarize, type Summary } from './statistics';
import { streamOf, type TracedRequest } from './trace';

/** The recorded work against replicas that do not exist yet: what would have
 * waited, what the prefix caches would have held and what they would have
 * had to compute again. The speeds are given to it; it measures nothing.
 * Nothing is random, so the same trace gives the same numbers. */
export interface Speed {
  /** Output of all streams together, by how many there are. */
  decode: readonly (readonly [streams: number, tokensPerSecond: number])[];
  /** Mean speed of a cold prompt, by its length. */
  prefill: readonly (readonly [tokens: number, tokensPerSecond: number])[];
  /** Seconds each output token takes more for every token of context that all
   * replies being written have together. 0 when the speeds were measured at
   * the usual context. */
  context?: number;
}

export interface Engine {
  /** Tokens the whole KV cache holds. */
  cacheTokens: number;
  /** What a running sequence takes besides, in tokens. */
  sequenceTokens: number;
  /** The longest prompt and reply together. */
  longest: number;
  maxSequences: number;
  /** Streams whose sliding windows are kept, so that they can go on: a prefix
   * without its window is of no use. */
  resumable?: number;
  speed: Speed;
}

export const ROUTINGS = ['cache-aware', 'session', 'round-robin'] as const;
export type Routing = (typeof ROUTINGS)[number];

export interface Plan {
  replicas: number;
  routing: Routing;
  /** `prefix` serves the waiting request with the longest cached prefix. */
  order: 'arrival' | 'prefix';
}

/** Waits of which only so many may be longer, in seconds. */
export interface Limits {
  queue: number;
  firstToken: number;
  /** Requests that may miss either. */
  misses: number;
}

export interface Replay {
  requests: number;
  /** Requests cut to the longest context: their agent would have compacted. */
  cut: number;
  /** Seconds. */
  queue: Summary | null;
  firstToken: Summary | null;
  interToken: Summary | null;
  /** Prompt tokens the caches answered. */
  hitRate: number;
  /** Prompt tokens computed again though a cache once held them. */
  recomputedShare: number;
  /** For each replica, over the time it had work. */
  outputPerSecond: number;
  promptPerSecond: number;
  /** The share of the time a replica had work. */
  busy: number;
  /** The fullest a cache was. */
  peakCache: number;
  /** How often a request waited for memory, not for a place. */
  memoryWaits: number;
  /** The agents' time, tools included, over what was recorded. */
  slowdown: number;
}

type Points = Speed['decode'];

/** Between two points a straight line on logarithmic scales; beyond them the
 * nearest one. */
function between(points: Points, at: number): number {
  const [first] = points;
  if (at <= first![0]) return first![1];
  for (let index = 1; index < points.length; index++) {
    const [x1, y1] = points[index]!;
    if (at > x1) continue;
    const [x0, y0] = points[index - 1]!;
    const along = Math.log(at / x0) / Math.log(x1 / x0);
    return y0 * (y1 / y0) ** along;
  }
  return points.at(-1)![1];
}

/** Tokens a second of one of so many streams. */
export function streamSpeed({ decode }: Speed, streams: number): number {
  const [fewest] = decode[0]!;
  return between(decode, streams) / Math.max(streams, fewest);
}

/** Seconds to read a prompt of which a part is cached: the difference of two
 * cold ones, as attention makes later tokens dearer. */
export function promptSeconds(
  { prefill }: Speed,
  prompt: number,
  cached: number
): number {
  const whole = prompt / between(prefill, prompt);
  const had = cached ? cached / between(prefill, cached) : 0;
  const fastest = Math.max(...prefill.map(([, speed]) => speed));
  return Math.max(whole - had, (prompt - cached) / fastest);
}

/** A binary heap of numbers with something each. */
export class Heap<T> {
  private readonly keys: number[] = [];
  private readonly items: T[] = [];
  get size(): number {
    return this.keys.length;
  }
  get first(): number {
    return this.keys[0] ?? Infinity;
  }
  push(key: number, item: T): void {
    let index = this.keys.length;
    while (index > 0) {
      const above = (index - 1) >> 1;
      if (this.keys[above]! <= key) break;
      this.keys[index] = this.keys[above]!;
      this.items[index] = this.items[above]!;
      index = above;
    }
    this.keys[index] = key;
    this.items[index] = item;
  }
  pop(): T {
    const top = this.items[0]!;
    const key = this.keys.pop()!;
    const item = this.items.pop()!;
    const { length } = this.keys;
    if (!length) return top;
    let index = 0;
    for (;;) {
      let child = 2 * index + 1;
      if (child >= length) break;
      if (child + 1 < length && this.keys[child + 1]! < this.keys[child]!)
        child++;
      if (this.keys[child]! >= key) break;
      this.keys[index] = this.keys[child]!;
      this.items[index] = this.items[child]!;
      index = child;
    }
    this.keys[index] = key;
    this.items[index] = item;
    return top;
  }
}

export interface Stream {
  id: number;
  /** What it begins with, of another stream. */
  base: Stream | null;
  shared: number;
  /** Tokens of it any cache has ever held. */
  ever: number;
}

export interface Job {
  /** Its place in the trace. */
  index: number;
  session: number;
  epoch: number;
  stream: Stream;
  prompt: number;
  output: number;
  /** Seconds, as recorded and as they turn out. */
  due: number;
  delay: number | null;
  recorded: number;
  next: Job | null;
  admitted: number;
  first: number;
  hit: number;
  blocked: boolean;
}

/** One replica's prefix cache: whole prompts, the least recently used cut
 * from their ends first. A prefix that several share is held once. */
class PrefixCache {
  private readonly held = new Map<number, { tokens: number; pins: number }>();
  private pinned = 0;
  used = 0;
  peak = 0;

  constructor(
    private readonly capacity: number,
    private readonly most = Infinity
  ) {}

  /** Tokens of a stream's beginning that are here. */
  length(stream: Stream): number {
    const { base, shared, id } = stream;
    if (base) {
      const below = Math.min(shared, this.length(base));
      if (below < shared) return below;
    }
    return shared + (this.held.get(id)?.tokens ?? 0);
  }

  /** Holds a stream at a length and keeps it, or says there is no room. */
  take(stream: Stream, tokens: number, besides: number): boolean {
    const parts: [Stream, number][] = [];
    for (
      let part: Stream | null = stream, length = tokens;
      part;
      length = part.shared, part = part.base
    )
      parts.push([part, Math.max(0, length - part.shared)]);
    let whole = 0;
    let least = 0;
    for (const [{ id }, own] of parts) {
      const entry = this.held.get(id) ?? { tokens: 0, pins: 0 };
      const kept = entry.pins ? entry.tokens : 0;
      least += Math.max(0, own - kept);
      whole += Math.max(own, entry.tokens) - kept;
    }
    if (this.pinned + least + besides > this.capacity) return false;
    // What another stream left longer than needed is cut if it must be.
    const tight = this.pinned + whole + besides > this.capacity;
    for (const [{ id }, own] of parts) this.pin(id, own, tight);
    this.evict(besides);
    this.forget();
    this.peak = Math.max(this.peak, this.used + besides);
    return true;
  }

  private pin(id: number, own: number, tight: boolean): void {
    const entry = this.held.get(id) ?? { tokens: 0, pins: 0 };
    const before = entry.tokens;
    if (own > before || (tight && !entry.pins)) entry.tokens = own;
    this.used += entry.tokens - before;
    this.pinned += entry.tokens - (entry.pins ? before : 0);
    entry.pins++;
    // A base is touched after what stands on it, so that goes first.
    this.held.delete(id);
    this.held.set(id, entry);
  }

  private evict(besides: number): void {
    if (this.used + besides <= this.capacity) return;
    for (const [id, entry] of this.held) {
      if (entry.pins) continue;
      const cut = Math.min(entry.tokens, this.used + besides - this.capacity);
      entry.tokens -= cut;
      this.used -= cut;
      if (!entry.tokens) this.held.delete(id);
      if (this.used + besides <= this.capacity) return;
    }
  }

  /** Drops the streams whose windows there is no room for. */
  private forget(): void {
    if (this.held.size <= this.most) return;
    for (const [id, entry] of this.held) {
      if (entry.pins) continue;
      this.used -= entry.tokens;
      this.held.delete(id);
      if (this.held.size <= this.most) return;
    }
  }

  /** Lets go of a stream, keeping its prompt while there is room. The reply
   * is dropped: the next prompt seldom repeats it token by token. */
  release(stream: Stream, prompt: number): void {
    for (let part: Stream | null = stream; part; part = part.base) {
      const entry = this.held.get(part.id)!;
      if (part === stream) {
        const cut = Math.max(0, entry.tokens - (prompt - part.shared));
        entry.tokens -= cut;
        this.used -= cut;
        this.pinned -= cut;
      }
      if (!--entry.pins) this.pinned -= entry.tokens;
    }
  }
}

/** While prompts are read and replies written, each gets half of the GPU. */
const SHARED = 0.5;
/** Of the waiting requests, how many are looked through for a prefix. */
const LOOK = 32;
/** One that waited this long goes first whatever its prefix. */
const PATIENCE = 30;

export class Replica {
  readonly cache: PrefixCache;
  readonly waiting: Job[] = [];
  private readonly prompts: { job: Job; left: number }[] = [];
  private promptLeft = 0;
  private readonly replies = new Heap<Job>();
  private waitingWork = 0;
  /** Context of all replies being written. */
  private depth = 0;
  /** Tokens each stream has written since the beginning. */
  private written = 0;
  private now = 0;
  busy = 0;
  version = 0;
  private readonly perStream: Float64Array;

  constructor(
    private readonly engine: Engine,
    private readonly order: Plan['order']
  ) {
    this.cache = new PrefixCache(engine.cacheTokens, engine.resumable);
    this.perStream = Float64Array.from(
      { length: engine.maxSequences + 1 },
      (_, streams) => (streams ? streamSpeed(engine.speed, streams) : 0)
    );
  }

  get running(): number {
    return this.prompts.length + this.replies.size;
  }
  private get promptShare(): number {
    return this.replies.size ? SHARED : 1;
  }
  private get replySpeed(): number {
    const speed = this.streamSpeed(this.replies.size, this.depth);
    return this.prompts.length ? speed * SHARED : speed;
  }
  private streamSpeed(streams: number, depth: number): number {
    const speed = this.perStream[streams]!;
    const { context } = this.engine.speed;
    return context ? 1 / (1 / speed + context * depth) : speed;
  }

  /** Lets time pass, with nothing ending before `to`. */
  advance(to: number): void {
    const passed = to - this.now;
    this.now = to;
    if (passed <= 0 || !this.running) return;
    this.busy += passed;
    if (this.prompts.length) {
      const read = passed * this.promptShare;
      this.prompts[0]!.left -= read;
      this.promptLeft -= read;
    }
    if (this.replies.size) this.written += passed * this.replySpeed;
  }

  /** When the next prompt is read or the next reply ends. */
  get next(): number {
    const prompt = this.prompts.length
      ? Math.max(0, this.prompts[0]!.left) / this.promptShare
      : Infinity;
    const reply = this.replies.size
      ? Math.max(0, this.replies.first - this.written) / this.replySpeed
      : Infinity;
    return this.now + Math.min(prompt, reply);
  }

  /** Whatever ends now. */
  step(): Job[] {
    const slack = 1e-6;
    const done: Job[] = [];
    // Both in the units of the time left, so that rounding stalls neither.
    if (this.prompts.length && this.prompts[0]!.left <= slack) {
      const { job, left } = this.prompts.shift()!;
      this.promptLeft = this.prompts.length ? this.promptLeft - left : 0;
      job.first = this.now;
      this.replies.push(this.written + job.output, job);
      this.depth += job.prompt;
    }
    while (
      this.replies.size &&
      this.replies.first - this.written <= slack * this.replySpeed + slack
    ) {
      const job = this.replies.pop();
      this.depth -= job.prompt;
      this.cache.release(job.stream, job.prompt);
      done.push(job);
    }
    if (!this.running) this.written = 0;
    this.admit();
    return done;
  }

  /** What a request would take here from now on, waiting included. */
  estimate(job: Job): number {
    const streams = Math.min(this.engine.maxSequences, this.running + 1);
    return (
      this.promptLeft +
      this.waitingWork +
      this.work(job, streams, this.hit(job))
    );
  }
  private work(job: Job, streams: number, hit: number): number {
    return (
      promptSeconds(this.engine.speed, job.prompt, hit) +
      job.output / this.streamSpeed(streams, this.depth + job.prompt)
    );
  }
  private hit(job: Job): number {
    return Math.min(this.cache.length(job.stream), job.prompt - 1);
  }

  /** Seconds until its prompt is read, should it start now. What it will
   * write is not known then and not used. */
  reading(job: Job): number {
    const own = promptSeconds(this.engine.speed, job.prompt, this.hit(job));
    return (this.promptLeft + own) / this.promptShare;
  }
  /** Takes back a request that waits. False when it has begun. */
  withdraw(job: Job): boolean {
    const index = this.waiting.indexOf(job);
    if (index < 0) return false;
    this.waiting.splice(index, 1);
    this.waitingWork = this.waiting.length
      ? this.waitingWork - this.weight(job)
      : 0;
    this.admit();
    return true;
  }

  arrive(job: Job): void {
    this.waiting.push(job);
    this.waitingWork += this.weight(job);
    this.admit();
  }
  /** A waiting request's part of a full replica. */
  private weight({ prompt, output }: Job): number {
    const { maxSequences, speed } = this.engine;
    return (
      (promptSeconds(speed, prompt, 0) +
        output / this.perStream[maxSequences]!) /
      maxSequences
    );
  }

  private choose(): number {
    if (this.order === 'arrival' || this.waiting.length < 2) return 0;
    if (this.now - this.waiting[0]!.due > PATIENCE) return 0;
    let best = 0;
    let most = -1;
    const { length } = this.waiting;
    for (let index = 0; index < Math.min(LOOK, length); index++) {
      const job = this.waiting[index]!;
      const cached = this.hit(job) / job.prompt;
      if (cached > most) [best, most] = [index, cached];
    }
    return best;
  }

  private admit(): void {
    const { maxSequences, sequenceTokens, speed } = this.engine;
    while (this.waiting.length && this.running < maxSequences) {
      const index = this.choose();
      const job = this.waiting[index]!;
      const hit = this.hit(job);
      const besides = (this.running + 1) * sequenceTokens;
      if (!this.cache.take(job.stream, job.prompt + job.output, besides)) {
        job.blocked = true;
        return;
      }
      this.waiting.splice(index, 1);
      this.waitingWork = this.waiting.length
        ? this.waitingWork - this.weight(job)
        : 0;
      job.hit = hit;
      job.admitted = this.now;
      const left = promptSeconds(speed, job.prompt, hit);
      this.prompts.push({ job, left });
      this.promptLeft += left;
    }
  }
}

/** The trace as jobs, each knowing the next of its session. */
export function jobsOf(
  requests: readonly TracedRequest[],
  longest: number
): { first: Job[]; all: Job[]; cut: number } {
  const streams = new Map<string, Stream>();
  const streamAt = (name: string, base: TracedRequest['base']): Stream => {
    const known = streams.get(name);
    if (known) return known;
    const below = base ? streamAt(base.stream, null) : null;
    const made: Stream = {
      id: streams.size,
      base: below,
      shared: base?.tokens ?? 0,
      ever: 0,
    };
    streams.set(name, made);
    return made;
  };
  const last = new Map<number, Job>();
  const first: Job[] = [];
  let cut = 0;
  const all = requests.map((request, index) => {
    const output = Math.min(request.output, Math.floor(longest / 2));
    const prompt = Math.min(request.prompt, longest - output);
    if (prompt < request.prompt) cut++;
    const stream = streamAt(streamOf(request), request.base);
    stream.shared = Math.min(stream.shared, prompt - 1);
    const job: Job = {
      index,
      session: request.session,
      epoch: request.epoch,
      stream,
      prompt,
      output,
      due: request.at / 1000,
      delay: request.delay === null ? null : request.delay / 1000,
      recorded: request.service / 1000,
      next: null,
      admitted: 0,
      first: 0,
      hit: 0,
      blocked: false,
    };
    const before = last.get(request.session);
    if (before) before.next = job;
    else first.push(job);
    last.set(request.session, job);
    return job;
  });
  return { first, all, cut };
}

class Router {
  private readonly homes = new Map<number, number>();
  private turn = 0;
  constructor(
    private readonly replicas: Replica[],
    private readonly routing: Routing
  ) {}
  /** Where a request goes. Ties go to the first replica. */
  choose(job: Job): number {
    const { replicas } = this;
    if (replicas.length === 1) return 0;
    if (this.routing === 'round-robin') return this.turn++ % replicas.length;
    const home = this.homes.get(job.stream.id);
    if (this.routing === 'session' && home !== undefined) return home;
    let best = 0;
    let least = Infinity;
    replicas.forEach((replica, index) => {
      const cost = replica.estimate(job);
      if (cost < least) [best, least] = [index, cost];
    });
    this.homes.set(job.stream.id, best);
    return best;
  }
}

interface Tally {
  queue: Float64Array;
  firstToken: Float64Array;
  interToken: Float64Array;
  prompt: number;
  hit: number;
  recomputed: number;
  output: number;
  blocked: number;
  worked: number;
  recorded: number;
}

export const summaryOf = (values: Float64Array): Summary | null =>
  summarize(values as unknown as number[]);

export function simulate(
  requests: readonly TracedRequest[],
  engine: Engine,
  plan: Plan,
  /** Give up, with null, once more requests than allowed have missed. */
  limits?: Limits
): Replay | null {
  const { first, all, cut } = jobsOf(requests, engine.longest);
  const replicas = Array.from(
    { length: plan.replicas },
    () => new Replica(engine, plan.order)
  );
  const router = new Router(replicas, plan.routing);
  type Event = { job: Job } | { replica: number; version: number };
  const events = new Heap<Event>();
  for (const job of first) events.push(job.due, { job });
  const tally: Tally = {
    queue: new Float64Array(all.length),
    firstToken: new Float64Array(all.length),
    interToken: new Float64Array(all.length),
    prompt: 0,
    hit: 0,
    recomputed: 0,
    output: 0,
    blocked: 0,
    worked: 0,
    recorded: 0,
  };
  let ended = 0;
  let count = 0;
  const schedule = (index: number) => {
    const replica = replicas[index]!;
    const at = replica.next;
    if (at < Infinity)
      events.push(at, { replica: index, version: ++replica.version });
  };
  let [late, slow] = [0, 0];
  const missed = (job: Job): boolean => {
    if (!limits) return false;
    if (job.admitted - job.due > limits.queue) late++;
    if (job.first - job.due > limits.firstToken) slow++;
    return Math.max(late, slow) > limits.misses;
  };
  const finish = (job: Job, now: number) => {
    const { stream } = job;
    tally.queue[count] = job.admitted - job.due;
    tally.firstToken[count] = job.first - job.due;
    tally.interToken[count] = (now - job.first) / job.output;
    count++;
    tally.prompt += job.prompt;
    tally.hit += job.hit;
    tally.recomputed += Math.max(
      0,
      Math.min(stream.ever, job.prompt) - job.hit
    );
    stream.ever = job.prompt;
    tally.output += job.output;
    if (job.blocked) tally.blocked++;
    const tools = job.delay ?? 0;
    tally.worked += now - job.due + tools;
    tally.recorded += job.recorded + tools;
    ended = Math.max(ended, now);
    const { next } = job;
    if (!next) return;
    // An agent asks again once it was answered and its tools have run.
    next.due = Math.max(next.due, now + (next.delay ?? 0));
    events.push(next.due, { job: next });
  };
  while (events.size) {
    const now = events.first;
    const event = events.pop();
    if ('job' in event) {
      for (const replica of replicas) replica.advance(now);
      const index = router.choose(event.job);
      const replica = replicas[index]!;
      replica.arrive(event.job);
      schedule(index);
      continue;
    }
    const replica = replicas[event.replica]!;
    if (replica.version !== event.version) continue;
    replica.advance(now);
    for (const job of replica.step()) {
      if (missed(job)) return null;
      finish(job, now);
    }
    schedule(event.replica);
  }
  if (count < all.length) throw new Error('A replay lost requests.');
  return outcome(tally, { replicas, engine, cut, ended });
}

function outcome(
  tally: Tally,
  about: { replicas: Replica[]; engine: Engine; cut: number; ended: number }
): Replay {
  const { replicas, engine, cut, ended } = about;
  const busy = replicas.reduce((total, replica) => total + replica.busy, 0);
  const per = (amount: number, of: number) => (of ? amount / of : 0);
  return {
    requests: tally.queue.length,
    cut,
    queue: summaryOf(tally.queue),
    firstToken: summaryOf(tally.firstToken),
    interToken: summaryOf(tally.interToken),
    hitRate: per(tally.hit, tally.prompt),
    recomputedShare: per(tally.recomputed, tally.prompt),
    outputPerSecond: per(tally.output, busy),
    promptPerSecond: per(tally.prompt - tally.hit, busy),
    busy: per(busy, ended * replicas.length),
    peakCache: Math.max(
      ...replicas.map(({ cache }) => cache.peak / engine.cacheTokens)
    ),
    memoryWaits: tally.blocked,
    slowdown: per(tally.worked, tally.recorded),
  };
}
