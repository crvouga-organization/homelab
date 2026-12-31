import { userInfo } from 'node:os';
import { runLockedCommand as runCommand } from './runner';
import { currentId } from '../bootstrap/worker-renames';
import { fleet } from './fleet-config';
import { isRevision } from './machine/state';
import { convergeLinux } from './node-converge-linux';
import { T3_RESTART_MODES } from './platform/t3-service';
import type { Check } from './types';

/** What the command line asks for. A renamed worker still starts this under its
 * old id: everything it is given from here on, its pull unit included, has the
 * one the configuration declares.
 */
export function requested(argv: string[]): {
  node: string;
  revision: string;
  restartBusy: boolean;
  /** The pull agent, not a person waiting on the result. */
  pull: boolean;
} {
  const [node, revision, t3Restart = 'restart-busy', origin = 'push'] = argv;
  if (
    !node ||
    !/^[a-z][a-z0-9-]{0,62}$/.test(node) ||
    !isRevision(revision) ||
    !(T3_RESTART_MODES as readonly string[]).includes(t3Restart) ||
    !['push', 'pull'].includes(origin)
  )
    throw new Error();
  return {
    node: currentId(fleet, node),
    revision,
    restartBusy: t3Restart === 'restart-busy',
    pull: origin === 'pull',
  };
}

/** Internal remote entry, run on a worker only. The manager owns the operation
 * lock and source selection; this installs no pull daemon or timer. Never
 * prints child output. Workers are Linux.
 */
async function main(): Promise<Check[]> {
  const { node, revision, restartBusy, pull } = requested(
    process.argv.slice(2)
  );
  const root = process.cwd();
  const head = await runCommand(['git', 'rev-parse', 'HEAD']);
  if (!head.ok || head.stdout.trim() !== revision) throw new Error();
  const encoded = await Bun.stdin.text();
  if (process.platform === 'linux') {
    // A timer installed by an older release starts this revision before
    // its baseline can update the pull service's environment.
    const runtime = '/run/user/' + userInfo().uid;
    process.env['XDG_RUNTIME_DIR'] ??= runtime;
    process.env['DBUS_SESSION_BUS_ADDRESS'] ??=
      'unix:path=' + process.env['XDG_RUNTIME_DIR'] + '/bus';
    return convergeLinux(
      root,
      {
        node,
        revision,
        restartBusy,
        pull,
        ...(encoded
          ? { clientSettings: Buffer.from(encoded, 'base64').toString('utf8') }
          : {}),
      },
      runCommand
    );
  }
  return [
    {
      id: 'platform:unsupported',
      status: 'fail',
      summary: 'PLATFORM_UNSUPPORTED',
      remedy: {
        action:
          'Workers run an Ubuntu release docs/support-matrix.md lists. The macOS manager converges itself locally in converge.',
      },
    },
  ];
}
if (import.meta.main) {
  const checks = await main().catch((): Check[] => [
    {
      id: 'configuration:operation',
      status: 'fail',
      summary: 'REMOTE_CONFIGURATION_INCOMPLETE',
    },
  ]);
  process.stdout.write(JSON.stringify({ version: 1, checks }));
}
