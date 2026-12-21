import { createHash, randomUUID } from 'node:crypto';
import { readFile, stat, unlink } from 'node:fs/promises';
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
