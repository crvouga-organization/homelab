import type { Check } from './types';

/** A machine does its work while these stand, and a person has to act all the
 * same. Each code is a fault of its own, also when one check gives several. */
const FAULT = /\b(?:DRIVE|HARDWARE|MANAGER_BATTERY|WORKER_UNITS)_[A-Z0-9_]+\b/g;

/** Nothing to act on: what was not measured, and a counter that one power cut
 * keeps up for a month. All else counts, so nobody has to add a new code. */
const actionable = (code: string): boolean =>
  !code.endsWith('_UNMEASURED') && code !== 'DRIVE_UNSAFE_SHUTDOWNS';

/** What a check found that a person has to act on, as `check CODE`. */
export function faults({ id, status, summary }: Check): string[] {
  if (status !== 'warn' && status !== 'fail') return [];
  const codes = summary.match(FAULT)?.filter(actionable) ?? [];
  return [...new Set(codes)].map((code) => `${id} ${code}`);
}

/** The faults a check only warns of. A full disk is one of them, and has no
 * code: its check says it with the numbers. */
export function warnedFaults(check: Check): string[] {
  if (check.status !== 'warn') return [];
  return check.id === 'worker:capacity:disk' ? [check.id] : faults(check);
}
