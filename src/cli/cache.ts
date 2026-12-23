import { timingSafeEqual } from 'node:crypto';
import type { Command } from 'commander';
import { z } from 'zod';
import { FleetUsageError } from '../errors';
import { secret } from '../fleet-config';
import type { CommandOutcome } from './contracts';

const token = z.string().regex(/^[a-zA-Z0-9_-]{32,128}$/);
const credentials = z
  .object({ reader: token, writer: token })
  .refine((c) => c.reader !== c.writer);
type Keys = z.infer<typeof credentials>;
type Artifact = { body: ArrayBuffer; tag: string; duration: string };
const reply = (status: number) => new Response(null, { status });

function matches(header: string, key: string) {
  const expected = Buffer.from('Bearer ' + key);
  const value = Buffer.from(header);
  return value.length === expected.length && timingSafeEqual(value, expected);
}

// One process per trust boundary. Keep only opaque, signed Turbo v8 artifacts.
// Turbo validates the tag with a key the cache never receives.
export function artifactCache(project: string, keys: Keys, capacity: number) {
  const entries = new Map<string, Artifact>();
  let bytes = 0;
  let uploads = 0;
  function read(hash: string, head: boolean) {
    const item = entries.get(hash);
    if (!item) return reply(404);
    entries.delete(hash);
    entries.set(hash, item);
    return new Response(head ? null : item.body, {
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(item.body.byteLength),
        'x-artifact-tag': item.tag,
        'x-artifact-duration': item.duration,
      },
    });
  }

  function store(hash: string, { body, tag, duration }: Artifact) {
    if (!body.byteLength || body.byteLength > capacity) return reply(413);
    // Recheck after reading: simultaneous publishers must never replace a hit.
    if (entries.has(hash)) return reply(200);
    while (bytes + body.byteLength > capacity || entries.size >= 4096) {
      const oldest = entries.entries().next().value;
      if (!oldest) return reply(413);
      entries.delete(oldest[0]);
      bytes -= oldest[1].body.byteLength;
    }
    entries.set(hash, { body, tag, duration });
    bytes += body.byteLength;
    return reply(200);
  }

  async function publish(request: Request, hash: string) {
    const tag = request.headers.get('x-artifact-tag') ?? '';
    const duration = request.headers.get('x-artifact-duration') ?? '0';
    if (!/^[A-Za-z0-9+/]{43}=$/.test(tag) || !/^\d{1,12}$/.test(duration))
      return reply(400);
    if (uploads >= 2) return reply(503);
    uploads++;
    try {
      const body = await request.arrayBuffer();
      return store(hash, { body, tag, duration });
    } finally {
      uploads--;
    }
  }

  function artifact(request: Request, hash: string, write: boolean) {
    switch (request.method) {
      case 'GET':
      case 'HEAD':
        return read(hash, request.method === 'HEAD');
      case 'PUT':
        return write ? publish(request, hash) : reply(403);
      default:
        return reply(405);
    }
  }

  return async (request: Request) => {
    const { pathname, searchParams } = new URL(request.url);
    const auth = request.headers.get('authorization') ?? '';
    const write = matches(auth, keys.writer);
    if (!write && !matches(auth, keys.reader)) return reply(401);
    if (searchParams.get('teamId') !== 'team_' + project) return reply(403);
    if (pathname === '/v8/artifacts/status' && request.method === 'GET')
      return Response.json({ status: 'enabled' });
    if (pathname === '/v8/artifacts/events' && request.method === 'POST')
      return reply(204);
    const hash = /^\/v8\/artifacts\/([a-f0-9]{16})$/.exec(pathname)?.[1];
    if (!hash) return reply(404);
    return artifact(request, hash, write);
  };
}

export function serveCache(
  port: number,
  fetch: ReturnType<typeof artifactCache>
) {
  return Bun.serve({
    hostname: '127.0.0.1',
    port,
    development: false,
    maxRequestBodySize: 32 * 1024 * 1024,
    idleTimeout: 15,
    fetch,
    error: () => reply(500),
  });
}

export function registerCache(
  program: Command,
  complete: (outcome: CommandOutcome) => void
) {
  program
    .command('cache')
    .description(
      'Preview or serve a temporary Turborepo remote cache on loopback'
    )
    .requiredOption('--project <id>', 'One project and trust boundary')
    .option('--port <port>', 'Loopback port', '9080')
    .option('--mib <size>', 'Maximum retained artifact MiB', '256')
    .option('--apply', 'Start serving until interrupted')
    .option('--yes', 'Confirm serving')
    .action(
      async (options: {
        project: string;
        port: string;
        mib: string;
        apply?: boolean;
        yes?: boolean;
      }) => {
        const config = z
          .object({
            project: z.string().regex(/^[a-z][a-z0-9-]{0,47}$/),
            port: z.coerce.number().int().min(1024).max(65535),
            mib: z.coerce.number().int().min(1).max(4096),
          })
          .safeParse(options);
        if (!config.success)
          throw new FleetUsageError(
            'Use a lowercase project slug, port 1024–65535 and 1–4096 MiB.'
          );
        const { project, port, mib } = config.data;
        const serving = Boolean(options.apply && options.yes);
        if (serving) {
          const raw = await secret('turbo-cache', project);
          const keys = credentials.safeParse(JSON.parse(raw ?? 'null'));
          if (!keys.success)
            throw new FleetUsageError(
              'Provide distinct Turbo cache reader and writer tokens for this project.'
            );
          serveCache(
            port,
            artifactCache(project, keys.data, mib * 1024 * 1024)
          );
        }
        complete({
          exitCode: 0,
          data: { version: 1, serving, project, port, mib },
        });
      }
    );
}
