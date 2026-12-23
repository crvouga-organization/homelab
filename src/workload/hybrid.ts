import type { Summary } from './statistics';
import {
  Heap,
  jobsOf,
  Replica,
  summaryOf,
  type Engine,
  type Job,
} from './simulate';
import type { TracedRequest } from './trace';

/** A few local GPUs with the cloud behind them. Whole sessions stay where
 * their prefix is; what the GPUs cannot take in time goes to the cloud, which
 * is as fast as it was recorded. A gateway could decide everything here by
 * what it knows at that instant: nothing looks at how long a reply will be
 * or at what comes next. */
export interface Gate {
  gpus: number;
  /** Requests one GPU runs at once. */
  most: number;
  /** Seconds a request may wait for its turn before the cloud gets it. */
  patience: number;
  /** Seconds the reading of its prompt may take from now on. */
  reading: number;
  /** Contexts of the sessions living on a GPU, over what its cache holds,
   * up to which another session is let in. */
  commitment: number;
}

export const REASONS = [
  'local',
  'not eligible',
  'context too long',
  'prompt too slow to read',
  'no place in time',
  'cache spoken for',
] as const;
export type Reason = (typeof REASONS)[number];
const LOCAL = 0;

/** A session unheard of for this long is not counted as living on a GPU, and
 * a cloud’s cache has let go of it, so it may come back at no loss. */
const IDLE_SECONDS = 300;
/** Kept free for a reply, whose length nobody knows when it begins. */
const REPLY = 8192;

export interface Hybrid {
  /** For each request of the trace, where it went: an index of REASONS. */
  went: Uint8Array;
  /** Whether the cloud had to read anew what a GPU had cached. */
  cold: Uint8Array;
  /** Of the local requests, in seconds. */
  queue: Summary | null;
  firstToken: Summary | null;
  hitRate: number;
  /** Share of the time, for each GPU. */
  busy: number;
  outputPerSecond: number;
  /** Time of the local requests over what the cloud took for them. */
  localPace: number;
  /** All agents' time, tools included, over what was recorded. */
  slowdown: number;
}

interface Home {
  /** The GPU, or -1 for the cloud. */
  gpu: number;
  epoch: number;
  last: number;
  tokens: number;
  reason: number;
}

type Event =
  | { kind: 'due'; job: Job }
  | { kind: 'late'; job: Job }
  | { kind: 'cloud'; job: Job }
  | { kind: 'gpu'; gpu: number; version: number };

class Run {
  readonly went: Uint8Array;
  readonly cold: Uint8Array;
  private readonly gpus: Replica[];
  private readonly events = new Heap<Event>();
  private readonly homes = new Map<number, Home>();
  private readonly living: Set<Home>[];
  private readonly queue: number[] = [];
  private readonly first: number[] = [];
  private prompt = 0;
  private hit = 0;
  private output = 0;
  private localTook = 0;
  private localRecorded = 0;
  private worked = 0;
  private recorded = 0;
  private readonly all: Job[];

  constructor(
    private readonly requests: readonly TracedRequest[],
    private readonly engine: Engine,
    private readonly gate: Gate,
    private readonly eligible: (index: number) => boolean
  ) {
    const { first, all } = jobsOf(requests, Infinity);
    this.all = all;
    this.went = new Uint8Array(all.length);
    this.cold = new Uint8Array(all.length);
    const narrowed = {
      ...engine,
      maxSequences: Math.min(engine.maxSequences, gate.most),
    };
    this.gpus = Array.from(
      { length: gate.gpus },
      () => new Replica(narrowed, 'arrival')
    );
    this.living = this.gpus.map(() => new Set());
    for (const job of first) this.events.push(job.due, { kind: 'due', job });
  }

  private schedule(gpu: number): void {
    const replica = this.gpus[gpu]!;
    const at = replica.next;
    if (at < Infinity)
      this.events.push(at, { kind: 'gpu', gpu, version: ++replica.version });
  }

  /** Tokens of the sessions living on a GPU. */
  private committed(gpu: number, now: number): number {
    let tokens = 0;
    for (const home of this.living[gpu]!)
      if (now - home.last > IDLE_SECONDS || home.gpu !== gpu)
        this.living[gpu]!.delete(home);
      else tokens += home.tokens;
    return tokens;
  }

  /** Why a request cannot be read there, or LOCAL. */
  private refused(job: Job, gpu: number, anew: boolean, now: number): number {
    const { longest, cacheTokens } = this.engine;
    if (job.prompt + REPLY > longest)
      return REASONS.indexOf('context too long');
    const room = this.gate.commitment * cacheTokens;
    if (anew && this.committed(gpu, now) + job.prompt > room)
      return REASONS.indexOf('cache spoken for');
    if (this.gpus[gpu]!.reading(job) > this.gate.reading)
      return REASONS.indexOf('prompt too slow to read');
    return LOCAL;
  }

