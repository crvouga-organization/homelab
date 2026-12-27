import { readFile, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import pWaitFor from 'p-wait-for';
import { atomicWriteFile } from './atomic-write';
import { pruneDeployments } from './prune';
import type { Bucket } from '../state/bucket';
import { idsOf } from '../../bootstrap/worker-renames';
import {
  buildDeploymentManifest,
  bundleObjectKey,
  CURRENT_DEPLOYMENT_OBJECT,
  manifestObjectKey,
  parseCurrentPointer,
  parseDeploymentManifest,
  parseWorkerStatus,
  staleVerification,
  sha256Hex,
  workerStatusObjectKey,
  type CurrentDeploymentPointer,
  type DeploymentSpec,
  type WorkerDeploymentManifest,
  type WorkerPullStatus,
} from './types';

export interface StoredObject {
  key: string;
  modifiedAt: Date;
}

/** Object store abstraction backed by an S3-compatible bucket or a directory. */
export interface PullStore {
  exists: (key: string) => Promise<boolean>;
  readText: (key: string) => Promise<string | null>;
  readBytes: (key: string) => Promise<Uint8Array | null>;
  writeText: (key: string, text: string, contentType?: string) => Promise<void>;
  writeBytes: (
    key: string,
    bytes: Uint8Array,
    contentType?: string
  ) => Promise<void>;
  /** Every object whose key starts with `prefix`, which ends in a slash. */
  list: (prefix: string) => Promise<StoredObject[]>;
  /** Removing an object that is not there succeeds. */
  delete: (key: string) => Promise<void>;
}

/** How long the bucket has to answer: a request that hangs would hold the
 * operation lock until the unit's own limit ends the run.
 */
export interface StoreDeadlines {
  /** One small document, or whether an object is there. */
  documentMs: number;
  /** One bundle, or a listing of many pages. */
  bundleMs: number;
}
const DEADLINES: StoreDeadlines = { documentMs: 60_000, bundleMs: 600_000 };

/** Creates a PullStore for the configured S3 or directory bucket. */
export function pullStore(
  bucket: Bucket | null,
  deadlines: StoreDeadlines = DEADLINES
): PullStore | null {
  if (!bucket) return null;
  return bucket.kind === 'directory'
    ? directoryPullStore(bucket.path)
    : bounded(s3PullStore(bucket), deadlines);
}

/** Bun's S3 client takes no deadline and cannot be cancelled, so a request
 * that passed it is left behind: a process that ends must exit explicitly.
 */
async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`The bucket did not answer within ${ms / 1000} s`));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function bounded(
  store: PullStore,
  { documentMs, bundleMs }: StoreDeadlines
): PullStore {
  return {
    exists: (key) => within(documentMs, store.exists(key)),
    readText: (key) => within(documentMs, store.readText(key)),
    readBytes: (key) => within(bundleMs, store.readBytes(key)),
    writeText: (...args) => within(documentMs, store.writeText(...args)),
    writeBytes: (...args) => within(bundleMs, store.writeBytes(...args)),
    list: (prefix) => within(bundleMs, store.list(prefix)),
    delete: (key) => within(documentMs, store.delete(key)),
  };
}

function directoryPullStore(root: string): PullStore {
  const pathOf = (key: string) => join(root, key);
  const write = (key: string, data: string | Uint8Array) =>
    atomicWriteFile(pathOf(key), data);
  return {
    exists: async (key) =>
      stat(pathOf(key))
        .then((info) => info.isFile())
        .catch(() => false),
    readText: (key) =>
      readFile(pathOf(key), 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      }),
    readBytes: (key) =>
      readFile(pathOf(key))
        .then((buf) => new Uint8Array(buf))
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return null;
          throw error;
        }),
    writeText: (key, text) => write(key, text),
    writeBytes: (key, bytes) => write(key, bytes),
    list: async (prefix) => {
      const names = await readdir(pathOf(prefix), { recursive: true }).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return [];
          throw error;
        }
      );
      const found = await Promise.all(
        names.map(async (name) => {
          const key = `${prefix}${name}`;
          // One that is gone by now is not in the bucket.
          const info = await stat(pathOf(key)).catch(() => null);
          return info?.isFile() ? [{ key, modifiedAt: info.mtime }] : [];
        })
      );
      return found.flat();
    },
    delete: (key) => rm(pathOf(key), { force: true }),
  };
}

