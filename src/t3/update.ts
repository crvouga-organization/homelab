import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { installNativeT3, managedT3 } from '../../bootstrap/native-t3';
import { workspaceRoot } from '../../bootstrap/global-config';
import { runCommand } from '../runner';
import { convergeT3Service, installedRelease } from '../platform/t3-service';
import { installT3Headless } from '../node-converge-linux';
import type { Runner } from '../types';

export async function updateT3Worker(
  run: Runner,
  artifact: ReturnType<typeof managedT3>,
  workspace: string
) {
  if ((await installedRelease(run)) === artifact.version) return;
  const checks = await convergeT3Service(artifact, run, {
    install: () => installT3Headless(workspace, artifact.path, run, false),
  });
  if (
    !checks.some(
      (check) => check.id === 't3:service' && check.status === 'pass'
    )
  )
    throw new Error('T3 server update failed.');
}

if (import.meta.main) {
  if (
    process.platform === 'darwin' &&
    existsSync(join(homedir(), '.local/share/personal/fleet/manager/sync.lock'))
  )
    process.exit(0);
  await installNativeT3(true);
  // The manager's desktop updates itself; only a worker's server is ours.
  if (process.platform !== 'darwin')
    await updateT3Worker(runCommand, managedT3(), workspaceRoot);
}
