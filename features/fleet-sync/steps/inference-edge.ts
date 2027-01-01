import { expect } from 'bun:test';
import { fleet } from '../../../src/fleet-config';
import type { DataTable } from '../../support/gherkin';
import { fleetSync, type FleetSyncWorld } from '../support/world';

interface Edge {
  attempts: string[];
  retries: string[];
  waits: number;
  released: number;
  recoverAfter?: number;
  unavailableUntil?: number;
  cancelDuringWait?: boolean;
  reclaims: string[];
  queued: string[];
  options: Record<string, string>;
  fetchOrigin: typeof fetch;
  failures: Map<string, { status: number; admission: string }>;
  /** The workers whose connection breaks during generation. */
  broken: Set<string>;
  /** The worker that generates when the client leaves. */
  leavesAt?: string;
  client: AbortController;
  response?: Response;
}
const edges = new WeakMap<FleetSyncWorld, Edge>();
const invalid = new WeakMap<FleetSyncWorld, unknown>();
const { Given, When, Then } = fleetSync;

When('the fleet inference configuration is validated', (world) => {
  try {
    void fleet.services.inference;
  } catch (error) {
    invalid.set(world, error);
  }
});

Then(
  'the inference configuration is refused with {string}',
  (world, reason: string) => {
    expect(String(invalid.get(world))).toContain(reason);
  }
);

Given(
  /^the Cloudflare gateway has these (?:ready )?replicas:$/,
  (world, replicas: DataTable) => {
    const placements = replicas.hashes();
    const origins = Object.fromEntries(
      placements.map((row) => [
        row['worker'],
        `https://${row['worker']}.example.org`,
      ])
    );
    const failures: Edge['failures'] = new Map();
    const broken: Edge['broken'] = new Set();
    const client = new AbortController();
    const attempts: string[] = [];
    const reclaims: string[] = [];
    const fetchOrigin = async function (
      this: void,
      target: URL | RequestInfo,
      init?: RequestInit
    ) {
      expect(this).toBeUndefined();
      const url = new URL(String(target));
      const worker = url.hostname.split('.')[0]!;
      if (url.pathname === '/status') {
        const edge = edges.get(world)!;
        if (edge.waits < (edge.unavailableUntil ?? 0)) {
          const body = new ReadableStream({
            cancel() {
              edge.released++;
            },
          });
          return new Response(body, { status: 503 });
        }
        const rows = placements.filter((row) => row['worker'] === worker);
        const node = rows[0]!;
        return Response.json({
          node: worker,
          health:
            node['health'] === 'missing'
              ? undefined
              : node['health'] || 'healthy',
          sampledAt:
            node['age'] === 'missing'
              ? undefined
              : Date.now() / 1000 - Number(node['age'] ?? 0),
          rented: node['rented'] === 'true',
          hourlyRate: node['rate'] ? Number(node['rate']) : undefined,
          currency: node['currency'],
          models: rows.map((row) => ({
            id: row['model'],
            health:
              row['model health'] === 'missing'
                ? undefined
                : row['model health'] || row['health'] || 'healthy',
            loaded: row['loaded'] === 'true',
            ...(row['reclaim'] && { reclaim: row['reclaim'] === 'true' }),
            active: Number(row['active']),
            slots: Number(row['slots']),
            context: 1024,
            tools: false,
            tokensPerSecond: 0,
          })),
        });
      }
      expect(url.pathname).toBe('/v1/chat/completions');
      attempts.push(worker);
      if (new Headers(init?.headers).get('X-Homelab-Retry') === 'true')
        edges.get(world)!.retries.push(worker);
      if (new Headers(init?.headers).get('X-Homelab-Wait') === 'true')
        edges.get(world)!.queued.push(worker);
      if (new Headers(init?.headers).get('X-Homelab-Reclaim') === 'true')
        reclaims.push(worker);
      if (edges.get(world)!.leavesAt === worker) client.abort();
      init?.signal?.throwIfAborted();
      if (broken.has(worker)) throw new TypeError('Network connection lost.');
      const outcome = failures.get(worker);
      if (outcome && outcome.status !== 200) {
        return new Response(null, {
          status: outcome.status,
          headers: { 'X-Homelab-Admission': outcome.admission },
        });
      }
      return new Response('data: [DONE]\n\n', {
        headers: { 'X-Homelab-Node': worker },
      });
    } as typeof fetch;
    edges.set(world, {
      attempts,
      waits: 0,
      released: 0,
      queued: [],
      retries: [],
      reclaims,
      failures,
      broken,
      client,
      fetchOrigin,
      options: {
        ORIGINS: JSON.stringify(origins),
        ORIGIN_TOKENS: JSON.stringify(
          Object.fromEntries(
            Object.keys(origins).map((id) => [id, 'a'.repeat(32)])
          )
        ),
        ACCESS_CLIENT_ID: 'test-access-id',
        ACCESS_CLIENT_SECRET: 'test-access-secret',
        ALLOW_ANONYMOUS: 'true',
      },
    });
  }
);

