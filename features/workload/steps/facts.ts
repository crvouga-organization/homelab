import { expect } from 'bun:test';
import {
  loadAssumptions,
  type Assumptions,
} from '../../../src/workload/assumptions';
import type { Metric, Table } from '../../../src/workload/metrics';
import { anonymous, buildReport } from '../../../src/workload/report';
import { coverageMarkdown, csv, markdown } from '../../../src/workload/render';
import { fact, type Fact } from '../../../src/workload/schema';
import type { DataTable } from '../../support/gherkin';
import { DAY, DAY_MS, instant, workload, type WorkloadWorld } from './world';

/** Facts as they stand in the store, and the report made from them. */
const { Given, When, Then } = workload;

const REQUEST = {
  source: 'claude',
  model: 'a-model',
  effort: null,
  start: null,
  startBasis: 'observed',
  first: null,
  calls: 1,
  uncached: null,
  cached: null,
  cacheWrite: null,
  output: null,
  reasoning: null,
  context: null,
  cost: null,
};
const DEFAULTS: Record<string, Record<string, unknown>> = {
  request: REQUEST,
  session: {
    source: 'claude',
    started: DAY,
    ended: DAY,
    project: 'a-project',
    parent: null,
    parentTool: null,
    subagent: false,
    version: null,
  },
  tool: {
    source: 'claude',
    name: 'Bash',
    category: 'shell',
    startBasis: 'observed',
    end: null,
    failed: false,
    added: null,
    removed: null,
  },
  touch: { at: DAY + 1, package: '0'.repeat(16), changed: true },
  compaction: { source: 'claude', before: null, after: null, duration: null },
  fault: {
    session: null,
    source: 'claude',
    fault: 'rate_limit',
    retry: false,
    until: null,
  },
  turn: {
    source: 't3',
    started: null,
    ended: null,
    status: 'completed',
    model: null,
  },
  thread: {
    updated: DAY,
    created: DAY,
    project: null,
    parent: null,
    relation: null,
    createdBy: 'user',
  },
  link: {},
  pull: {
    synced: DAY,
    state: 'merged',
    created: null,
    merged: null,
    closed: null,
    added: null,
    removed: null,
    files: null,
    checks: 'passing',
  },
  pullLink: {},
  sample: {
    machine: 'worker-one',
    source: 'beszel',
    span: 60,
    ...Object.fromEntries(
      [
        'cpu',
        'memory',
        'swap',
        'disk',
        'read',
        'write',
        'sent',
        'received',
        'temperature',
        'load',
        'cpuPressure',
        'memoryPressure',
        'ioPressure',
        'gpu',
        'gpuMemory',
        'gpuPower',
      ].map((name) => [name, null])
    ),
  },
  rate: {
    fetched: DAY,
    cached: 0,
    cacheWrite: 0,
    tier: null,
    tierInput: null,
    tierOutput: null,
    tierCached: null,
    tierCacheWrite: null,
  },
  daily: { source: 'claude', read: DAY, cost: 0 },
  limit: {
    source: 'codex',
    account: '0'.repeat(16),
    at: DAY,
    share: 0,
    windowMinutes: 10080,
    resets: null,
  },
};

function value(text: string): unknown {
  if (text === '-' || text === '') return null;
  if (text === 'yes' || text === 'no') return text === 'yes';
  if (/^\d\d:\d\d/.test(text) || /^\d{4}-\d\d-\d\dT/.test(text))
    return instant(text);
  return /^\d+(\.\d+)?$/.test(text) ? Number(text) : text;
}

function parse(kind: string, rows: DataTable): Fact[] {
  return rows.hashes().map((row, index) =>
    fact.parse({
      kind,
      key: `${kind}-${index}`,
      ...DEFAULTS[kind],
      ...Object.fromEntries(
        Object.entries(row).map(([name, text]) => [name, value(text)])
      ),
    })
  );
}

function record(world: WorkloadWorld, facts: Fact[], machine = 'worker-one') {
  for (const entry of facts) world.store.put(entry, machine);
}

Given('these {word} facts:', (world, kind: string, rows: DataTable) => {
  record(world, parse(kind, rows));
});
Given(
  'these {word} facts of {string}:',
  (world, kind: string, machine: string, rows: DataTable) => {
    record(world, parse(kind, rows), machine);
  }
);
Given(
  'an ingestion that ended at {string} with {string}',
  (world, at: string, status: string) => {
    const run = world.store.startRun('worker-one', instant(at));
    world.store.endRun(run, status, 1);
  }
);
Given('these assumptions:', (world, text: string) => {
  world.assumptions = JSON.parse(text) as Partial<Assumptions>;
});

export const assumptionsOf = (world: WorkloadWorld) => ({
  ...loadAssumptions(),
  ...world.assumptions,
});

