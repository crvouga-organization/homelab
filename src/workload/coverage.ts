import { inferring, tokensOf, type Scope } from './load';
import { groupBy, share, sum, table, type Cell, type Table } from './metrics';
import { sourceStatus, SOURCES, type SourceStatus } from './schema';

/** What the report could see, and what no source holds. */

/** What would have to be recorded for the rest to be measured. */
export const GAPS: readonly (readonly [
  what: string,
  why: string,
  remedy: string,
])[] = [
  [
    'Prompt processing speed',
    'No client records the first token and the uncached tokens of one request.',
    'Record the time to the first token in the clients, or send them through a gateway that does.',
  ],
  [
    'Queueing at the provider',
    'Providers do not report it.',
    'Measure it on the local endpoint: vLLM and llama.cpp export their queue.',
  ],
  [
    'Start of Codex and older Claude requests',
    'Their histories record when a reply was complete, so the start is taken from the input before it.',
    'Codex: a start on its token count events.',
  ],
  [
    'Start of some Antigravity requests',
    'Its cache holds ends only. Starts come from T3 Code’s tool items, which not every request has.',
    'A start in T3 Code’s cached conversation usage.',
  ],
  [
    'Time of long Antigravity tool calls',
    'Their end is when T3 Code last wrote the item, which it repeats when a paused conversation goes on. An end more than 2 minutes after the start counts as unknown.',
    'An end on T3 Code’s Antigravity tool items.',
  ],
  [
    'Tokens of single Grok requests',
    'Its history adds up whole turns.',
    'Usage on each streamed request.',
  ],
  [
    'What was paid',
    'Subscriptions are in no history.',
    'Set subscriptions, or monthlySubscriptionUsd, in the assumptions.',
  ],
];

const GPU: Cell[] = [
  'GPU telemetry',
  'Beszel has no sample of a GPU in this window.',
  'Beszel reads one once the machine that has it runs its agent.',
];

const PRESSURE: Cell[] = [
  'Pressure of macOS machines',
  'macOS keeps no pressure stall information.',
  'Nothing: their disk throughput is measured.',
];

const HOURLY = 3_600_000;

/** What is missing, and what was missing until a machine could give it. */
function gaps(scope: Scope): Cell[][] {
  const [found] = scope.store.all<{ gpu: number; macos: number }>(
    "SELECT (SELECT count(*) FROM sample WHERE gpu IS NOT NULL AND at>? AND at<=?) AS gpu, (SELECT count(*) FROM source WHERE json_extract(body,'$.source')='sysstat' AND json_extract(body,'$.reason')='WORKLOAD_SOURCE_NOT_ON_MACOS') AS macos",
    scope.window.from,
    scope.window.to
  );
  return [
    ...GAPS.map((gap) => [...gap]),
    ...(found!.gpu ? [] : [[...GPU]]),
    ...(found!.macos ? [[...PRESSURE]] : []),
  ];
}

function statuses(scope: Scope): Cell[][] {
  return scope.store
    .all<{ machine: string; body: string }>(
      'SELECT machine, body FROM source ORDER BY machine, source'
    )
    .map(({ machine, body }) => {
      const status: SourceStatus = sourceStatus.parse(JSON.parse(body));
      return [
        machine,
        status.source,
        status.status,
        status.format ?? status.reason,
        status.files,
        status.bytes,
        status.malformed,
      ];
    });
}

/** How much of what T3 once counted is still in the histories. Providers
 * delete old transcripts; T3's daily totals outlive them. */
function retained(scope: Scope): Cell[][] {
  const day = (at: number) => new Date(at).toISOString().slice(0, 10);
  const counted = scope.store.all<{
    source: string;
    day: string;
    tokens: number;
  }>(
    'SELECT source, day, sum(input+output) AS tokens FROM daily WHERE day>=? AND day<? GROUP BY 1,2 ORDER BY 1,2',
    day(scope.window.from),
    day(scope.window.to)
  );
  return [...groupBy(counted, ({ source }) => source)].map(([source, days]) => {
    const names = new Set(days.map((entry) => entry.day));
    const found = sum(
      scope.requests.flatMap((request) =>
        request.source === source && names.has(day(request.end))
          ? [tokensOf(request)]
          : []
      )
    );
    const all = sum(days.map(({ tokens }) => tokens));
    return [
      source,
      days[0]!.day,
      days.at(-1)!.day,
      all,
      found,
      share(found, all),
    ];
  });
}

function timing(scope: Scope): Cell[][] {
  return SOURCES.flatMap((source): Cell[][] => {
    const calls = scope.requests.filter((request) => request.source === source);
    if (!calls.length) return [];
    const single = calls.filter(({ turnTotal }) => !turnTotal);
    const of = (test: (call: (typeof calls)[number]) => boolean) =>
      share(single.filter(test).length, single.length);
    return [
      [
        source,
        single.length,
        of((call) => call.observed),
        of((call) => !call.observed && inferring(call) !== null),
        of((call) => call.start === null),
        of((call) => call.start !== null && inferring(call) === null),
        of(({ context }) => context !== null),
        of(({ reasoning }) => reasoning !== null),
        new Date(calls[0]!.end).toISOString().slice(0, 10),
      ],
    ];
  });
}

/** The machines whose last ingestion did not finish. */
export function failedRuns(scope: Scope): string[] {
  return scope.store
    .all<{ machine: string; status: string }>(
      'SELECT machine, status FROM run r WHERE id=(SELECT max(id) FROM run WHERE machine=r.machine AND started<=?) ORDER BY machine',
      scope.window.to + HOURLY
    )
    .filter(({ status }) => status !== 'ok')
    .map(({ machine, status }) => `${machine}: ${status}`);
}

export function coverage(scope: Scope): Table[] {
  const common = { window: scope.window.label, basis: 'measured' as const };
  return [
    table({
      ...common,
      id: 'coverage_sources',
      title: 'Sources of each machine at the last ingestion',
      sources: [...SOURCES],
      columns: [
        'Machine',
        'Source',
        'Status',
        'Format or reason',
        'Files',
        'Bytes',
        'Malformed lines',
      ],
      rows: statuses(scope),
    }),
    table({
      ...common,
      id: 'coverage_requests',
      title: 'What each source says of a request',
      sources: [...SOURCES],
      columns: [
        'Source',
        'Requests',
        'Start observed',
        'Start derived',
        'Start unknown',
        'Start implausible',
        'Context known',
        'Reasoning known',
        'First seen',
      ],
      rows: timing(scope),
      note: 'Implausible: derived, and more than 10 minutes before the end. Left out of concurrency, kept in tokens.',
    }),
    table({
      ...common,
      id: 'coverage_retention',
      title: 'Tokens still in the histories against T3 Code’s daily counts',
      sources: ['t3'],
      columns: ['Source', 'From', 'To', 'Counted by T3 Code', 'Found', 'Share'],
      rows: retained(scope),
      note: 'Below 1: transcripts were deleted before they were ingested. Above 1: sessions T3 Code does not scan.',
    }),
    table({
      ...common,
      id: 'coverage_gaps',
      title: 'What no source records',
      sources: [],
      columns: ['Missing', 'Why', 'What would measure it'],
      rows: gaps(scope),
    }),
  ];
}
