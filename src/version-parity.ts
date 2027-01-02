import type { FleetDefinition } from './definition';
import { idesOf } from './ide/definition';
import type { ManagerNode, ManagerReport } from './manager-sync';
import policy from '../ansible/ubuntu/policy.json';
import { runsBeszel } from './topology';

/** Advisory tool checks (ADVISORY_CHECKS in check-registry.ts): they report
 * where a coding agent's executable resolves, which T3 Code owns, not a
 * version homelab pins. A warning from one never holds a machine's parity.
 */
const NOT_VERSIONS = new Set([
  'tool:harness-owner-missing',
  'tool:harness-path-shadowed',
]);

export function measureParity(
  definition: FleetDefinition,
  report: ManagerReport
) {
  const nodes = [definition.manager, ...definition.workers].map(({ id }) => {
    const entry = report.nodes.find((node) => node.node === id);
    return {
      node: id,
      pending: entry
        ? pendingVersions(definition, entry, report.desiredRevision)
        : ['rollout'],
    };
  });
  return {
    revision: report.desiredRevision,
    complete: nodes.every((node) => !node.pending.length),
    nodes,
  };
}

export function pendingVersions(
  definition: FleetDefinition,
  entry: ManagerNode,
  revision: string | null
) {
  if (!revision || entry.reachability !== 'online') return ['rollout'];
  const manager = entry.node === definition.manager.id;
  const required = new Set([
    'tool:mise',
    'tool:bun',
    'tool:node',
    // A fleet without Beszel reports none of these.
    ...(runsBeszel(definition)
      ? [
          'beszel:version',
          'beszel:connection',
          'beszel:freshness',
          'beszel:agent-version',
        ]
      : []),
    // The manager's desktop updates itself, so only workers hold the pin.
    ...(idesOf(definition).includes('t3') && !manager
      ? ['t3:version', 't3:running-version']
      : []),
    ...(manager
      ? []
      : [...Object.keys(policy.packages), 'tailscale'].map(
          (name) => 'worker:package:' + name
        )),
    ...entry.checks
      .filter(
        (check) =>
          (check.id.startsWith('tool:') && !NOT_VERSIONS.has(check.id)) ||
          check.id === 'auth:toolchain'
      )
      .map((check) => check.id),
  ]);
  if (entry.appliedRevision !== revision) required.add('rollout');
  return [...required].filter((id) => {
    const observations = entry.checks.filter((check) => check.id === id);
    return (
      !observations.length ||
      observations.some((check) => {
        // Ubuntu pins are minimums. Keep the warning for strict runs.
        if (
          id.startsWith('worker:package:') &&
          check.status === 'warn' &&
          check.summary.startsWith('PACKAGE_NEWER_THAN_PIN ')
        )
          return false;
        return check.status !== 'pass' && check.status !== 'not-applicable';
      })
    );
  });
}
