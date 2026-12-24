import type { Assumptions } from './assumptions';
import type { Request, Scope } from './load';

/** Which subscriptions a smaller demand leaves unused. An account is kept or
 * given up as a whole, and it is needed as long as the busiest week needs it,
 * so half of the tokens rarely means half of the accounts. */
const WEEK_DAYS = 7;

export type Paid = Assumptions['subscriptions'][number];

export interface Account {
  name: string;
  monthlyUsd: number;
  /** What it lets through in a week, at list price. */
  weekly: number;
}

interface LimitRow {
  source: string;
  account: string;
  at: number;
  share: number;
  windowMinutes: number;
  resets: number | null;
}

/** What the clients said of each provider's weekly window: how many accounts,
 * and what one holds at list price. */
export function measuredLimits(
  scope: Scope,
  cost: (request: Request) => number | null
): Partial<Record<string, { weekly: number; accounts: number }>> {
  const rows = scope.store.all<LimitRow>(
    'SELECT source, account, at, share, "windowMinutes", resets FROM "limit"'
  );
  const latest = new Map<string, LimitRow>();
  for (const row of rows) {
    if (row.windowMinutes < 24 * 60) continue;
    const key = `${row.source}:${row.account}`;
    const previous = latest.get(key);
    if (!previous || row.at >= previous.at) latest.set(key, row);
  }
  const bySource = new Map<string, LimitRow[]>();
  for (const row of latest.values()) {
    const list = bySource.get(row.source) ?? [];
    list.push(row);
    bySource.set(row.source, list);
  }
  const measured: Partial<
    Record<string, { weekly: number; accounts: number }>
  > = {};
  for (const [source, accounts] of bySource) {
    const weekly: number[] = [];
    for (const row of accounts) {
      if (row.share <= 0) continue;
      const end = row.resets ?? row.at;
      const start = end - row.windowMinutes * 60_000;
      const spent = scope.requests
        .filter(
          (request) =>
            request.source === source &&
            request.end >= start &&
            request.end < end
        )
        .reduce((sum, request) => sum + (cost(request) ?? 0), 0);
      weekly.push(spent / (row.share / 100));
    }
    if (!weekly.length) continue;
    measured[source] = {
      weekly: weekly.reduce((sum, value) => sum + value, 0) / weekly.length,
      accounts: accounts.length,
    };
  }
  return measured;
}

/** Fill a missing weekly limit from the client's own readings: the list
 * price of that provider in the window, divided by the share used. */
export function withMeasuredLimits(
  subscriptions: readonly Paid[],
  measured: Partial<Record<string, { weekly: number; accounts: number }>>
): Paid[] {
  return subscriptions.map((paid) => {
    if (paid.weeklyListUsd !== undefined || paid.source === undefined)
      return paid;
    const found = measured[paid.source];
    if (!found) return paid;
    return {
      ...paid,
      weeklyListUsd: found.weekly,
      count: paid.count || found.accounts,
    };
  });
}

/** One entry for each account of a provider, or null when the limit of any is
 * unknown: then nothing can be said about giving one up. */
export function accountsOf(
  subscriptions: readonly Paid[],
  source?: string
): Account[] | null {
  const own = subscriptions.filter((paid) =>
    source === undefined ? paid.source : paid.source === source
  );
  const accounts: Account[] = [];
  for (const { name, monthlyUsd, count, weeklyListUsd } of own) {
    if (weeklyListUsd === undefined) return null;
    for (let index = 0; index < count; index++)
      accounts.push({ name, monthlyUsd, weekly: weeklyListUsd });
  }
  return accounts.length ? accounts : null;
}

/** The most that fell into any seven days on end. */
export function peakWeek(days: Float64Array): number {
  let week = 0;
  let most = 0;
  days.forEach((usd, day) => {
    week += usd - (days[day - WEEK_DAYS] ?? 0);
    most = Math.max(most, week);
  });
  return most;
}

export interface Needed {
  kept: number;
  given: Account[];
  /** Accounts there would have to be more. */
  short: number;
  /** What the given-up ones cost in a month. */
  savedUsd: number;
}

/** The fewest accounts that carry a week, the dearest given up first. */
export function needed(
  accounts: readonly Account[],
  week: number,
  headroom: number
): Needed {
  const demand = week * (1 + headroom);
  const total = accounts.reduce((sum, { weekly }) => sum + weekly, 0);
  const given: Account[] = [];
  let left = total;
  const dearest = [...accounts].sort(
    (a, b) => b.monthlyUsd - a.monthlyUsd || a.weekly - b.weekly
  );
  for (const account of dearest)
    if (left - account.weekly >= demand) {
      left -= account.weekly;
      given.push(account);
    }
  const largest = Math.max(...accounts.map(({ weekly }) => weekly));
  return {
    kept: accounts.length - given.length,
    given,
    short: Math.max(0, Math.ceil((demand - total) / largest)),
    savedUsd: given.reduce((sum, { monthlyUsd }) => sum + monthlyUsd, 0),
  };
}