  /** Where a session goes that is nowhere: the GPU that reads it first. */
  private place(job: Job, now: number): [gpu: number, reason: number] {
    if (!this.eligible(job.index)) return [-1, REASONS.indexOf('not eligible')];
    let [best, least, why] = [-1, Infinity, LOCAL];
    this.gpus.forEach((replica, gpu) => {
      const reason = this.refused(job, gpu, true, now);
      if (reason !== LOCAL) {
        why ||= reason;
        return;
      }
      // A full GPU last: its queue may outlast the patience.
      const full = replica.running >= this.gate.most ? 1e6 : 0;
      const wait = replica.reading(job) + full;
      if (wait < least) [best, least] = [gpu, wait];
    });
    return [best, best < 0 ? why : LOCAL];
  }

  private due(job: Job, now: number): void {
    let home = this.homes.get(job.session);
    const settled =
      home !== undefined &&
      (home.gpu >= 0 ||
        (home.epoch === job.epoch && now - home.last <= IDLE_SECONDS));
    if (!home || !settled) {
      const [gpu, reason] = this.place(job, now);
      home = { gpu, epoch: job.epoch, last: now, tokens: job.prompt, reason };
      this.homes.set(job.session, home);
      if (gpu >= 0) this.living[gpu]!.add(home);
    } else if (home.gpu >= 0) {
      const reason = this.refused(job, home.gpu, false, now);
      if (reason !== LOCAL) this.leave(job, home, reason);
      else this.living[home.gpu]!.add(home);
    }
    Object.assign(home, { epoch: job.epoch, last: now, tokens: job.prompt });
    if (home.gpu < 0) return this.toCloud(job, home.reason, now);
    const replica = this.gpus[home.gpu]!;
    replica.arrive(job);
    if (replica.waiting.includes(job))
      this.events.push(now + this.gate.patience, { kind: 'late', job });
    this.schedule(home.gpu);
  }

  /** A session moves to the cloud with a prefix the cloud does not have. */
  private leave(job: Job, home: Home, reason: number): void {
    if (job.stream.ever) this.cold[job.index] = 1;
    home.gpu = -1;
    home.reason = reason;
  }

  private toCloud(job: Job, reason: number, now: number): void {
    this.went[job.index] = reason;
    this.events.push(now + job.recorded, { kind: 'cloud', job });
  }

  private late(job: Job, now: number): void {
    const home = this.homes.get(job.session)!;
    const { gpu } = home;
    if (gpu < 0 || !this.gpus[gpu]!.withdraw(job)) return;
    this.leave(job, home, REASONS.indexOf('no place in time'));
    this.toCloud(job, home.reason, now);
    this.schedule(gpu);
  }

  private finish(job: Job, now: number): void {
    const tools = job.delay ?? 0;
    this.worked += now - job.due + tools;
    this.recorded += job.recorded + tools;
    this.homes.get(job.session)!.last = now;
    const { next } = job;
    if (!next) return;
    next.due = Math.max(next.due, now + (next.delay ?? 0));
    this.events.push(next.due, { kind: 'due', job: next });
  }

  private served(job: Job, now: number): void {
    this.queue.push(job.admitted - job.due);
    this.first.push(job.first - job.due);
    this.prompt += job.prompt;
    this.hit += job.hit;
    this.output += job.output;
    this.localTook += now - job.due;
    this.localRecorded += job.recorded;
    job.stream.ever = job.prompt;
    this.finish(job, now);
  }

  private handle(event: Event, now: number): void {
    if (event.kind === 'cloud') return this.finish(event.job, now);
    if (event.kind === 'due') return this.due(event.job, now);
    if (event.kind === 'late') return this.late(event.job, now);
    const replica = this.gpus[event.gpu]!;
    if (replica.version !== event.version) return;
    for (const job of replica.step()) this.served(job, now);
    this.schedule(event.gpu);
  }

  result(): Hybrid {
    let now = 0;
    while (this.events.size) {
      now = this.events.first;
      const event = this.events.pop();
      for (const replica of this.gpus) replica.advance(now);
      this.handle(event, now);
    }
    const local = this.went.reduce(
      (n, went) => n + (went === LOCAL ? 1 : 0),
      0
    );
    if (local !== this.queue.length || this.all.length !== this.requests.length)
      throw new Error('A replay lost requests.');
    const busy = this.gpus.reduce((total, { busy }) => total + busy, 0);
    const per = (amount: number, of: number) => (of ? amount / of : 0);
    return {
      went: this.went,
      cold: this.cold,
      queue: summaryOf(Float64Array.from(this.queue)),
      firstToken: summaryOf(Float64Array.from(this.first)),
      hitRate: per(this.hit, this.prompt),
      busy: per(busy, now * this.gpus.length),
      outputPerSecond: per(this.output, busy),
      localPace: per(this.localTook, this.localRecorded),
      slowdown: per(this.worked, this.recorded),
    };
  }
}

export const hybrid = (
  requests: readonly TracedRequest[],
  engine: Engine,
  gate: Gate,
  eligible: (index: number) => boolean = () => true
): Hybrid => new Run(requests, engine, gate, eligible).result();