function s3PullStore(bucket: Extract<Bucket, { kind: 's3' }>): PullStore {
  const client = new Bun.S3Client({
    bucket: bucket.bucket,
    ...(bucket.endpoint ? { endpoint: bucket.endpoint } : {}),
    ...(bucket.region ? { region: bucket.region } : {}),
    ...(bucket.accessKeyId && bucket.secretAccessKey
      ? {
          accessKeyId: bucket.accessKeyId,
          secretAccessKey: bucket.secretAccessKey,
        }
      : {}),
  });
  const fileOf = (key: string) => client.file(`${bucket.prefix}/${key}`);
  return {
    exists: (key) => fileOf(key).exists(),
    readText: async (key) => {
      const file = fileOf(key);
      return (await file.exists()) ? file.text() : null;
    },
    readBytes: async (key) => {
      const file = fileOf(key);
      return (await file.exists()) ? new Uint8Array(await file.bytes()) : null;
    },
    writeText: async (key, text, contentType = 'application/json') => {
      await fileOf(key).write(text, { type: contentType });
    },
    writeBytes: async (
      key,
      bytes,
      contentType = 'application/octet-stream'
    ) => {
      await fileOf(key).write(bytes, { type: contentType });
    },
    list: async (prefix) => {
      const objects: StoredObject[] = [];
      let startAfter: string | undefined;
      do {
        const page = await client.list({
          prefix: `${bucket.prefix}/${prefix}`,
          ...(startAfter ? { startAfter } : {}),
        });
        const contents = page.contents ?? [];
        for (const { key, lastModified } of contents)
          objects.push({
            key: key.slice(bucket.prefix.length + 1),
            modifiedAt: lastModified ? new Date(lastModified) : new Date(),
          });
        startAfter = page.isTruncated ? contents.at(-1)?.key : undefined;
      } while (startAfter);
      return objects;
    },
    delete: (key) => fileOf(key).delete(),
  };
}

export interface PublishResult {
  manifest: WorkerDeploymentManifest;
  pointer: CurrentDeploymentPointer;
  bundleUploaded: boolean;
  /** Whether the deployments no longer needed could be removed. */
  pruned: boolean;
}

const holdsBundle = async (
  store: PullStore,
  key: string,
  digest: string
): Promise<boolean> => {
  const bytes = await store.readBytes(key);
  return bytes !== null && sha256Hex(bytes) === digest;
};

/** Publishes a complete deployment to the bucket in safe order:
 * 1. Content-addressed Git snapshot bundle (skipped when already uploaded).
 * 2. Immutable deployment manifest.
 * 3. Atomic current pointer (updated last so workers never see partial state).
 * Then removes older deployments, which never fails the publication.
 */
export async function publishDeployment(
  store: PullStore,
  spec: Omit<DeploymentSpec, 'bundleSha256'> & {
    bundleBytes: Uint8Array;
    bundleSha256?: string;
    pinned?: boolean;
  },
  now = new Date()
): Promise<PublishResult> {
  const bundleSha256 = spec.bundleSha256 ?? sha256Hex(spec.bundleBytes);
  const bundleKey = bundleObjectKey(spec.revision);
  // A pointer that cannot be read is replaced like any other. What it does
  // not name may be about to be pruned by another publisher: written again,
  // it is too young for that.
  const previous = await readCurrentPointer(store).catch(() => null);
  const bundleUploaded =
    previous?.revision !== spec.revision ||
    !(await holdsBundle(store, bundleKey, bundleSha256));
  if (bundleUploaded)
    await store.writeBytes(
      bundleKey,
      spec.bundleBytes,
      'application/octet-stream'
    );
  const manifest = buildDeploymentManifest(
    { ...(await addressed(store, spec)), bundleSha256 },
    now
  );
  const manifestKey = manifestObjectKey(manifest.id);
  const existingManifest = parseDeploymentManifest(
    await store.readText(manifestKey)
  );
  const published = existingManifest?.id === manifest.id;
  if (!published || previous?.deploymentId !== manifest.id) {
    await store.writeText(
      manifestKey,
      JSON.stringify(published ? existingManifest : manifest, null, 2) + '\n',
      'application/json'
    );
  }
  const pointer: CurrentDeploymentPointer = {
    version: 1,
    deploymentId: manifest.id,
    revision: manifest.revision,
    publishedAt: manifest.publishedAt,
    ...(spec.pinned ? { pinned: true as const } : {}),
  };
  await store.writeText(
    CURRENT_DEPLOYMENT_OBJECT,
    JSON.stringify(pointer, null, 2) + '\n',
    'application/json'
  );
  const pruned = await pruneDeployments(store, pointer, previous, now).then(
    () => true,
    () => false
  );
  return { manifest, pointer, bundleUploaded, pruned };
}

/** A deployment that names its workers by the ids they answer to. A renamed
 * worker compares the manifest with the id it was last converged under, and
 * the release it runs may know nothing of renames: as the canary it is named
 * by the old id until it has reported under the new one, and a list names it
 * by both.
 */
async function addressed<
  T extends Pick<
    DeploymentSpec,
    'config' | 'canary' | 'parkedWorkers' | 'targetWorkers'
  >,
>(store: PullStore, spec: T): Promise<T> {
  const both = (ids: string[]) => [
    ...new Set(ids.flatMap((id) => idsOf(spec.config, id))),
  ];
  const [to, from] = spec.canary ? idsOf(spec.config, spec.canary) : [];
  const canary =
    to && from && !(await readWorkerStatus(store, to).catch(() => null))
      ? from
      : to;
  return {
    ...spec,
    parkedWorkers: both(spec.parkedWorkers),
    ...(spec.targetWorkers ? { targetWorkers: both(spec.targetWorkers) } : {}),
    ...(canary ? { canary } : {}),
  };
}

