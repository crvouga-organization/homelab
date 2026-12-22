import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir, rm, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { Runner } from './types';

/** Workers run one revision and never need history: the bundle holds only the
 * approved commit and its files (about a quarter of the full history), and the
 * receiving checkout is marked shallow at that commit. `git bundle create`
 * cannot cut history, so the v2 bundle is written directly: a header naming
 * the commit, then a pack of exactly its objects.
 */
const SNAPSHOT_BUNDLE = [
  'objects=$(git rev-list --objects --no-walk "$1") || exit 1',
  '{ printf \'# v2 git bundle\\n%s refs/personal-fleet/%s\\n\\n\' "$1" "$1"',
  'printf \'%s\\n\' "$objects" | git pack-objects --stdout -q; } >"$2"',
].join('\n');

/** Removes the bundles killed runs left in `root`: `bundleRevision` removes
 * its own in a `finally`, which such a run never reaches. A caller that does
 * not hold the lock of `root` names the age at which none can be in use.
 */
export async function sweepTransferBundles(
  root: string,
  olderThanMs = 0
): Promise<void> {
  for (const name of await readdir(root).catch(() => [] as string[])) {
    if (!/^transfer-[0-9a-f-]+\.bundle$/.test(name)) continue;
    const path = join(root, name);
    const info = olderThanMs ? await stat(path).catch(() => null) : null;
    if (info && Date.now() - info.mtimeMs < olderThanMs) continue;
    await rm(path, { force: true });
  }
}

export interface RevisionBundle {
  revision: string;
  bytes: Uint8Array;
  /** The SHA-256 of `bytes`. */
  digest: string;
}

/** The snapshot of `revision`, from the clone at `source`; `root` holds the
 * file it is written through.
 */
export async function bundleRevision(
  {
    root,
    source,
    revision,
  }: { root: string; source: string; revision: string },
  run: Runner
): Promise<RevisionBundle | null> {
  const path = join(root, `transfer-${randomUUID()}.bundle`);
  try {
    const bundled = await run(
      ['sh', '-c', SNAPSHOT_BUNDLE, 'bundle', revision, path],
      { cwd: source, timeoutMs: 120_000 }
    );
    if (!bundled.ok || (await stat(path)).size > 512 * 1024 * 1024) return null;
    const bytes = await readFile(path);
    return {
      revision,
      bytes,
      digest: createHash('sha256').update(bytes).digest('hex'),
    };
  } finally {
    await unlink(path).catch(() => undefined);
  }
}
