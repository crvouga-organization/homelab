import type { Assumptions } from './assumptions';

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
