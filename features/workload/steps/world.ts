import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Assumptions } from '../../../src/workload/assumptions';
import type { BenchmarkRun } from '../../../src/workload/runner';
import type { Benchmark } from '../../../src/workload/benchmark';
import type { CommandOutcome } from '../../../src/cli/contracts';
import type { MachineIngest } from '../../../src/workload/ingest';
import type { Report } from '../../../src/workload/report';
import { WorkloadStore } from '../../../src/workload/store';
import { Commands } from '../../support/commands';
import { World, steps } from '../../support/gherkin';

/** Every scenario plays on this day, and its window ends with it. */
export const DAY = Date.parse('2026-01-10T00:00:00Z');
export const DAY_MS = 86_400_000;

/** `10:00`, `10:00:05` or `10:00:05.250` on the day of the scenario, or
 * with a date before it. */
export function instant(text: string): number {
  if (/^\d{4}-/.test(text)) return Date.parse(text);
  const [hours = '0', minutes = '0', seconds = '0'] = text.split(':');
  return (
    DAY +
    (Number(hours) * 3600 + Number(minutes) * 60) * 1000 +
    Math.round(Number(seconds) * 1000)
  );
}

export class WorkloadWorld extends World {
  readonly root = mkdtempSync(join(tmpdir(), 'homelab-workload-'));
  readonly commands = new Commands();
  now = new Date(DAY + DAY_MS);
  /** Lines a machine's collector gets out before the connection is cut. */
  readonly cutAfter = new Map<string, number>();
  /** What the last ingestion sent, by machine. */
  readonly received = new Map<string, string[]>();
  results: MachineIngest[] = [];
  report?: Report;
  reports: string[] = [];
  assumptions?: Partial<Assumptions>;
  benchmark?: Benchmark | null;
  run?: BenchmarkRun;
  outcome?: CommandOutcome;
  failure?: string;
  dumps: string[] = [];
  private opened?: WorkloadStore;

  constructor() {
    super();
    this.defer(() => rmSync(this.root, { recursive: true, force: true }));
    this.defer(() => this.close());
  }
  /** The home directory of a machine. */
  home(machine: string): string {
    return join(this.root, 'homes', machine);
  }
  get store(): WorkloadStore {
    this.opened ??= new WorkloadStore(join(this.root, 'data/workload.db'));
    return this.opened;
  }
  close(): void {
    this.opened?.close();
    delete this.opened;
  }
}

export const workload = steps<WorkloadWorld>();
