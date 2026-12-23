import type { Assumptions } from './assumptions';
import { table, type Cell, type Table } from './metrics';

/** The share of a sample with the bounds the whole likely lies in: Wilson's
 * interval at 95%, which holds for few samples too. */
export function wilson(
  part: number,
  whole: number
): [low: number, share: number, high: number] {
  const z = 1.96;
  const share = part / whole;
  const scale = 1 + (z * z) / whole;
  const middle = (share + (z * z) / (2 * whole)) / scale;
  const half =
    (z / scale) *
    Math.sqrt((share * (1 - share)) / whole + (z * z) / (4 * whole * whole));
  return [Math.max(0, middle - half), share, Math.min(1, middle + half)];
}

export function qualityTable(assumptions: Assumptions, window: string): Table {
  return table({
    id: 'model_quality',
    title: 'Engineering tasks each model resolved',
    window,
    basis: assumptions.evaluations.length ? 'measured' : 'unavailable',
    sources: ['homelab workload --evaluate'],
    columns: [
      'Model',
      'Precision',
      'KV precision',
      'Task set',
      'Tasks',
      'Resolved',
      'Share resolved',
      'Share at least (95%)',
      'Share at most (95%)',
      'Invalid runs',
      'Median time (s)',
      'Median output (tokens)',
    ],
    rows: assumptions.evaluations.map((result): Cell[] => {
      const [low, share, high] = wilson(result.resolved, result.tasks);
      return [
        result.model,
        result.precision,
        result.cache ?? null,
        result.set,
        result.tasks,
        result.resolved,
        share,
        low,
        high,
        result.invalid,
        result.medianSeconds,
        result.medianOutputTokens,
      ];
    }),
    note: assumptions.evaluations.length
      ? 'Merged pull requests with tests, done again from the commit before them; the tests decide. Only rows of the same task set compare, and two whose ranges overlap may not differ. The agent is a plain one with a shell, not the client the work was done with.'
      : 'Unavailable: no model was evaluated. Speed and memory say nothing about whether a model can do the work.',
  });
}