Given(
  '{string} responds to generation with {int} and admission {string}',
  (world, worker: string, status: number, admission: string) => {
    edges.get(world)!.failures.set(worker, { status, admission });
  }
);

Given(
  'the connection to {string} breaks during generation',
  (world, worker: string) => {
    edges.get(world)!.broken.add(worker);
  }
);

Given('the client leaves while {string} generates', (world, worker: string) => {
  edges.get(world)!.leavesAt = worker;
});

Given('readiness is unavailable for {int} checks', (world, checks: number) => {
  edges.get(world)!.unavailableUntil = checks;
});

Then(
  'the gateway asks the client to retry after {int} seconds',
  (world, seconds: number) => {
    expect(edges.get(world)!.response!.headers.get('Retry-After')).toBe(
      String(seconds)
    );
  }
);

Given('the worker recovers after {int} waits', (world, waits: number) => {
  edges.get(world)!.recoverAfter = waits;
});

Then(
  'the gateway released {int} unavailable readiness responses',
  (world, count: number) => {
    expect(edges.get(world)!.released).toBe(count);
  }
);

Given('the client leaves during backoff', (world) => {
  edges.get(world)!.cancelDuringWait = true;
});

Then('the gateway made {int} backoff waits', (world, count: number) => {
  expect(edges.get(world)!.waits).toBe(count);
});

async function send(world: FleetSyncWorld, request: Request) {
  const edge = edges.get(world)!;
  const entrypoint = '../../../ansible/inference/edge/worker.mjs';
  const worker = (await import(entrypoint)) as {
    createGateway: (
      fetchOrigin: typeof fetch,
      pause: () => Promise<void>
    ) => {
      fetch: (request: Request, env: Edge['options']) => Promise<Response>;
    };
  };
  edge.response = await worker
    .createGateway(edge.fetchOrigin, () => {
      edge.waits++;
      if (edge.cancelDuringWait) edge.client.abort();
      if (edge.waits === edge.recoverAfter) {
        edge.failures.clear();
        edge.broken.clear();
      }
      return Promise.resolve();
    })
    .fetch(request, edge.options);
}

const chat = (
  world: FleetSyncWorld,
  model: string,
  worker?: string,
  stream = true
) =>
  send(
    world,
    new Request('https://gateway.example.org/v1/chat/completions', {
      method: 'POST',
      headers: worker ? { 'X-Homelab-Node': worker } : {},
      body: JSON.stringify({ model, stream }),
      signal: edges.get(world)!.client.signal,
    })
  );

When(
  'the Cloudflare gateway receives a non-streaming chat request for {string}',
  (world, model: string) => chat(world, model, undefined, false)
);

When(
  'the Cloudflare gateway receives a streaming chat request for {string}',
  (world, model: string) => chat(world, model)
);

When(
  'the Cloudflare gateway receives a streaming chat request for {string} on {string}',
  (world, model: string, worker: string) => chat(world, model, worker)
);

When(
  'the Cloudflare gateway receives a model discovery request',
  async (world) => {
    await send(world, new Request('https://gateway.example.org/v1/models'));
  }
);

Then(
  'the Cloudflare response is {int} and reports worker {string}',
  async (world, status: number, worker: string) => {
    const response = edges.get(world)!.response!;
    expect(response.status).toBe(status);
    expect(response.headers.get('X-Homelab-Node') ?? '').toBe(worker);
    if (worker) expect(await response.text()).toBe('data: [DONE]\n\n');
  }
);

Then(
  'the gateway sent generation requests in this order to {string}',
  (world, workers: string) => {
    expect(edges.get(world)!.attempts).toEqual(
      workers ? workers.split(',') : []
    );
  }
);

Then(
  'the gateway marked only the request to {string} as the final attempt',
  (world, worker: string) => {
    expect(edges.get(world)!.retries).toEqual([worker]);
  }
);

Then(
  'the gateway asked only {string} to queue the stream',
  (world, worker: string) => {
    expect(edges.get(world)!.queued).toEqual([worker]);
  }
);

Then(
  'the gateway let only {string} unload idle models',
  (world, workers: string) => {
    expect(edges.get(world)!.reclaims).toEqual(
      workers === '' ? [] : workers.split(',')
    );
  }
);

Then(
  'the Cloudflare model {string} lists ready workers {string}',
  async (world, id: string, workers: string) => {
    const response = edges.get(world)!.response!;
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: { id: string; homelab: unknown }[];
    };
    expect(body.data.find((model) => model.id === id)?.homelab).toEqual({
      ready_nodes: workers.split(','),
    });
  }
);
