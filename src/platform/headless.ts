import policy from '../../ansible/ubuntu/policy.json';
import type { Check, Runner } from '../types';

const ID = 'worker:headless';

/** `worker:headless`: the worker boots to multi-user.target, runs no display
 * manager and has none of the desktop packages `tasks/headless.yml` removes.
 * Packages nothing needs any more warn: converge removes them, and between
 * two converges an update can leave some. Measures only; converge applies it. */
export async function headlessCheck(run: Runner): Promise<Check> {
  const [target, display, listed, orphans] = await Promise.all([
    run(['systemctl', 'get-default']),
    run(['systemctl', 'is-active', 'display-manager.service']),
    run([
      'dpkg-query',
      '-W',
      '-f=${Package}\t${db:Status-Abbrev}\n',
      ...policy.headless.removePackages,
    ]),
    run([
      'apt-get',
      '--simulate',
      '-o',
      'Debug::NoLocking=1',
      'autoremove',
      '--purge',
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
  const unneeded = orphans.ok
    ? orphans.stdout
        .split('\n')
        .filter((line) => /^(Remv|Purg) /.test(line))
        .map((line) => line.split(' ')[1]!)
    : [];
  if (unneeded.length)
    return {
      id: ID,
      status: 'warn',
      summary: `WORKER_PACKAGES_UNNEEDED: ${unneeded.length} packages nothing needs (${unneeded.slice(0, 5).join(', ')}${unneeded.length > 5 ? ', …' : ''}).`,
      remedy: {
        action:
          'Run homelab converge: it removes the packages nothing needs, keeping those ansible/ubuntu/policy.json protects or pins. A removal that would take more is refused with WORKER_ORPHAN_REMOVAL_REFUSED in the ubuntu:baseline output.',
      },
    };
  return {
    id: ID,
    status: 'pass',
    summary:
      'Headless: boots to multi-user.target with no display manager, no desktop packages and nothing installed that nothing needs.',
  };
}
