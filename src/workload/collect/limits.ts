import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Emit } from './files';
import { digest, known, row, time } from './names';

/** Claude Code caches how much of its 5-hour and weekly windows is used.
 * Only the share, the window, the reset and a digest of the account are kept.
 */
export function readClaudeLimits(
  homes: string[],
  emit: Emit,
  now = Date.now()
): void {
  for (const home of homes) {
    const account = digest(
      /\/\.claude-accounts\/([^/]+)$/.exec(home)?.[1] ?? 'default'
    );
    for (const file of [
      join(home, 'stats-cache.json'),
      join(home, 'usage.json'),
      `${home}.json`,
    ]) {
      if (!existsSync(file)) continue;
      try {
        take(JSON.parse(readFileSync(file, 'utf8')), account, emit, now);
      } catch {
        // A cache that is not JSON is not a reading.
      }
    }
  }
}

function take(
  value: unknown,
  account: string,
  emit: Emit,
  now: number
): void {
  const body = row(value);
  const windows: [string, number][] = [
    ['five_hour', 300],
    ['fiveHour', 300],
    ['seven_day', 10080],
    ['sevenDay', 10080],
    ['weekly', 10080],
  ];
  for (const [name, minutes] of windows) {
    const window = row(body[name] ?? row(body['cachedUsageUtilization'])[name]);
    const share =
      known(window['utilization']) ??
      known(window['used_percent']) ??
      known(window['usedPercent']);
    if (share === null) continue;
    const percent = share <= 1 ? share * 100 : share;
    const resets =
      time(window['resets_at'] ?? window['resetsAt']) ??
      (known(window['resets_at']) !== null
        ? known(window['resets_at'])! * 1000
        : null);
    emit({
      kind: 'limit',
      key: `claude:${account}:${minutes}:${Math.floor(now / 60_000)}`,
      source: 'claude',
      account,
      at: now,
      share: percent,
      windowMinutes: minutes,
      resets,
    });
  }
}
