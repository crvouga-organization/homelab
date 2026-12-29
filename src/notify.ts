import { z } from 'zod';
import { record } from './config';
import type { SecretName, SecretsProvider } from './secrets';
import type { Check, NodeReport } from './types';
import { unreadSecret } from './secrets-blocked';

/** Where notify sends a notification. The address of each target is a
 * secret, read by purpose: a webhook or ntfy URL often carries its own token.
 */
export const NOTIFY_TARGETS = {
  webhook: 'notify-webhook-url',
  ntfy: 'notify-ntfy-url',
} as const satisfies Record<string, SecretName>;
export type NotifyTarget = keyof typeof NOTIFY_TARGETS;

export interface NotifyConfig {
  targets: NotifyTarget[];
  /** Notify again about a machine that stays unhealthy this often; 0 never. */
  repeatHours: number;
}

const DEFAULT_REPEAT_HOURS = 24;

const NotifyConfigSchema = z.strictObject({
  targets: z
    .array(z.enum(['webhook', 'ntfy']))
    .min(1)
    .refine((targets) => new Set(targets).size === targets.length),
  repeatHours: z.number().int().min(0).max(720).default(DEFAULT_REPEAT_HOURS),
});

/** The `notify` block of a fleet configuration, or null when it is invalid. */
export function parseNotify(value: unknown): NotifyConfig | null {
  const parsed = NotifyConfigSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** What the watcher remembers of each machine between two runs. */
export interface WatchMemory {
  version: 1;
  /** When the watcher last ran: the heartbeat an off-machine check reads. */
  heartbeatAt: string;
  nodes: Record<string, NodeMemory>;
  /** The approved revision the watcher last saw, once it saw one. */
  revision?: string;
}

interface NodeMemory {
  state: 'ready' | 'degraded';
  since: string;
  notifiedAt: string | null;
  /** The failing checks somebody was told of since the machine was ready. */
  told?: string[];
  warnings?: WarningMemory | undefined;
}

interface WarningMemory {
  notifiedAt: string | null;
  /** When each warning somebody was told of was last seen. */
  seen: Record<string, string>;
}

/** One machine as check saw it: the IDs of its failing checks, and each
 * warning a person has to act on, as `check CODE`. */
export interface Observation {
  node: string;
  failing: string[];
  warnings: string[];
}

export interface Notification {
  event:
    | 'degraded'
    | 'recovered'
    | 'still-degraded'
    | 'warning'
    | 'revision-changed'
    | 'test';
  node: string;
  checks: string[];
  /** `warning`: what the checks warn of, in the codes of docs/runbooks.md. */
  codes?: string[];
  /** `revision-changed`: the approved revision now, the one it replaced and
   * what selected it, in the fixed words of the fleet state.
   */
  revision?: { approved: string; replaced: string; selectedBy?: string };
}

/** What a notification about the fleet as a whole names as its node. */
export const FLEET = 'fleet';

/** The notification for an approved revision that is not the one the watcher
 * saw last. The first revision the watcher ever sees is only remembered.
 */
export function revisionChange(
  previous: WatchMemory | null,
  approved: string | undefined,
  selectedBy?: string
): Notification[] {
  const replaced = previous?.revision;
  if (!approved || !replaced || replaced === approved) return [];
  return [
    {
      event: 'revision-changed',
      node: FLEET,
      checks: [],
      revision: { approved, replaced, ...(selectedBy ? { selectedBy } : {}) },
    },
  ];
}

/** The machine does its work while these stand, and a person has to act all the
 * same. Each code is a warning of its own, also when one check gives several. */
const WARNING_CODE =
  /\b(?:DRIVE|HARDWARE|MANAGER_BATTERY|WORKER_UNITS)_[A-Z0-9_]+\b/g;

/** Nothing to act on: what was not measured, and a counter that one power cut
 * keeps up for a month. All else is told, so nobody has to add a new code. */
const actionable = (code: string): boolean =>
  !code.endsWith('_UNMEASURED') && code !== 'DRIVE_UNSAFE_SHUTDOWNS';

/** What a check warns of that a person has to act on, as `check CODE`. */
export function actionableWarnings({ id, status, summary }: Check): string[] {
  if (status !== 'warn') return [];
  if (id === 'worker:capacity:disk') return [id];
  const codes = summary.match(WARNING_CODE)?.filter(actionable) ?? [];
  return [...new Set(codes)].map((code) => `${id} ${code}`);
}

export function observe(nodes: NodeReport[]): Observation[] {
  return nodes.map(({ node, checks }) => ({
    node,
    failing: checks
      .filter((check) => check.status === 'fail' && check.required !== false)
      .map((check) => check.id),
    warnings: checks.flatMap(actionableWarnings),
  }));
}

/** Notifications on transitions only: ready to degraded and back, another
 * failure while degraded, another warning. A machine that stays degraded, or
 * keeps a warning, is mentioned again after the repeat interval. One never
 * seen before counts as ready.
 */
export function transitions(
  previous: WatchMemory | null,
  observed: Observation[],
  now: Date,
  repeatHours: number
): { notifications: Notification[]; memory: WatchMemory } {
  const at = now.toISOString();
  const run = { now, at, repeatHours };
  const notifications: Notification[] = [];
  const nodes: WatchMemory['nodes'] = {};
  for (const { node, failing, warnings } of observed) {
    const before = previous?.nodes[node] ?? {
      state: 'ready' as const,
      since: at,
      notifiedAt: null,
    };
    const failed = failureNews(failing, before, run);
    const warned = warningNews(warnings, before.warnings, run);
    for (const news of [failed.news, warned.news])
      if (news) notifications.push({ node, ...news });
    nodes[node] = { ...failed.memory, warnings: warned.memory };
  }
  return { notifications, memory: { version: 1, heartbeatAt: at, nodes } };
}

interface Run {
  now: Date;
  at: string;
  repeatHours: number;
}
type News = Omit<Notification, 'node'> | null;

function failureNews(
  failing: string[],
  before: NodeMemory,
  { now, at, repeatHours }: Run
): { news: News; memory: NodeMemory } {
  const state = failing.length > 0 ? 'degraded' : 'ready';
  const changed = state !== before.state;
  // A memory without them is older than they are: these were told of then.
  const told = changed ? [] : (before.told ?? failing);
  const others = failing.filter((id) => !told.includes(id));
  let news: News = null;
  if (others.length > 0)
    news = { event: 'degraded', checks: others.filter(safe) };
  else if (changed) news = { event: 'recovered', checks: [] };
  else if (failing.length > 0 && repeatDue(before.notifiedAt, now, repeatHours))
    news = { event: 'still-degraded', checks: failing.filter(safe) };
  return {
    news,
    memory: {
      state,
      since: changed ? at : before.since,
      notifiedAt: news ? at : before.notifiedAt,
      told: [...told, ...others],
    },
  };
}

/** A warning that comes and goes, as heat does with the load, is one warning
 * until it has been gone for this long. */
const WARNING_ENDS_HOURS = 24;

function warningNews(
  found: string[],
  before: WarningMemory = { notifiedAt: null, seen: {} },
  { now, at, repeatHours }: Run
): { news: News; memory: WarningMemory } {
  const seen = Object.fromEntries(
    Object.entries(before.seen).filter(
      ([, seenAt]) => hoursSince(seenAt, now) < WARNING_ENDS_HOURS
    )
  );
  const others = found.filter((warning) => !(warning in seen));
  const told = repeatDue(before.notifiedAt, now, repeatHours) ? found : others;
  for (const warning of found) seen[warning] = at;
  if (told.length === 0)
    return { news: null, memory: { notifiedAt: before.notifiedAt, seen } };
  const parts = told.map((warning) => warning.split(' '));
  return {
    news: {
      event: 'warning',
      checks: [...new Set(parts.map(([check]) => check!))],
      codes: parts.flatMap(([, code]) => code ?? []),
    },
    memory: { notifiedAt: at, seen },
  };
}

/** What to remember when nobody took some of the notifications: about those,
 * only what was known before, so the next run finds the same change again.
 */
export function withoutUndelivered(
  memory: WatchMemory,
  previous: WatchMemory | null,
  undelivered: Notification[]
): WatchMemory {
  const kept: WatchMemory = { ...memory, nodes: { ...memory.nodes } };
  for (const { event, node } of undelivered) {
    if (event === 'revision-changed') {
      if (previous?.revision) kept.revision = previous.revision;
      continue;
    }
    const before = previous?.nodes[node];
    const now = kept.nodes[node]!;
    kept.nodes[node] =
      event === 'warning'
        ? { ...now, warnings: before?.warnings }
        : {
            ...(before ?? {
              state: 'ready',
              since: now.since,
              notifiedAt: null,
            }),
            warnings: now.warnings,
          };
  }
  return kept;
}

const hoursSince = (at: string, now: Date): number =>
  (now.getTime() - Date.parse(at)) / 3_600_000;

const repeatDue = (
  toldAt: string | null | undefined,
  now: Date,
  repeatHours: number
): boolean =>
  repeatHours > 0 && !!toldAt && hoursSince(toldAt, now) >= repeatHours;

/** The memory stored last time, or null when there is none to trust. */
export function parseMemory(text: string | null): WatchMemory | null {
  if (!text) return null;
  try {
    const value: unknown = JSON.parse(text);
    if (
      !record(value) ||
      value['version'] !== 1 ||
      typeof value['heartbeatAt'] !== 'string' ||
      !record(value['nodes'])
    )
      return null;
    return value as unknown as WatchMemory;
  } catch {
    return null;
  }
}

/** Node and check IDs, and homelab's own codes, are the only words a
 * notification carries. */
const safe = (id: string): boolean => /^[A-Za-z0-9:._@-]{1,128}$/.test(id);

const WORDS: Record<Notification['event'], string> = {
  degraded: 'is degraded',
  recovered: 'is ready again',
  'still-degraded': 'is still degraded',
  warning: 'needs attention',
  'revision-changed': 'has a new approved revision',
  test: 'sent a test notification',
};

const REVISION = /^[a-f0-9]{40}$/;

/** The revisions of a notification, when both are commit SHAs. */
function revisions(
  notification: Notification
): NonNullable<Notification['revision']> | null {
  const { revision } = notification;
  return revision &&
    REVISION.test(revision.approved) &&
    REVISION.test(revision.replaced)
    ? revision
    : null;
}

export function notificationText(notification: Notification): string {
  const changed = revisions(notification);
  if (notification.event === 'revision-changed' && changed)
    return `homelab: the approved revision of the fleet changed from ${changed.replaced.slice(0, 12)} to ${changed.approved.slice(0, 12)}${
      changed.selectedBy ? `, selected by ${changed.selectedBy}` : ''
    }`;
  const node = safe(notification.node) ? notification.node : 'a machine';
  const checks = notification.checks.filter(safe);
  const said = `homelab: ${node} ${WORDS[notification.event]}`;
  if (checks.length === 0) return said;
  if (notification.event !== 'warning')
    return `${said}. Failing checks: ${checks.join(', ')}`;
  const { codes = [] } = notification;
  return `${said}: ${codes.length > 0 ? `${codes.join(', ')} (${checks.join(', ')})` : checks.join(', ')}`;
}

/** Sends one notification to every target. The result names the target and
 * whether it took the notification: never its address or its answer.
 */
export async function deliver(
  config: NotifyConfig,
  notification: Notification,
  secrets: SecretsProvider,
  send: typeof fetch = fetch
): Promise<Check[]> {
  const text = notificationText(notification);
  const checks: Check[] = [];
  for (const target of config.targets) {
    const id = `notify:${target}`;
    const url = await secrets(NOTIFY_TARGETS[target]);
    if (!url || !/^https?:\/\//.test(url)) {
      const unavailable: Check = {
        id,
        status: 'fail',
        summary: 'NOTIFY_TARGET_UNAVAILABLE',
        remedy: {
          action: `Store the address of the ${target} target as the secret "${NOTIFY_TARGETS[target]}" with the secret provider fleet.json names.`,
        },
      };
      // An address that was read and is not one is the target's own fault.
      checks.push(
        url
          ? unavailable
          : await unreadSecret(secrets, { ...unavailable, status: 'fail' })
      );
      continue;
    }
    const ok = await send(url, request(target, notification, text))
      .then((response) => response.ok)
      .catch(() => false);
    checks.push(
      ok
        ? {
            id,
            status: 'pass',
            summary: `The ${target} target took the notification.`,
          }
        : {
            id,
            status: 'fail',
            summary: 'NOTIFY_DELIVERY_FAILED',
            remedy: {
              action: `Check that the ${target} target answers, then run homelab notify --test.`,
            },
          }
    );
  }
  return checks;
}

function request(
  target: NotifyTarget,
  notification: Notification,
  text: string
): RequestInit {
  const signal = AbortSignal.timeout(15_000);
  if (target === 'ntfy')
    return {
      method: 'POST',
      body: text,
      headers: {
        Title: `homelab: ${notification.event}`,
        Tags:
          notification.event === 'recovered' ? 'white_check_mark' : 'warning',
      },
      signal,
    };
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      source: 'homelab',
      event: notification.event,
      node: safe(notification.node) ? notification.node : null,
      checks: notification.checks.filter(safe),
      ...(notification.codes ? { codes: notification.codes } : {}),
      ...(revisions(notification) ? { revision: revisions(notification) } : {}),
      text,
    }),
    signal,
  };
}
