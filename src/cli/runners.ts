import { readFileSync } from 'node:fs';
import type { Command } from 'commander';
import type { CommandOutcome } from './contracts';
import { commandNames } from './names';
import {
  applyRunner,
  hostRunner,
  listenRunners,
  type ApplyRequest,
  type RunnerReport,
} from '../github/runner-scale';

export interface RunnerFlags {
  dryRun: boolean;
  host: boolean;
  apply: boolean;
}

/** Run the scale-set listener, or answer one placement or apply for it. */
export async function runnersCommand(
  flags: RunnerFlags
): Promise<CommandOutcome> {
  const report = await runnerReport(flags);
  return {
    exitCode: report.ok ? 0 : 1,
    data: { version: 1, command: 'runners', ...report },
    text: runnerText(flags, report),
  };
}

async function runnerReport(flags: RunnerFlags): Promise<RunnerReport> {
  if (flags.dryRun) return listenRunners({ dryRun: true });
  if (flags.host) return hostRunner();
  if (flags.apply) return applyRunner(readApply());
  return listenRunners();
}

function readApply(): ApplyRequest {
  try {
    return JSON.parse(readFileSync(0, 'utf8')) as ApplyRequest;
  } catch {
    return {};
  }
}

function runnerText(flags: RunnerFlags, report: RunnerReport): string {
  if (report.declared === false) return 'Runners are not declared.';
  if (report.code) return report.code;
  if (flags.dryRun)
    return `Runner scale set ${report.scaleSet} for ${report.organization} would listen. Capacity ${report.capacity}.`;
  if (flags.host)
    return `Runner host ${report.worker || 'none'}, capacity ${report.capacity}.`;
  if (report.started?.length)
    return `Runner started ${report.started.join(', ')} on ${report.worker}.`;
  if (flags.apply)
    return `Runner stopped ${(report.stopped ?? []).join(', ') || 'none'}.`;
  return `Runner listener stopped for ${report.scaleSet}.`;
}

export function registerRunners(
  program: Command,
  complete: (outcome: CommandOutcome) => void
): void {
  program
    .command(commandNames('runners').name)
    .description(
      'Run the GitHub Actions scale-set listener. GitHub decides how many runners are needed; placement chooses the worker. --dry-run plans and mints nothing'
    )
    .option('--dry-run', 'Plan the listener; mint and change nothing')
    .option('--host', 'Print the worker and spare capacity placement chooses')
    .option('--apply', 'Start or stop one runner; the request is JSON on stdin')
    .action(async (_options: unknown, command: Command) => {
      const opts = command.opts<{
        dryRun?: boolean;
        host?: boolean;
        apply?: boolean;
      }>();
      complete(
        await runnersCommand({
          dryRun: opts.dryRun === true,
          host: opts.host === true,
          apply: opts.apply === true,
        })
      );
    });
}
