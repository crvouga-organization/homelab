import { join } from 'node:path';

/** Bun's cache for the packages a worker runs homelab with. Bun links what a
 * cache holds into every later checkout and never looks at it again, damaged
 * or not. So this is not the account's own (`~/.bun/install/cache`), which
 * every install of an agent writes to, and bootstrap/setup.ts fills it anew
 * whenever the toolchain is not ready.
 */
export const workerPackages = (home: string): string =>
  join(home, '.local/share/personal/fleet/packages');

/** Installs them into the checkout it runs in. The cache is named behind
 * `mise exec`, which sets the account's own (`[env]` in mise.toml).
 */
export const installWorkerPackages = (home: string): string[] => [
  'mise',
  'exec',
  '--locked',
  'bun',
  '--',
  'env',
  `BUN_INSTALL_CACHE_DIR=${workerPackages(home)}`,
  'bun',
  'install',
  '--frozen-lockfile',
];
