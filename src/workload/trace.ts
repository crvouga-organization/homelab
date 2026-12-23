import { inferring, type Request, type Scope } from './load';
import { groupBy } from './metrics';

/** The recorded requests as work an engine can be given: when they came, how
 * long they were, what each waited for and which prefix it shares with which
 * other. Sessions and prefixes are numbers; no content is known here. */
export interface TracedRequest {
  /** Requests of one session are sent one after another. */
  session: number;
  /** The session that started this one, when it is in the same stretch. */
  parent: number | null;
  /** Milliseconds from the start of the stretch. */
  at: number;
  /** Milliseconds after the end of the session's last request: its tools. */
  delay: number | null;
  /** Tokens of the whole prompt. */
  prompt: number;
  /** Those of them a prefix cache had. */
  cached: number;
  /** Rises when the prefix is not the one before: a cache cannot help. */
  epoch: number;
  /** What the first request of an epoch begins with: the first tokens of
   * another session's prompt (`s4.0`), or of instructions that sessions of
   * the same client, model and project share (`f2`). */
  base: { stream: string; tokens: number } | null;
  /** Tokens that were in a cache before the stretch began. */
  warm: number;
  output: number;
  reasoning: number | null;
  /** Milliseconds the recorded provider took. */
  service: number;
}

export const streamOf = ({
  session,
  epoch,
}: Pick<TracedRequest, 'session' | 'epoch'>): string => `s${session}.${epoch}`;

export type Timed = Request & {
  start: number;
  context: number;
  output: number;
};
export const usable = (request: Request): request is Timed =>
  inferring(request) !== null &&
  request.context !== null &&
  request.context > 0 &&
  (request.output ?? 0) > 0;

/** A context below this share of the one before was compacted. */
const SHRUNK = 0.9;
/** Hosted caches keep a prefix this long. A miss after a longer pause says
 * the cache let go of it, not that the prompt changed. */
const EXPIRES_MS = 300_000;

function rewritten(last: Timed, request: Timed, cached: number): boolean {
  if (request.context < last.context * SHRUNK) return true;
  const missed = cached < Math.min(last.context, request.context) / 2;
  return missed && request.start - last.end <= EXPIRES_MS;
}

type Based = NonNullable<TracedRequest['base']>;

/** One session's requests, with what each owed to the one before. */
function chain(
  requests: Timed[],
  about: {
    session: number;
    parent: number | null;
    from: number;
    warm: boolean;
  },
  baseOf: (request: Timed, cached: number, first: boolean) => Based | null
): TracedRequest[] {
  let last: Timed | null = null;
  let epoch = 0;
  return requests.map((request): TracedRequest => {
    const cached = Math.min(request.cached ?? 0, request.context);
    const anew = last !== null && rewritten(last, request, cached);
    if (anew) epoch++;
    const first = last === null;
    const delay = last ? Math.max(0, request.start - last.end) : null;
    last = request;
    const carried = first && about.warm;
    return {
      session: about.session,
      parent: about.parent,
      at: request.start - about.from,
      delay,
      prompt: request.context,
      cached,
      epoch,
      base:
        (first || anew) && !carried && cached > 0
          ? baseOf(request, cached, first)
          : null,
      warm: carried ? cached : 0,
      output: request.output,
      reasoning: request.reasoning,
      service: request.end - request.start,
    };
  });
}

/** The last of a session's requests that began before an instant. */
function before(requests: TracedRequest[], at: number): TracedRequest | null {
  let low = 0;
  let high = requests.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (requests[middle]!.at < at) low = middle + 1;
    else high = middle;
  }
  return requests[low - 1] ?? null;
}

/** Numbers that stay the same over several stretches of one export. */
export class Numbering {
  private readonly families = new Map<string, number>();
  sessions = 0;
  family(key: string): string {
    const known = this.families.get(key) ?? this.families.size;
    this.families.set(key, known);
    return `f${known}`;
  }
}

export function traced(
  scope: Pick<Scope, 'lineage' | 'requests'>,
  [from, to]: readonly [number, number],
  numbering = new Numbering()
): {
  requests: TracedRequest[];
  /** What each of them was recorded as. */
  origins: Timed[];
  kept: Timed[];
  omitted: number;
} {
  const within: Request[] = [];
  const earlier = new Set<string>();
  for (const request of scope.requests) {
    if (request.turnTotal) continue;
    const at = request.start ?? request.end;
    if (at < from) earlier.add(request.session);
    else if (at < to) within.push(request);
  }
  const kept = within
    .filter(usable)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const sessions = groupBy(kept, ({ session }) => session);
  const numbers = new Map(
    [...sessions.keys()].map((key) => [key, numbering.sessions++])
  );
  const { lineage } = scope;
  const agents = new Map(
    [...numbers].map(([key, number]) => [lineage.agentOf(key), number])
  );
  const chains = new Map<number, TracedRequest[]>();
  for (const [key, group] of sessions) {
    const { parent, project } = lineage.of(key);
    const above = parent ? (agents.get(lineage.agentOf(parent)) ?? null) : null;
    const session = numbers.get(key)!;
    chains.set(
      session,
      chain(
        group,
        {
          session,
          parent: above === session ? null : above,
          from,
          warm: earlier.has(key),
        },
        (request, cached, first) => {
          const forked =
            first && above !== null
              ? before(chains.get(above) ?? [], request.start - from)
              : null;
          // A fork begins with most of what its parent had read by then.
          if (forked && cached >= forked.prompt / 2)
            return {
              stream: streamOf(forked),
              tokens: Math.min(cached, forked.prompt),
            };
          const family = [request.source, request.model, project].join('\n');
          return { stream: numbering.family(family), tokens: cached };
        }
      )
    );
  }
  const recorded = new Map<TracedRequest, Timed>();
  for (const [key, group] of sessions)
    chains
      .get(numbers.get(key)!)!
      .forEach((request, index) => recorded.set(request, group[index]!));
  const requests = [...chains.values()]
    .flat()
    .sort((a, b) => a.at - b.at || a.session - b.session);
  return {
    requests,
    origins: requests.map((request) => recorded.get(request)!),
    kept,
    omitted: within.length - kept.length,
  };
}
