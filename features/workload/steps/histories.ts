import { Database } from 'bun:sqlite';
import { expect } from 'bun:test';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { collect } from '../../../src/workload/collect/entry';
import { ingestMachine } from '../../../src/workload/ingest';
import type { Transport } from '../../../src/workload/transport';
import type { DataTable } from '../../support/gherkin';
import { DAY, workload, type WorkloadWorld } from './world';

/** Histories as the clients write them, and their ingestion. */
const { Given, When, Then } = workload;

function put(
  world: WorkloadWorld,
  machine: string,
  path: string,
  text: string
) {
  const file = join(world.home(machine), path);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${text}\n`);
}

Given(
  'the file {string} on {string}:',
  (world, path: string, machine: string, text: string) => {
    put(world, machine, path, text);
  }
);
Given(
  '{string} gains these lines on {string}:',
  (world, path: string, machine: string, text: string) => {
    expect(existsSync(join(world.home(machine), path))).toBe(true);
    put(world, machine, path, text);
  }
);
Given(
  '{string} on {string} is replaced by:',
  (world, path: string, machine: string, text: string) => {
    writeFileSync(join(world.home(machine), path), `${text}\n`);
  }
);

/** T3 Code's tables, as far as the profiler asks for them. */
const T3: Record<string, string[]> = {
  orchestration_v2_projection_threads: ['thread_id', 'payload_json'],
  orchestration_v2_projection_provider_threads: [
    'provider_thread_id',
    'thread_id',
    'driver',
    'updated_at',
    'payload_json',
  ],
  orchestration_v2_projection_runs: ['run_id', 'thread_id', 'payload_json'],
  orchestration_v2_projection_checkpoints: [
    'run_id',
    'thread_id',
    'captured_at',
    'payload_json',
  ],
  orchestration_v2_projection_turn_items: [
    'turn_item_id',
    'provider_thread_id',
    'thread_id',
    'type',
    'status',
    'updated_at',
    'payload_json',
  ],
  projection_projects: ['project_id', 'workspace_root'],
  effect_sql_migrations: ['migration_id'],
};

function t3(world: WorkloadWorld, machine: string): Database {
  const file = join(world.home(machine), '.t3/userdata/statev2.sqlite');
  mkdirSync(dirname(file), { recursive: true });
  const fresh = !existsSync(file);
  const db = new Database(file, { create: true });
  if (fresh)
    for (const [table, columns] of Object.entries(T3))
      db.exec(`CREATE TABLE ${table} (${columns.join(', ')})`);
  return db;
}

Given(
  'T3 Code on {string} has these rows in {string}:',
  (world, machine: string, table: string, rows: DataTable) => {
    const db = t3(world, machine);
    for (const row of rows.hashes()) {
      const names = Object.keys(row);
      db.query(
        `INSERT INTO ${table} (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`
      ).run(...Object.values(row));
    }
    db.close();
  }
);
Given(
  'T3 Code on {string} renamed the column {string} of {string}',
  (world, machine: string, column: string, table: string) => {
    const db = t3(world, machine);
    db.exec(`ALTER TABLE ${table} RENAME COLUMN ${column} TO renamed`);
    db.close();
  }
);

/** The collector itself, in this process: nothing is started or reached. */
export const inProcess = (world: WorkloadWorld): Transport =>
  async function* (request) {
    const lines: string[] = [];
    if (!existsSync(world.home(request.machine)))
      throw new Error('WORKLOAD_COLLECTOR_FAILED');
    collect(request, {
      home: world.home(request.machine),
      send: (message) => lines.push(JSON.stringify(message)),
      run: () => null,
      sysstat: join(world.home(request.machine), 'sysstat'),
    });
    world.received.set(request.machine, lines);
    yield* lines.slice(0, world.cutAfter.get(request.machine) ?? lines.length);
  };

export async function ingest(world: WorkloadWorld, machine: string) {
  const result = await ingestMachine(machine, {
    store: world.store,
    transport: inProcess(world),
    now: world.now,
    retainDays: 730,
  });
  world.results.push(result);
  world.dumps.push(JSON.stringify(world.store.dump()));
}

When('{string} is ingested', ingest);
Given('{string} was ingested', ingest);
Given(
  'the connection to {string} breaks after {int} messages',
  (world, machine: string, count: number) => {
    world.cutAfter.set(machine, count);
  }
);
Given('the connection to {string} holds again', (world, machine: string) => {
  world.cutAfter.delete(machine);
});
When(
  '{string} is ingested again, cut off after every number of messages in turn',
  async (world, machine: string) => {
    const whole = world.received.get(machine)!.length;
    for (let count = 1; count < whole; count++) {
      const other = new Map([[machine, count]]);
      world.store.db.exec(
        'DELETE FROM cursor; DELETE FROM request; DELETE FROM tool; DELETE FROM session'
      );
      world.cutAfter.set(machine, other.get(machine)!);
      await ingest(world, machine);
      world.cutAfter.delete(machine);
      await ingest(world, machine);
      expect(world.dumps.at(-1)).toBe(world.dumps[0]!);
    }
  }
);

Then('the store is the same as after the first time', (world) => {
  expect(world.dumps.length).toBeGreaterThan(1);
  expect(world.dumps.at(-1)).toBe(world.dumps[0]!);
});
Then('nothing but cursors and sources was read again', (world) => {
  expect(world.results.at(-1)!.facts).toBe(0);
});
Then('the ingestion fails with {string}', (world, code: string) => {
  expect(world.results.at(-1)).toMatchObject({ ok: false, code });
});
Then('the ingestion succeeds', (world) => {
  expect(world.results.at(-1)).toMatchObject({ ok: true, refused: 0 });
});
Then(
  'the source {string} is {string}, because {string}',
  (world, source: string, status: string, reason: string) => {
    expect(
      world.results.at(-1)!.sources.find((entry) => entry.source === source)
    ).toMatchObject({ status, reason });
  }
);
Then(
  '{int} line(s) of {string} is/are malformed',
  (world, count: number, source: string) => {
    expect(
      world.results.at(-1)!.sources.find((entry) => entry.source === source)
        ?.malformed
    ).toBe(count);
  }
);
Then(
  'neither what was sent nor the store contains:',
  (world, words: DataTable) => {
    const sent = [...world.received.values()].flat();
    // The path of a file is needed to find it again: it is kept in the cursor,
    // on this machine only.
    const facts = sent
      .filter((line) => !line.startsWith('{"cursor"'))
      .join('\n');
    world.close();
    const kept = JSON.stringify(world.store.dump());
    for (const word of words.list()) {
      expect(facts).not.toContain(word);
      expect(kept).not.toContain(word);
    }
  }
);
Then('the histories of {string} are unchanged', (world, machine: string) => {
  const file = join(world.home(machine), '.claude/projects/p/one.jsonl');
  expect(readFileSync(file, 'utf8')).toContain('"type":"assistant"');
});

/** Milliseconds from the start of the scenario's day. */
const shown = (name: string, value: unknown): string => {
  if (value === null) return '-';
  if (/^(start|end|first|at|until|requested|started|ended)$/.test(name))
    return new Date(Number(value))
      .toISOString()
      .slice(11, 23)
      .replace('.000', '');
  return String(value);
};
Then(
  'the store holds these {word}s:',
  (world, kind: string, expected: DataTable) => {
    const [header = []] = expected.raw();
    const rows = world.store.all<Record<string, unknown>>(
      `SELECT * FROM "${kind}" ORDER BY key`
    );
    expect(
      rows.map((row) => header.map((name) => shown(name, row[name])))
    ).toEqual(expected.rows());
  }
);
Then(
  'the store holds {int} {word}(s)',
  (world, count: number, kind: string) => {
    expect(
      world.store.all(`SELECT key FROM "${kind.replace(/s$/, '')}"`)
    ).toHaveLength(count);
  }
);

export { DAY };
