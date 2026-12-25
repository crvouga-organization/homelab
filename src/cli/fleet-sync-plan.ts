import { allowsWorkload } from '../../bootstrap/worker-workloads';
import policy from '../../ansible/ubuntu/policy.json';
import { join } from 'node:path';
import type { Standing } from '../state/sync';
import type { Runner } from '../types';
import { featureRemovals, workerFeatures } from '../worker-features';
import { workerSelection } from '../../bootstrap/worker-tools';
import { hasWorkerRunners } from '../github/policy';

/** A tool whose pin changes between the applied and the selected revision. */
export interface ToolChange {
  tool: string;
  from: string | null;
  to: string | null;
}

/** Something a sync restarts, and whether that ends work in progress. */
export interface Restart {
  service: string;
  reason: string;
  /** The sync itself ends them, at once. */
  endsRunningTurns: boolean;
  /** A restart that waits for running turns is applied this many hours
   * after it was first deferred, although turns run: they end then. */
  deadlineHours?: number;
}

/** What `converge --dry-run` says a sync would change. It is read from
 * Git (the two revisions' tool pins and the files between them) and the
 * fleet state; nothing on a machine is changed to find it out.
 */
export interface SyncPlan {
  /** How the fleet state stood with the bucket when the plan was made. */
  state: Standing;
  revision: { from: string | null; to: string };
  /** False when the applied revision could not be read: the changes are
   * then unknown, not absent.
   */
  known: boolean;
  tools: ToolChange[];
  restarts: Restart[];
  nodes: { node: string; from: string | null; to: string; changes: boolean }[];
  /** What a sync removes from a worker because the fleet configuration
   * turned one of its features off since it was last applied. */
  desktopPreferences?: boolean;
  removals: { node: string; removes: string[] }[];
}

function section(text: string, name: string): string {
  const start = text.search(new RegExp(`^\\[${name}\\]\\s*$`, 'm'));
  if (start < 0) return '';
  const rest = text.slice(start).split('\n').slice(1);
  const end = rest.findIndex((line) => /^\[/.test(line));
  return (end < 0 ? rest : rest.slice(0, end)).join('\n');
}

/** The exact pins under [tools]. */
export function pins(miseToml: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const line of section(miseToml, 'tools').split('\n')) {
    const match =
      /^\s*"?([A-Za-z0-9@:/._-]+)"?\s*=\s*(?:"([^"]+)"|\{.*?\bversion\s*=\s*"([^"]+)")/.exec(
        line
      );
    if (match) found.set(match[1]!, (match[2] ?? match[3])!);
  }
  return found;
}

export function toolChanges(
  before: Map<string, string>,
  after: Map<string, string>
): ToolChange[] {
  const names = [...new Set([...before.keys(), ...after.keys()])].sort();
  return names
    .filter((tool) => before.get(tool) !== after.get(tool))
    .map((tool) => ({
      tool,
      from: before.get(tool) ?? null,
      to: after.get(tool) ?? null,
    }));
}

export function restarts(files: string[], restartBusy = true): Restart[] {
  const found: Restart[] = [];
  const when = restartBusy
    ? 'at once, ending running agent turns.'
    : `when idle, or after the ${policy.t3RestartMaxDeferralHours} hour recovery deadline.`;
  const deferred = restartBusy
    ? {}
    : { deadlineHours: policy.t3RestartMaxDeferralHours };
  if (
    files.some((file) => /^ansible\/ubuntu\/(t3-policy\.yml|t3\/)/.test(file))
  )
    found.push({
      service: 't3',
      reason: `The managed T3 policy may change: a T3 that has not loaded it is restarted ${when}`,
      endsRunningTurns: restartBusy,
      ...deferred,
    });
  return found;
}

async function read(
  run: Runner,
  cwd: string,
  args: string[]
): Promise<string | null> {
  const result = await run(['git', ...args], { cwd, timeoutMs: 20_000 });
  return result.ok ? result.stdout : null;
}

/** Read-only: the plan of a sync from `from` (the revision the fleet last
 * applied) to `to`. Git objects come from the checkout this runs in or the
 * manager's cache of the source repository; nothing is fetched.
 */
