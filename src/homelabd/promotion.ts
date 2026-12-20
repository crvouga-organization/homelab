/**
 * Whether this worker may apply a release now. Canary workers apply the
 * newest release as soon as they see it. Every other worker waits until each
 * canary has reported that very release converged and healthy in the bucket
 * for the whole soak period. A canary that reports it failed holds the rest
 * of the fleet on the release it already runs. Pure: the caller reads the
 * reports and the clock.
 */
import { staleVerification, type WorkerPullStatus } from '../pull/types';

export interface PromotionInput {
  /** This worker. */
  node: string;
  /** The commit of the release under consideration. */
  revision: string;
  /** The workers that take a release first. Empty: every worker is one. */
  canaries: readonly string[];
  /** How long every canary must have been healthy on the release. */
  soakMs: number;
  /** What each canary last reported; null where it has reported nothing. */
  reports: ReadonlyMap<string, WorkerPullStatus | null>;
  now: Date;
}

export type Promotion =
  | { action: 'apply'; reason: 'no-canaries' | 'canary' | 'promoted' }
  | { action: 'wait'; reason: 'canary-pending'; canaries: string[] }
  | { action: 'wait'; reason: 'soaking'; until: string }
  | { action: 'hold'; reason: 'canary-failed'; canaries: string[] };

type Standing = 'failed' | 'pending' | { soakedAt: number };

/** Where one canary stands on the release. */
function standing(
  report: WorkerPullStatus | null | undefined,
  input: PromotionInput
): Standing {
  if (!report || report.revision !== input.revision) return 'pending';
  if (
    report.status === 'failed' ||
    (report.status === 'converged' && !report.ok)
  )
    return 'failed';
  if (
    report.status !== 'converged' ||
    staleVerification(report.verifiedAt, input.now)
  )
    return 'pending';
  const since = Date.parse(report.convergedAt ?? report.verifiedAt);
  return { soakedAt: since + input.soakMs };
}

export function promotion(input: PromotionInput): Promotion {
  if (input.canaries.length === 0)
    return { action: 'apply', reason: 'no-canaries' };
  if (input.canaries.includes(input.node))
    return { action: 'apply', reason: 'canary' };
  const states = input.canaries.map(
    (canary) => [canary, standing(input.reports.get(canary), input)] as const
  );
  const failed = states.filter(([, s]) => s === 'failed').map(([c]) => c);
  if (failed.length > 0)
    return { action: 'hold', reason: 'canary-failed', canaries: failed };
  const pending = states.filter(([, s]) => s === 'pending').map(([c]) => c);
  if (pending.length > 0)
    return { action: 'wait', reason: 'canary-pending', canaries: pending };
  const ready = Math.max(
    ...states.map(([, s]) => (typeof s === 'object' ? s.soakedAt : 0))
  );
  return ready > input.now.getTime()
    ? {
        action: 'wait',
        reason: 'soaking',
        until: new Date(ready).toISOString(),
      }
    : { action: 'apply', reason: 'promoted' };
}