function make(world: WorkloadWorld, window: string, compare = false) {
  world.report = buildReport(world.store, {
    window,
    until: DAY + DAY_MS,
    assumptions: assumptionsOf(world),
    compare,
  });
  world.reports.push(
    [
      JSON.stringify(world.report),
      markdown(world.report),
      ...Object.values(csv(world.report)),
    ].join('\n')
  );
}
When('the last {string} are reported', (world, window: string) => {
  make(world, window);
});
When(
  'the last {string} are reported twice, beside the other windows',
  (world, window: string) => {
    make(world, window, true);
    world.close();
    make(world, window, true);
  }
);
When('the last {string} are reported anonymously', (world, window: string) => {
  make(world, window, true);
  world.report = anonymous(world.report!);
});

export function metricOf(world: WorkloadWorld, id: string): Metric {
  const found = world
    .report!.sections.flatMap(({ metrics }) => metrics)
    .find((metric) => metric.id === id);
  if (!found) throw new Error(`The report has no metric ${id}`);
  return found;
}
export function tableOf(world: WorkloadWorld, id: string): Table {
  const found = world
    .report!.sections.flatMap(({ tables }) => tables)
    .find((entry) => entry.id === id);
  if (!found) throw new Error(`The report has no table ${id}`);
  return found;
}

Then('these metrics are reported:', (world, expected: DataTable) => {
  for (const row of expected.hashes()) {
    const metric = metricOf(world, row['metric']!);
    for (const [figure, text] of Object.entries(row)) {
      if (figure === 'metric' || text === '') continue;
      const found =
        figure in metric
          ? metric[figure as 'value']
          : metric.summary?.[figure as 'mean'];
      if (/^-?\d/.test(text)) expect(found).toBeCloseTo(Number(text), 3);
      else expect(String(found)).toBe(text);
    }
  }
});
Then(
  'the metric {string} was seen {int} times',
  (world, id: string, count: number) => {
    const found = world
      .report!.sections.flatMap(({ metrics }) => metrics)
      .find((metric) => metric.id === id);
    expect(found?.summary?.count).toBe(count);
  }
);
Then('the metric {string} is unavailable', (world, id: string) => {
  expect(metricOf(world, id)).toMatchObject({
    basis: 'unavailable',
    value: null,
    summary: null,
  });
});
Then('the table {string} has:', (world, id: string, expected: DataTable) => {
  const { columns, rows } = tableOf(world, id);
  const [header = []] = expected.raw();
  const at = header.map((label) => {
    const index = columns.findIndex((column) => column.label === label);
    if (index < 0) throw new Error(`${id} has no column ${label}`);
    return index;
  });
  const found = rows.map((row) => at.map((index) => row[index]));
  const wanted = expected.rows();
  for (const row of wanted)
    expect(
      found.some((cells) =>
        cells.every((cell, index) => {
          const text = row[index]!;
          if (text === '-') return cell === null;
          return typeof cell === 'number'
            ? Math.abs(cell - Number(text)) < 0.001
            : String(cell) === text;
        })
      ) || { missing: row, found }
    ).toBe(true);
});
Then('the table {string} is empty', (world, id: string) => {
  expect(tableOf(world, id).rows).toEqual([]);
});
Then('both reports are the same to the byte', (world) => {
  expect(world.reports).toHaveLength(2);
  expect(world.reports[1]).toBe(world.reports[0]!);
});
Then('the report says {string}', (world, text: string) => {
  expect(markdown(world.report!)).toContain(text);
});
Then('the coverage report says {string}', (world, text: string) => {
  expect(coverageMarkdown(world.report!)).toContain(text);
});
Then(
  'the report names neither {string} nor {string}',
  (world, a: string, b: string) => {
    const text = [
      JSON.stringify(world.report),
      markdown(world.report!),
      ...Object.values(csv(world.report!)),
    ].join('\n');
    expect(text).not.toContain(a);
    expect(text).not.toContain(b);
  }
);
Then('every metric has a unit, a window and a basis', (world) => {
  const metrics = [
    ...world.report!.sections.flatMap(({ metrics }) => metrics),
    ...world.report!.comparison.flatMap(({ metrics }) => metrics),
  ];
  expect(metrics.length).toBeGreaterThan(100);
  for (const metric of metrics) {
    expect(metric.unit).not.toBe('');
    expect(metric.window).not.toBe('');
    expect(['measured', 'derived', 'estimated', 'unavailable']).toContain(
      metric.basis
    );
    if (metric.basis === 'unavailable')
      expect([metric.value, metric.summary]).toEqual([null, null]);
  }
});
Then('the CSV file {string} is:', (world, name: string, text: string) => {
  expect(csv(world.report!)[name]!.trimEnd()).toBe(text);
});
