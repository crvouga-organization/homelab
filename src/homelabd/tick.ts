/**
 * One pass of homelabd on a worker: look for the newest release, decide
 * whether the canaries have cleared it for this worker, and put its revision
 * on disk. Applying a revision is the pull agent's job today
 * (`src/pull/reconcile.ts`); this pass only makes the release available and
 * says why it did or did not.
 */
import type { Runner } from '../types';
import type { WorkerPullStatus } from '../pull/types';
import { fetchRevision, latestVersion, type Fetched } from './releases';
import { promotion, type Promotion } from './promotion';

export interface TickInput {
  node: string;
  /** `owner/name` of the repository the releases are published in. */
  repository: string;
  /** The fleet directory: revisions live under `<root>/revisions`. */
  root: string;
  canaries: readonly string[];
  soakMs: number;
  run: Runner;
  /** A report-only pass needs only the attested release manifest. */
  dependencies?: boolean;
  /** Run one command for the release download; true when it exits 0. */
  runSync?: (command: string[], cwd: string) => boolean;
  /** What a worker last reported, or null. */
  readReport: (node: string) => Promise<WorkerPullStatus | null>;
  /** The commit each installed release version was built from. */
  installed?: ReadonlyMap<string, string>;
  now?: () => Date;
}

export type TickOutcome =
  | { action: 'no-release' }
  | { action: 'waiting'; version: string; promotion: Promotion }
  | { action: 'held'; version: string; promotion: Promotion }
  | { action: 'ready'; version: string; revision: string; downloaded: boolean }
  | { action: 'failed'; version: string; code: string };

export async function tick(input: TickInput): Promise<TickOutcome> {
  const version = await latestVersion(input.repository, input.run);
  if (version === null) return { action: 'no-release' };
  const fetched = fetchOnce(input, version);
  if (!fetched.ok) return { action: 'failed', version, code: fetched.code };
  const reports = new Map<string, WorkerPullStatus | null>();
  for (const canary of input.canaries)
    reports.set(canary, await input.readReport(canary).catch(() => null));
  const decision = promotion({
    node: input.node,
    revision: fetched.revision,
    canaries: input.canaries,
    soakMs: input.soakMs,
    reports,
    now: (input.now ?? (() => new Date()))(),
  });
  if (decision.action === 'hold')
    return { action: 'held', version, promotion: decision };
  if (decision.action === 'wait')
    return { action: 'waiting', version, promotion: decision };
  return {
    action: 'ready',
    version,
    revision: fetched.revision,
    downloaded: fetched.downloaded,
  };
}

function fetchOnce(input: TickInput, version: string): Fetched {
  return fetchRevision({
    root: input.root,
    repository: input.repository,
    version,
    dependencies: input.dependencies !== false,
    ...(input.installed ? { known: input.installed } : {}),
    ...(input.runSync ? { run: input.runSync } : {}),
  });
}
