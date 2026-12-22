import { commandCatalog } from './registry';
import type { CommandSpec } from './contracts';

/** Additive machine-readable discovery; the registry also drives the menu. */
export function indexedCommands(search = '', group?: string) {
  return commandCatalog(search, group).map((entry) => ({
    ...entry,
    help: `homelab ${entry.args.join(' ')} --help`,
    execution: execution(entry),
  }));
}

function execution(entry: CommandSpec) {
  if (entry.id === 'converge')
    return {
      default: 'interactive-confirmation-or-action-required',
      authorization: 'interactive-confirmation or --apply --yes',
      preview: 'homelab converge --dry-run --json',
      scope:
        'enrolled Ubuntu fleet over verified SSH; manager is not an implicit target',
      note: 'JSON/noninteractive never prompt. Full Ubuntu acceptance is not yet implemented.',
    };
  if (entry.mutation && entry.id.startsWith('state '))
    return {
      default: 'apply',
      authorization: 'command-invocation',
      preview: 'homelab state --json',
      note: 'Each flag is one explicit action on this manager’s fleet state. JSON selects output format; it does not prevent writes.',
    };
  if (entry.mutation && entry.id.startsWith('models '))
    return {
      default: 'apply',
      authorization: 'command-invocation',
      preview: 'homelab models --json',
      note: 'Each flag is one explicit action on one running inference worker. JSON selects output format; it does not prevent the change.',
    };
  if (entry.mutation)
    return {
      default: 'preview',
      authorization: '--apply --yes',
      note: 'Supply required options shown by command --help. A preview does not apply changes.',
    };
  return { default: 'read-only', authorization: 'none' };
}
