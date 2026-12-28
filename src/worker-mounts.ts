import type { Check, Runner } from './types';

interface Mount {
  target: string;
  options?: string;
}

async function mounts(run: Runner, options: string[]): Promise<Mount[] | null> {
  const found = await run([
    'findmnt',
    '--json',
    '--output',
    'TARGET,OPTIONS',
    ...options,
  ]);
  try {
    const { filesystems } = JSON.parse(found.stdout) as {
      filesystems?: Mount[];
    };
    return Array.isArray(filesystems) ? filesystems : null;
  } catch {
    return null;
  }
}

/** Whether every filesystem of /etc/fstab is mounted. A worker boots to SSH
 * without one that is not (ansible/ubuntu/tasks/power.yml), and systemd then
 * reports a healthy machine with no failed unit, so this is what says it. */
export async function mountsCheck(run: Runner): Promise<Check> {
  const id = 'worker:mounts';
  const declared = await mounts(run, ['--fstab', '--evaluate']);
  const mounted = await mounts(run, ['--kernel', '--list']);
  if (!declared || !mounted)
    return {
      id,
      status: 'warn',
      summary:
        'WORKER_MOUNTS_UNMEASURED: findmnt did not list the filesystems of this worker.',
      remedy: {
        action:
          'Run findmnt --fstab on the worker and repair what it reports in /etc/fstab, then rerun homelab check --workers.',
      },
    };
  const present = new Set(mounted.map(({ target }) => target));
  const missing = declared
    // Swap has no target, and "noauto" waits to be asked for.
    .filter(({ target }) => target.startsWith('/'))
    .map(({ target, options = '' }) => ({
      target: target.replace(/(?<=.)\/+$/, ''),
      options: options.split(','),
    }))
    .filter(({ target, options }) => {
      return !options.includes('noauto') && !present.has(target);
    });
  if (missing.length === 0)
    return {
      id,
      status: 'pass',
      summary: 'Every filesystem of /etc/fstab is mounted.',
    };
  return {
    id,
    // "nofail" says that the machine may do without it.
    status: missing.every(({ options }) => options.includes('nofail'))
      ? 'warn'
      : 'fail',
    summary: `WORKER_MOUNT_MISSING: ${missing
      .map(({ target }) => target)
      .join(', ')} of /etc/fstab not mounted.`,
    remedy: {
      action:
        'On the worker, see whether the disk is there (lsblk --fs) and why it was not mounted (journalctl --boot --priority err). Repair or replace it, run sudo mount --all, and restart what uses it.',
    },
  };
}
