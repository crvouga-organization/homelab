import type { Check } from '../types';

/** The codes a play stops on in its own assertions, with what to do about
 * each. The play's output is read for these codes only, never reported.
 */
export type PlayStops = Record<string, string>;

/** What ansible/ubuntu/tasks/dpkg.yml stops a play on. */
export const PACKAGE_STOPS: PlayStops = {
  APT_LOCK_CONTENDED:
    'Packages are still being installed on this worker, most often by Ubuntu itself: the first update of a new machine takes many minutes. Let it finish, then run homelab converge again. A worker that pulls tries again by itself.',
  APT_STATE_BROKEN:
    'A package installation was cut off, and dpkg --configure -a could not finish it. Repair the packages that sudo dpkg --audit names on the worker, then run homelab converge. Never remove a package lock file.',
};

/** The check that failed because the play stopped on one of these codes. */
export function stoppedOn(
  stops: PlayStops,
  id: string,
  play: { stdout: string }
): Check | undefined {
  const code = Object.keys(stops).find((name) => play.stdout.includes(name));
  return code === undefined
    ? undefined
    : { id, status: 'fail', summary: code, remedy: { action: stops[code]! } };
}
