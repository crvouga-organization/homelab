import {
  installedSelection,
  NO_SELECTION,
  workerToolset,
  type ToolSelection,
} from './worker-tools';
import { readFileSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
/** Used by both OS bootstraps, homelab tools sync and homelab update. No workspace dependencies. */
import { setupStatus, setupFailureCode, type SetupPhase } from './setup-status';
import { spawnSync } from 'node:child_process';
import {
  assertManagedConfig,
  globalConfigDir,
  publishGlobalConfig,
  workspaceRoot,
} from './global-config';
import { configureShellPath } from './shell-path';
import {
  harnessHandoffChecks,
  installed,
  silentTools,
  type Tool,
} from './doctor';
import { beginInstall, finishInstall } from './durable';
import { installNativeT3 } from './native-t3';
import { releaseFile } from './t3-release';
import { installWorkerPackages, workerPackages } from './worker-packages';

/** Where an install is noted while it is under way. */
const installNote = (): string =>
  join(dirname(releaseFile()), 'installing.json');

/** Pauses before each further try of a download: a registry or release host
 * that answered with an error a moment ago usually answers the next call. */
const RETRY_PAUSES_SECONDS = [5, 20];

/**
 * Runs a command. One that fetches from the network is given `pauses`, the
 * seconds to wait before each further try, so a single failed download does
 * not fail the whole toolchain; the last failure is the one reported.
 */
export function run(args: string[], pauses: readonly number[] = []): void {
  for (let attempt = 0; ; attempt++) {
    const result = spawnSync(args[0]!, args.slice(1), {
      cwd: workspaceRoot,
      stdio: 'inherit',
    });
    if (result.error) throw result.error;
    if (result.status === 0) return;
    const pause = pauses[attempt];
    if (pause === undefined)
      throw new Error(`${args.join(' ')} failed (${result.status})`);
    console.error(
      `${args[0]} failed (${result.status}); trying again in ${pause}s.`
    );
    spawnSync('sleep', [String(pause)]);
  }
}

/** When the folder of an installed tool last changed. */
function installedAt(tool: string): number {
  const where = spawnSync('mise', ['where', tool], {
    cwd: workspaceRoot,
    encoding: 'utf8',
  });
  const folder =
    where.status === 0
      ? statSync(where.stdout.trim(), { throwIfNoEntry: false })
      : undefined;
  return folder?.ctimeMs ?? 0;
}

/** Notes that an install begins, and first does again what an earlier one had
 * installed when the machine went off. mise takes those tools for installed,
 * and asking one for its version does not show that the files beside it are
 * empty: node runs while its npm succeeds without a word.
 */
export function redoInterrupted(
  tools: string[],
  note: string,
  machine = {
    begin: beginInstall,
    finish: finishInstall,
    installedAt,
    command: run,
  }
): void {
  const since = machine.begin(note);
  if (since === undefined) return;
  const cut = tools.filter((tool) => machine.installedAt(tool) >= since);
  if (cut.length) {
    console.error(`Installed when the machine went off: ${cut.join(', ')}.`);
    machine.command(
      ['mise', 'install', '--locked', '--force', ...cut],
      RETRY_PAUSES_SECONDS
    );
  }
  // Whole from here on, also when a later step fails.
  machine.finish(note);
  machine.begin(note);
}

/** Installs again the tools that do not run. mise takes any version folder for
 * an installed tool, and an empty program, which a power cut leaves, succeeds
 * without a word.
 */
export function repairTools(
  tools: Record<string, Tool>,
  silent: (tools: Record<string, Tool>) => string[] = silentTools,
  command = run
): void {
  const damaged = silent(tools);
  if (!damaged.length) return;
  console.error(`Installed, but does not run: ${damaged.join(', ')}.`);
  command(
    ['mise', 'install', '--locked', '--force', ...damaged],
    RETRY_PAUSES_SECONDS
  );
  command(['mise', 'reshim']);
}

/** Installs this checkout's packages. A worker fetches all of them again, to
 * an empty cache.
 */
function installPackages(worker: boolean): void {
  const home = homedir();
  if (worker) rmSync(workerPackages(home), { recursive: true, force: true });
  run(
    worker
      ? [...installWorkerPackages(home), '--force']
      : [
          'mise',
          'exec',
          '--locked',
          'bun',
          '--',
          'bun',
          'install',
          '--frozen-lockfile',
        ],
    RETRY_PAUSES_SECONDS
  );
}

export async function syncTools(
  observe: (phase: SetupPhase) => void = () => {},
  worker = false,
  selection: ToolSelection = NO_SELECTION
): Promise<void> {
  observe('managed-config');
  const dir = globalConfigDir();
  assertManagedConfig(dir);
  // Reshimming can remove the only evidence of a command's previous owner.
  for (const check of harnessHandoffChecks())
    console.warn(`WARN ${check.id}: ${check.detail}`);
  observe('mise');
  const config = Bun.TOML.parse(
    readFileSync(join(workspaceRoot, 'mise.toml'), 'utf8')
  ) as { tools: Record<string, Tool>; vars: Record<string, unknown> };
  const selected = worker
    ? installed(workerToolset(config.tools, config.vars, selection))
    : process.platform === 'darwin'
      ? Object.fromEntries(
          Object.entries(config.tools).filter(([tool]) => tool !== 'docker-cli')
        )
      : {};
  redoInterrupted(Object.keys(selected), installNote());
  run(
    ['mise', 'install', '--locked', ...Object.keys(selected)],
    RETRY_PAUSES_SECONDS
  );
  observe('aws');
  observe('t3');
  await installNativeT3();
  observe('global-config');
  publishGlobalConfig(dir);
  run(['mise', 'reshim']);
  observe('mise');
  repairTools(selected);
  observe('shell');
  configureShellPath();
}

if (import.meta.main) {
  const flag = process.argv.indexOf('--status-file');
  const report = setupStatus(flag < 0 ? undefined : process.argv[flag + 1]);
  let phase: SetupPhase = 'managed-config';
  const worker = process.argv.includes('--worker');
  const node = process.argv.indexOf('--node');
  try {
    await syncTools(
      (current) => {
        phase = current;
        report(phase, 'running');
      },
      worker,
      // The tool profiles of the fleet configuration converge installed.
      worker && node >= 0
        ? installedSelection(process.argv[node + 1])
        : NO_SELECTION
    );
    if (!process.argv.includes('--tools-only')) {
      phase = 'dependencies';
      report(phase, 'running');
      installPackages(worker);
    }
    // Whoever ran this records the toolchain as ready next.
    finishInstall(installNote());
    report(phase, 'passed');
  } catch (error) {
    report(phase, 'failed', setupFailureCode(error));
    // Subprocess errors may contain credentials.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(
      `Shared toolchain phase ${phase} failed; inspect the declared installer prerequisites and retry.`
    );
  }
  console.log(
    'Shared toolchain installed globally. Reopen terminals/editors, or refresh this terminal with: exec "$SHELL" -l (Unix).'
  );
  console.log(
    'Verify: mise exec bun -- bun bootstrap/doctor.ts (add --docker to require a running Docker engine).'
  );
}
