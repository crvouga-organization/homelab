import { streamOf, type TracedRequest } from './trace';

/** Prompts made up as a test runs. Each stream is an endless text of its
 * own; a prompt is its beginning, after what it shares with another. So the
 * prefixes two prompts have in common are as long as the recorded ones, and
 * nothing of a recorded prompt is in them. */

/** Words that most tokenizers take as one token each with their space. */
const WORDS =
  'time year people way day man thing woman life child world school state family student group country problem hand part place case week company system program question work government number night point home water room mother area money story fact month lot right study book eye job word business issue side kind head house service friend father power hour game line end member law car city community name'.split(
    ' '
  );

/** A number for a stream's name. */
function seedOf(stream: string): number {
  let seed = 0x811c9dc5;
  for (const letter of stream)
    seed = Math.imul(seed ^ letter.charCodeAt(0), 0x01000193);
  return seed >>> 0;
}

/** Words `from` up to `to` of a stream: the same ones every time. */
export function streamWords(
  stream: string,
  from: number,
  to: number
): string[] {
  const seed = seedOf(stream);
  const words = new Array<string>(Math.max(0, to - from));
  for (let index = from; index < to; index++) {
    const state = (seed + Math.imul(index + 1, 0x6d2b79f5)) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    words[index - from] =
      WORDS[((mixed ^ (mixed >>> 14)) >>> 0) % WORDS.length]!;
  }
  return words;
}

export type Prompted = Pick<
  TracedRequest,
  'session' | 'epoch' | 'base' | 'prompt'
>;

/** Makes the prompts of one test. */
export class Prompts {
  private readonly bases = new Map<string, TracedRequest['base']>();

  constructor(
    requests: readonly Prompted[],
    /** How many words make a token of the model under test. */
    private readonly wordsPerToken = 1
  ) {
    for (const request of requests) {
      const stream = streamOf(request);
      if (!this.bases.has(stream)) this.bases.set(stream, request.base);
    }
  }

  private words(stream: string, tokens: number): string[] {
    const base = this.bases.get(stream);
    const shared = base ? Math.min(base.tokens, tokens) : 0;
    const count = (tokens: number) => Math.round(tokens * this.wordsPerToken);
    const own = streamWords(stream, count(shared), count(tokens));
    return base ? this.words(base.stream, shared).concat(own) : own;
  }

  /** The first tokens of a request's prompt, or all of it. */
  of(request: Prompted, tokens = request.prompt): string {
    return this.words(streamOf(request), tokens).join(' ');
  }
}