/** Publishes the current deployment again with another configuration: the
 * same revision, from the bundle that is in the bucket. Null when there is no
 * whole deployment to start from. A running agent turn is kept.
 */
export async function republishConfiguration(
  store: PullStore,
  config: string,
  now = new Date()
): Promise<PublishResult | null> {
  const pointer = await readCurrentPointer(store);
  const manifest =
    pointer && (await readDeploymentManifest(store, pointer.deploymentId));
  const bundleBytes = manifest && (await store.readBytes(manifest.bundleKey));
  if (!bundleBytes || sha256Hex(bundleBytes) !== manifest.bundleSha256)
    return null;
  return publishDeployment(
    store,
    {
      revision: manifest.revision,
      sourceRepository: manifest.sourceRepository,
      config,
      ...(manifest.clientSettings === undefined
        ? {}
        : { clientSettings: manifest.clientSettings }),
      restartBusy: false,
      allowMiseDowngrade: false,
      parkedWorkers: manifest.parkedWorkers,
      ...(manifest.canary ? { canary: manifest.canary } : {}),
      ...(pointer.pinned ? { pinned: true } : {}),
      bundleBytes,
      bundleSha256: manifest.bundleSha256,
    },
    now
  );
}

export const readCurrentPointer = async (
  store: PullStore
): Promise<CurrentDeploymentPointer | null> => {
  const text = await store.readText(CURRENT_DEPLOYMENT_OBJECT);
  const value = parseCurrentPointer(text);
  if (text !== null && !value)
    throw new Error('Invalid pull report in storage');
  return value;
};

export const readDeploymentManifest = async (
  store: PullStore,
  deploymentId: string
): Promise<WorkerDeploymentManifest | null> => {
  const manifest = parseDeploymentManifest(
    await store.readText(manifestObjectKey(deploymentId))
  );
  return manifest?.id === deploymentId ? manifest : null;
};

export const readWorkerStatus = async (
  store: PullStore,
  node: string
): Promise<WorkerPullStatus | null> => {
  const text = await store.readText(workerStatusObjectKey(node));
  const value = parseWorkerStatus(text);
  if (text !== null && value?.node !== node)
    throw new Error('Invalid pull report in storage');
  return value;
};

/** A worker's latest report under any id it goes by in `configuration`, as
 * the report of the declared one: a renamed worker reports under its old id
 * until its pull has rewritten it.
 */
export async function readWorkerReport(
  store: PullStore,
  node: string,
  configuration: unknown
): Promise<WorkerPullStatus | null> {
  const reports = await Promise.all(
    idsOf(configuration, node).map((id) => readWorkerStatus(store, id))
  );
  const latest = reports
    .flatMap((report) => report ?? [])
    .sort((a, b) => Date.parse(b.verifiedAt) - Date.parse(a.verifiedAt))[0];
  return latest ? { ...latest, node } : null;
}

export async function writeWorkerStatus(
  store: PullStore,
  status: WorkerPullStatus
): Promise<void> {
  await store.writeText(
    workerStatusObjectKey(status.node),
    JSON.stringify(status, null, 2) + '\n',
    'application/json'
  );
}

export interface WaitOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  canary?: string;
  /** The configuration deployed, which says who was renamed. */
  configuration?: string;
  onStatus?: (node: string, status: WorkerPullStatus) => void;
}

/** Waits for enrolled workers to pull and report convergence for deploymentId. */
export async function waitForWorkers(
  store: PullStore,
  deploymentId: string,
  nodes: string[],
  options: WaitOptions = {}
): Promise<{
  reports: Map<string, WorkerPullStatus | null>;
  supersededBy: CurrentDeploymentPointer | null;
}> {
  let supersededBy: CurrentDeploymentPointer | null = null;
  const results = new Map<string, WorkerPullStatus | null>(
    nodes.map((node) => [node, null])
  );
  const settled = new Set<string>();

  await pWaitFor(
    async () => {
      const pendingNodes = nodes.filter((node) => !settled.has(node));
      if (pendingNodes.length === 0) return true;
      const fetched = await Promise.all(
        pendingNodes.map(async (node) => ({
          node,
          status: await readWorkerReport(
            store,
            node,
            options.configuration
          ).catch(() => null),
        }))
      );
      // The anchor can publish even while the manager holds its local lock.
      // Check after reading receipts so a replacement during this poll wins.
      const current = await readCurrentPointer(store).catch(() => null);
      if (current && current.deploymentId !== deploymentId) {
        supersededBy = current;
        return true;
      }
      let canaryFailed = false;
      for (const { node, status } of fetched) {
        if (
          status?.deploymentId === deploymentId &&
          !staleVerification(status.verifiedAt)
        ) {
          results.set(node, status);
          settled.add(node);
          options.onStatus?.(node, status);
          if (options.canary === node && !status.ok) canaryFailed = true;
        }
      }
      return canaryFailed || settled.size === nodes.length;
    },
    {
      interval: options.pollIntervalMs ?? 3_000,
      timeout: options.timeoutMs ?? 300_000,
    }
  ).catch(() => undefined);

  return { reports: results, supersededBy };
}
