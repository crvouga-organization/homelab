import type { Command } from 'commander';
import type { CommandOutcome } from './contracts';
import { commandNames } from './names';
import {
  ensureRunners,
  planRunners,
  type RunnerReport,
} from '../github/runners';

export interface RunnerFlags {
  dryRun: boolean;
}

/** Register the fleet's static runners, or only list their names. */
export async function runnersCommand(
  flags: RunnerFlags
): Promise<CommandOutcome> {
  const report = flags.dryRun ? planRunners() : await ensureRunners();
  return {
    exitCode: report.ok ? 0 : 1,
    data: { version: 1, command: 'runners', ...report },
    text: runnerText(report),
  };
}

function runnerText(report: RunnerReport): string {
  if (report.declared === false) return 'Runners are not declared.';
  if (report.ok && !report.runners?.length) return 'No worker permits CI.';
  const lines = (report.runners ?? []).map(
    (item) => `${item.worker}: ${item.names.join(', ')}`
  );
  const failed = (report.failed ?? []).map(
    (item) => `${item.worker}: ${item.code}`
  );
  if (report.code) {
    return [report.code, ...lines, ...failed].join('\n');
  }
  const heading = report.dryRun
    ? `Static runners, ${report.count} on each CI worker.`
    : 'Static runners ensured.';
  return [heading, ...lines].join('\n');
}

export function registerRunners(
  program: Command,
  complete: (outcome: CommandOutcome) => void
): void {
  program
    .command(commandNames('runners').name)
    .description(
      'Register a fixed number of GitHub Actions runners on each CI worker. --dry-run lists their names and mints nothing'
    )
    .option('--dry-run', 'List the runner names; mint and change nothing')
    .action(async (_options: unknown, command: Command) => {
      const opts = command.opts<{ dryRun?: boolean }>();
      complete(await runnersCommand({ dryRun: opts.dryRun === true }));
    });
}
