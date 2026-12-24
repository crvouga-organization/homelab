import { join, resolve } from 'node:path';
import { FleetUsageError } from '../errors';
import type { HubRequest } from '../monitoring/enroll';
import type { Platform } from '../platform/types';
import type { Runner } from '../types';
import type { EvaluationServices } from '../workload/evaluation';
import { parseWindow } from '../workload/load';
import type { RunnerServices } from '../workload/runner';
import { WorkloadStore } from '../workload/store';
import type { Transport } from '../workload/transport';
import type { CommandOutcome } from './contracts';
import type { Release } from './fleet-sync-schedule';

/** What the parts of `homelab workload` have in common. */
export interface WorkloadOptions {
  discover?: boolean;
  ingest?: boolean;
  capacity?: boolean;
  hybrid?: boolean;
  doctor?: boolean;
  /** `true` for a flag given without its value. */
  export?: string | true;
  benchmark?: string | true;
  schedule?: string | true;
  evaluate?: string | true;
  sweep?: boolean;
  recorded?: boolean;
  source?: string;
  publish?: string;
  /** `true` for the settings file in the profiler's directory. */
  refresh?: string | true;
  engine?: string;
  kv?: string;
  replicas?: string;
  minutes?: string;
  tasks?: string;
  node?: string[];
  window?: string;
  until?: string;
  out?: string;
  assumptions?: string[];
  anonymous?: boolean;
  retainDays?: string;
  profile?: string;
  model?: string;
  concurrency?: string;
  rate?: string;
  requests?: string;
  context?: string;
  hardware?: string;
  precision?: string;
  allowExternal?: boolean;
  apply?: boolean;
  yes?: boolean;
}

export interface WorkloadServices {
  /** The profiler's directory on this machine. */
  root: string;
  machines: string[];
  now: () => Date;
  transport: () => Promise<Transport>;
  hub: () => Promise<HubRequest>;
  run: Runner;
  benchmark: RunnerServices;
  tools: () => Promise<EvaluationServices['tools']>;
  key: string | undefined;
  platform: Platform;
  release: Release;
  project: string | null;
}

export const DEFAULT_WINDOW = '30d';

export const outcome = (
  ok: boolean,
  data: Record<string, unknown>,
  text: string
): CommandOutcome => ({
  exitCode: ok ? 0 : 1,
  data: { version: 1, command: 'workload', ok, ...data },
  text,
});

export function whole(
  value: string | undefined,
  flag: string,
  fallback?: number
): number {
  if (value === undefined && fallback !== undefined) return fallback;
  if (!value || !/^[1-9]\d{0,8}$/.test(value))
    throw new FleetUsageError(`--${flag} takes a whole number above 0.`);
  return Number(value);
}

const openStore = ({ root }: WorkloadServices): WorkloadStore =>
  new WorkloadStore(join(root, 'workload.db'));

/** Runs with the store open, and closes it whatever happens. */
export async function withStore<T>(
  services: WorkloadServices,
  use: (store: WorkloadStore) => T | Promise<T>
): Promise<T> {
  const store = openStore(services);
  try {
    return await use(store);
  } finally {
    store.close();
  }
}

export function windowOption(options: WorkloadOptions): string {
  const window = options.window ?? DEFAULT_WINDOW;
  parseWindow(window);
  return window;
}

export const directoryOf = (
  options: WorkloadOptions,
  { root }: WorkloadServices,
  window: string
): string => resolve(options.out ?? join(root, 'reports', window));
