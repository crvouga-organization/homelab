import pLimit from 'p-limit';
import type { PullStore, StoredObject } from './store';
import {
  bundleObjectKey,
  DEPLOYMENTS_PREFIX,
  manifestObjectKey,
  parseCurrentPointer,
  parseDeploymentManifest,
  CURRENT_DEPLOYMENT_OBJECT,
  type CurrentDeploymentPointer,
} from './types';

/** The latest deployment of this many revisions stays in the bucket. */
const KEPT_REVISIONS = 5;
/** Nothing younger is removed: another publisher (the manager, or the
 * anchor) may have uploaded it and not named it in the pointer yet.
 */
const SETTLED_MS = 24 * 60 * 60 * 1000;

const MANIFEST = new RegExp(`^${DEPLOYMENTS_PREFIX}/[a-f0-9]{64}\\.json$`);
const BUNDLE = new RegExp(
  `^${DEPLOYMENTS_PREFIX}/bundles/[a-f0-9]{40}\\.bundle$`
);

/** Removes the deployments no worker will read again, and the bundles none
 * of the others names. Kept are the one the pointer names, the one it named
 * before, and the latest of each of the last few revisions. Call it after
 * the pointer was written.
 */
export async function pruneDeployments(
  store: PullStore,
  current: CurrentDeploymentPointer,
  previous: CurrentDeploymentPointer | null,
  now: Date
): Promise<void> {
  const objects = await store.list(`${DEPLOYMENTS_PREFIX}/`);
  const settled = ({ modifiedAt }: StoredObject): boolean =>
    now.getTime() - modifiedAt.getTime() >= SETTLED_MS;
  const named = previous ? [current, previous] : [current];
  const kept = new Set(
    named.flatMap(({ deploymentId, revision }) => [
      manifestObjectKey(deploymentId),
      bundleObjectKey(revision),
    ])
  );
  const revisions = new Set(named.map(({ revision }) => revision));
  const manifests = objects
    .filter(({ key }) => MANIFEST.test(key))
    .sort((a, b) => b.modifiedAt.getTime() - a.modifiedAt.getTime());
  for (const object of manifests) {
    const young = !settled(object);
    if (!young && revisions.size >= KEPT_REVISIONS) continue;
    const manifest = parseDeploymentManifest(await store.readText(object.key));
    if (!manifest || (!young && revisions.has(manifest.revision))) continue;
    revisions.add(manifest.revision);
    kept.add(object.key).add(manifest.bundleKey);
  }
  const unused = objects.filter(
    (object) =>
      (MANIFEST.test(object.key) || BUNDLE.test(object.key)) &&
      !kept.has(object.key) &&
      settled(object)
  );
  // Somebody else published meanwhile: what they named is theirs to judge.
  const pointer = parseCurrentPointer(
    await store.readText(CURRENT_DEPLOYMENT_OBJECT)
  );
  if (pointer?.deploymentId !== current.deploymentId) return;
  const limit = pLimit(8);
  await Promise.all(unused.map(({ key }) => limit(() => store.delete(key))));
}
