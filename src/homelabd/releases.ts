/**
 * Finds the newest release of the source repository and puts it where a
 * worker keeps revisions: `<root>/revisions/<commit>`. The download is
 * verified by `installRelease` (digest, then the attestation of the release
 * workflow) before anything is unpacked, and a revision already on disk is
 * never fetched again.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { installRelease } from '../release-install';
import type { Runner } from '../types';

/** The version of the newest published release, or null when there is none
 * or GitHub cannot be reached (the next tick asks again).
 */
export async function latestVersion(
  repository: string,
  run: Runner
): Promise<string | null> {
  const result = await run(
    [
      'gh',
      'release',
      'view',
      '--repo',
      repository,
      '--json',
      'tagName',
      '--jq',
      '.tagName',
    ],
    { timeoutMs: 60_000 }
  );
  const tag = result.ok ? result.stdout.trim() : '';
  return /^v\d+\.\d+\.\d+$/.test(tag) ? tag.slice(1) : null;
}

export type Fetched =
  | { ok: true; version: string; revision: string; downloaded: boolean }
  | { ok: false; code: string };

/** The commit a release was published from. */
export function releaseRevision(root: string): string | null {
  try {
    const manifest = JSON.parse(
      readFileSync(join(root, 'package.json'), 'utf8')
    ) as { gitHead?: unknown };
    const head = manifest.gitHead;
    return typeof head === 'string' && /^[a-f0-9]{40}$/.test(head)
      ? head
      : null;
  } catch {
    return null;
  }
}

/** Fetch `version` into `<root>/revisions/<commit>`. */
export function fetchRevision(input: {
  root: string;
  repository: string;
  version: string;
  dependencies?: boolean;
  /** The commit of each revision already on disk, by release version. */
  known?: ReadonlyMap<string, string>;
  run?: (command: string[], cwd: string) => boolean;
}): Fetched {
  const have = input.known?.get(input.version);
  if (have && existsSync(join(input.root, 'revisions', have, 'package.json')))
    return {
      ok: true,
      version: input.version,
      revision: have,
      downloaded: false,
    };
  let revision: string | null = null;
  const installed = installRelease({
    name: 'homelab',
    prefix: input.root,
    version: input.version,
    repository: input.repository,
    dependencies: input.dependencies !== false,
    ...(input.run ? { run: input.run } : {}),
    place: (unpacked) => {
      revision = releaseRevision(unpacked);
      return revision === null ? null : join(input.root, 'revisions', revision);
    },
  });
  if (!installed.ok) return installed;
  return revision === null
    ? { ok: false, code: 'RELEASE_INSTALL_FAILED' }
    : {
        ok: true,
        version: installed.version,
        revision,
        downloaded: true,
      };
}
