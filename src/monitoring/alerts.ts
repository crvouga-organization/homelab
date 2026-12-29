import { z } from 'zod';
import policy from '../../ansible/monitoring/policy.json';
import type { Check } from '../types';
import type { HubRequest } from './enroll';

/** What `ansible/monitoring/policy.json` declares for one alert: a fixed
 * threshold, one that grows with the machine's CPU threads, or none (Status
 * and SystemdFailed).
 */
const Declared = z.record(
  z.string(),
  z.strictObject({
    above: z.number().positive().optional(),
    abovePerThread: z.number().positive().optional(),
    // The hub stores at most 60 minutes, and 0 for an alert that never waits.
    minutes: z.int().min(0).max(60),
  })
);

const System = z.object({
  items: z.array(
    z.object({
      id: z.string().regex(/^[a-z0-9]{15}$/),
      // The agent sends its thread count with every sample; before the first
      // one the hub holds null here.
      info: z.object({ t: z.int().positive().optional() }).nullish(),
    })
  ),
});

const Alerts = z.object({
  items: z.array(
    z.object({ name: z.string(), value: z.number(), min: z.number() })
  ),
});

interface Alert {
  name: string;
  value: number;
  min: number;
}

/** The alerts as the hub stores them. The hub compares a load average with an
 * absolute number, so a threshold per thread waits for the thread count.
 */
function wanted(threads: number | undefined): {
  alerts: Alert[];
  waiting: string[];
} {
  const alerts: Alert[] = [];
  const waiting: string[] = [];
  for (const [name, rule] of Object.entries(Declared.parse(policy.alerts))) {
    if (rule.abovePerThread !== undefined && threads === undefined) {
      waiting.push(name);
      continue;
    }
    const value =
      rule.abovePerThread === undefined
        ? (rule.above ?? 0)
        : Math.round(rule.abovePerThread * threads! * 100) / 100;
    alerts.push({ name, value, min: rule.minutes });
  }
  return { alerts, waiting };
}

/** The fleet account's own alerts of a system: the hub shows an account no
 * alert of another one.
 */
async function missing(
  request: HubRequest,
  system: string,
  alerts: Alert[]
): Promise<Alert[]> {
  const { items } = Alerts.parse(
    await request(
      `/api/collections/alerts/records?filter=${encodeURIComponent(`system="${system}"`)}&perPage=100&fields=name,value,min`
    )
  );
  return alerts.filter(
    (alert) =>
      !items.some(
        (item) =>
          item.name === alert.name &&
          item.value === alert.value &&
          item.min === alert.min
      )
  );
}

const check = (
  status: Check['status'],
  summary: string,
  action?: string
): Check => ({
  id: 'beszel:alerts',
  status,
  summary,
  ...(action ? { remedy: { action } } : {}),
});

/** Gives an enrolled machine the declared alerts, through the endpoint the
 * hub's own UI uses, and reads them back: the endpoint skips a system the
 * account may not see and still answers success. An alert with another name,
 * or of another account, is never sent, changed or deleted. Alerts watch the
 * machine and are not what makes it ready, so a failure only warns.
 */
export async function ensureAlerts(
  request: HubRequest,
  node: string
): Promise<Check> {
  try {
    const { items } = System.parse(
      await request(
        `/api/collections/systems/records?filter=${encodeURIComponent(`name="${node}"`)}&perPage=2&fields=id,info`
      )
    );
    const [system] = items;
    if (!system || items.length > 1) throw new Error('BESZEL_PROTOCOL');
    const { alerts, waiting } = wanted(system.info?.t);
    const changes = await missing(request, system.id, alerts);
    for (const change of changes)
      await request('/api/beszel/user-alerts', {
        ...change,
        systems: [system.id],
        overwrite: true,
      });
    if (
      changes.length > 0 &&
      (await missing(request, system.id, alerts)).length > 0
    )
      throw new Error('BESZEL_PROTOCOL');
    return waiting.length > 0
      ? check(
          'warn',
          'BESZEL_ALERTS_PENDING',
          `The hub has no sample with the CPU thread count of ${node} yet, which its load alert is relative to. Run converge again once beszel:freshness passes.`
        )
      : check('pass', `The hub holds the ${alerts.length} declared alerts.`);
  } catch {
    return check(
      'warn',
      'BESZEL_ALERTS_UNSET',
      'Verify that the hub answers and that the fleet account may access this system, then run converge again. Raw HTTP bodies are withheld.'
    );
  }
}
