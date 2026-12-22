/** An S3 service on this machine: enough of it for the pull store, with a
 * listing that comes in short pages.
 */
export interface FakeS3 {
  origin: string;
  /** What each object holds and when it was written, by `/bucket/key`. */
  objects: Map<string, { bytes: Uint8Array; modifiedAt: Date }>;
  stop: () => void;
}

export function fakeS3(pageSize: number): FakeS3 {
  const objects: FakeS3['objects'] = new Map();
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (request) => {
      const url = new URL(request.url);
      const path = decodeURIComponent(url.pathname);
      if (url.searchParams.has('list-type')) return page(path, url);
      if (request.method === 'PUT') {
        objects.set(path, {
          bytes: new Uint8Array(await request.arrayBuffer()),
          modifiedAt: new Date(),
        });
        return new Response(null, { headers: { ETag: '"stored"' } });
      }
      if (request.method === 'DELETE') {
        objects.delete(path);
        return new Response(null, { status: 204 });
      }
      const object = objects.get(path);
      if (!object) return new Response(null, { status: 404 });
      return new Response(Buffer.from(object.bytes));
    },
  });
  function page(path: string, url: URL): Response {
    const root = `${path.replace(/\/$/, '')}/`;
    const prefix = url.searchParams.get('prefix') ?? '';
    const after = url.searchParams.get('start-after') ?? '';
    const keys = [...objects.keys()]
      .filter((name) => name.startsWith(root))
      .map((name) => name.slice(root.length))
      .filter((key) => key.startsWith(prefix) && key > after)
      .sort();
    const contents = keys
      .slice(0, pageSize)
      .map(
        (key) =>
          `<Contents><Key>${key}</Key><LastModified>${objects.get(root + key)!.modifiedAt.toISOString()}</LastModified><Size>1</Size></Contents>`
      )
      .join('');
    return new Response(
      `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>fleet</Name><Prefix>${prefix}</Prefix><KeyCount>${Math.min(keys.length, pageSize)}</KeyCount><MaxKeys>${pageSize}</MaxKeys><IsTruncated>${keys.length > pageSize}</IsTruncated>${contents}</ListBucketResult>`,
      { headers: { 'Content-Type': 'application/xml' } }
    );
  }
  return {
    origin: `http://127.0.0.1:${server.port}`,
    objects,
    stop: () => void server.stop(true),
  };
}
