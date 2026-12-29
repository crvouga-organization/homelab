import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ansibleCommand } from '../../src/platform/ansible';
import { runCommand } from '../../src/runner';
import type { Runner } from '../../src/types';

const checkout = resolve(import.meta.dir, '../..');

/** Scenarios tagged @ansible run a real play with the Ansible the manager
 * runs (the locked project in ansible/). They are skipped where uv is
 * missing, except where HOMELAB_TEST_ANSIBLE=required (CI), where a missing
 * uv fails them instead.
 */
export const ansibleAvailable =
  process.env['HOMELAB_TEST_ANSIBLE'] === 'required' ||
  spawnSync('uv', ['--version'], { stdio: 'ignore' }).status === 0;

/** The locked Ansible on any platform (a worker's pinned ansible-playbook
 * package is not on a test machine), with its state kept in `scratch`.
 */
export function lockedRunner(scratch: string): Runner {
  return (command, commandOptions) => {
    const playbook = command.indexOf('ansible-playbook');
    return runCommand(
      [...ansibleCommand('darwin', checkout), ...command.slice(playbook + 1)],
      {
        ...commandOptions,
        env: {
          ...commandOptions?.env,
          ANSIBLE_HOME: join(scratch, 'ansible'),
          ANSIBLE_LOCAL_TEMP: join(scratch, 'tmp'),
          ANSIBLE_NOCOLOR: '1',
        },
      }
    );
  };
}

export type Task = Record<string, unknown> & { name: string };

/** Runs tasks on this machine with the locked Ansible, all plays in one run:
 * its start is what takes long. */
export async function playTasks(
  scratch: string,
  plays: { tasks: Task[]; vars?: Record<string, unknown> }[]
): Promise<void> {
  const playbook = join(scratch, 'play.yml');
  writeFileSync(
    playbook,
    JSON.stringify(
      plays.map((play) => ({
        hosts: 'localhost',
        connection: 'local',
        gather_facts: false,
        ...play,
      }))
    )
  );
  const result = await lockedRunner(scratch)(['ansible-playbook', playbook], {
    timeoutMs: 90_000,
  });
  if (!result.ok)
    throw new Error([result.reason, result.stdout, result.stderr].join('\n'));
}
