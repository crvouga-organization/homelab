/** Whether a play stopped because another package process holds the dpkg
 * lock past its wait: Ubuntu's own unattended updates installing, or a
 * package run started elsewhere. The play's output is read for these words
 * only, never reported: the caller turns them into the stable code
 * `APT_LOCK_HELD` and its remedy.
 */
export function aptLockHeld(...outputs: string[]): boolean {
  const text = outputs.join('\n');
  return (
    text.includes('APT_LOCK_HELD') ||
    /Could not get lock[^\n]*\/var\/lib\/dpkg\/lock/.test(text) ||
    /Unable to (?:acquire the dpkg frontend lock|lock the administration directory)/.test(
      text
    ) ||
    /dpkg frontend lock was locked by another process/.test(text)
  );
}

/** What to do when a play stops on a held package lock. */
export const APT_LOCK_HELD_REMEDY =
  'Another package process holds the dpkg lock (unattended updates may be installing). Wait for the update to finish, then run homelab converge again; do not remove package lock files.';
