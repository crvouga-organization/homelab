import policy from '../../ansible/ubuntu/policy.json';
import type { Check, Runner } from '../types';

const ID = 'worker:headless';

/** `worker:headless`: the worker boots to multi-user.target, runs no display
 * manager and has none of the desktop packages `tasks/headless.yml` removes.
 * Measures only; converge applies it. */
export async function headlessCheck(run: Runner): Promise<Check> {
  const [target, display, listed] = await Promise.all([
    run(['systemctl', 'get-default']),
    run(['systemctl', 'is-active', 'display-manager.service']),
    run([
      'dpkg-query',
      '-W',
      '-f=${Package}\t${db:Status-Abbrev}\n',
      ...policy.headless.removePackages,
    ]),
  ]);
  if (!target.ok)
    return {
      id: ID,
      status: 'warn',
      summary: 'The default boot target could not be read.',
    };
  const desktop = listed.stdout
    .split('\n')
    .map((line) => line.split('\t'))
    .filter(
      ([name, status]) =>
        policy.headless.removePackages.includes(name ?? '') &&
        status?.startsWith('ii')
    )
    .map(([name]) => name!);
  const found = [
    ...(target.stdout.trim() === 'multi-user.target'
      ? []
      : [`boots to ${target.stdout.trim() || 'an unknown target'}`]),
    ...(display.stdout.trim() === 'active' ? ['a display manager runs'] : []),
    ...(desktop.length ? [`desktop packages ${desktop.join(', ')}`] : []),
  ];
  if (found.length)
    return {
      id: ID,
      status: 'fail',
      summary: `WORKER_DESKTOP_PRESENT: ${found.join('; ')}.`,
      remedy: {
        action:
          'Run homelab converge: it boots the worker to multi-user.target, stops the display manager and removes the desktop packages ansible/ubuntu/policy.json names. A removal that would take more is refused with WORKER_DESKTOP_REMOVAL_REFUSED in the ubuntu:baseline output; a person decides about those packages.',
      },
    };
  return {
    id: ID,
    status: 'pass',
    summary:
      'Headless: boots to multi-user.target with no display manager and no desktop packages.',
  };
}