export async function syncPlan(
  input: {
    from: string | null;
    to: string;
    state: Standing;
    nodes: string[];
    sources: string[];
    desktopPreferences?: boolean;
    restartBusy?: boolean;
    /** The fleet configuration last applied (from the fleet state), when
     * there is one, and the one this sync applies. */
    definitions?: { applied: unknown; selected: unknown };
  },
  run: Runner
): Promise<SyncPlan> {
  let changes: { tools: ToolChange[]; files: string[] } | null =
    input.from === input.to ? { tools: [], files: [] } : null;
  for (const cwd of input.from && !changes ? input.sources : []) {
    const before = await read(run, cwd, ['show', `${input.from}:mise.toml`]);
    const after = await read(run, cwd, ['show', `${input.to}:mise.toml`]);
    const files = await read(run, cwd, [
      'diff',
      '--name-only',
      input.from!,
      input.to,
    ]);
    if (before === null || after === null || files === null) continue;
    changes = {
      tools: toolChanges(pins(before), pins(after)),
      files: files.split('\n').filter(Boolean),
    };
    break;
  }
  const differs = input.from !== input.to;
  return {
    state: input.state,
    revision: { from: input.from, to: input.to },
    known: changes !== null,
    tools: changes?.tools ?? [],
    restarts: changes ? restarts(changes.files, input.restartBusy) : [],
    nodes: input.nodes.map((node) => ({
      node,
      from: input.from,
      to: input.to,
      changes: differs,
    })),
    desktopPreferences: Boolean(input.desktopPreferences),
    removals: removals(input.nodes, input.definitions),
  };
}

/** Per worker, what turning features or workloads off removes. Nothing is known to
 * be removed from a worker the applied configuration does not name. */
function removals(
  nodes: string[],
  definitions?: { applied: unknown; selected: unknown }
): SyncPlan['removals'] {
  if (!definitions) return [];
  const workers = (definition: unknown): Record<string, unknown>[] => {
    const list =
      typeof definition === 'object' && definition !== null
        ? (definition as Record<string, unknown>)['workers']
        : undefined;
    return Array.isArray(list)
      ? list.filter(
          (entry): entry is Record<string, unknown> =>
            typeof entry === 'object' && entry !== null
        )
      : [];
  };
  return nodes.flatMap((node) => {
    const before = workers(definitions.applied).find(
      (entry) => entry['id'] === node
    );
    if (!before) return [];
    const network = workers(definitions.selected).find(
      (entry) => entry['id'] === node
    )?.['network'] as { user?: unknown } | undefined;
    const removes = featureRemovals(
      workerFeatures(definitions.applied, node),
      workerFeatures(definitions.selected, node),
      typeof network?.user === 'string' ? network.user : 'the worker user'
    );
    if (
      workerSelection(definitions.applied, node).profiles.includes('web') &&
      !workerSelection(definitions.selected, node).profiles.includes('web')
    )
      removes.push('managed headless Chromium builds');
    if (
      hasWorkerRunners(definitions.applied, node) &&
      !hasWorkerRunners(definitions.selected, node)
    )
      removes.push('managed GitHub Actions runners');
    if (
      allowsWorkload(definitions.applied, node, 'development') &&
      !allowsWorkload(definitions.selected, node, 'development')
    )
      removes.push('managed GitHub sign-in timer');
    return removes.length ? [{ node, removes }] : [];
  });
}

export const planSources = (workspace: string, root: string): string[] => [
  workspace,
  join(root, 'source'),
];

/** The plan, for people: one line per change. */
export function planText(plan: SyncPlan): string {
  const short = (revision: string | null) => revision?.slice(0, 12) ?? 'none';
  const lines = [
    plan.revision.from === plan.revision.to
      ? `Plan: the fleet stays at ${short(plan.revision.to)}.`
      : `Plan: ${short(plan.revision.from)} → ${short(plan.revision.to)} on ${plan.nodes.map((node) => node.node).join(', ') || 'no machine'}.`,
  ];
  if (!plan.known)
    lines.push(
      '  The applied revision is not in a local repository: tool and restart changes are unknown.'
    );
  for (const change of plan.tools)
    lines.push(
      `  ${change.tool} ${change.from ?? 'not installed'} → ${change.to ?? 'removed'}`
    );
  for (const restart of plan.restarts)
    lines.push(`  Restarts ${restart.service}: ${restart.reason}`);
  if (plan.desktopPreferences)
    lines.push(
      '  Sync the manager’s current T3 desktop preferences to the workers.'
    );
  lines.push(...workerPlanText(plan));
  return lines.join('\n');
}

function workerPlanText(plan: SyncPlan): string[] {
  const lines: string[] = [];
  for (const removal of plan.removals ?? [])
    lines.push(`  Removes from ${removal.node}: ${removal.removes.join(', ')}`);
  return lines;
}
