import { expect } from 'bun:test';
import { fleet } from '../../../src/fleet-config';
import type { DataTable } from '../../support/gherkin';
import { fleetSync, type FleetSyncWorld } from '../support/world';

interface Edge {
  attempts: string[];
  reclaims: string[];
  options: Record<string, string>;
  fetchOrigin: typeof fetch;
  failures: Map<string, { status: number; admission: string }>;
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
  'the Cloudflare gateway has these ready replicas:',
  (world, replicas: DataTable) => {
    const placements = replicas.hashes();
    const origins = Object.fromEntries(
      placements.map((row) => [
        row['worker'],
        `https://${row['worker']}.example.org`,
      ])
    );
    const failures: Edge['failures'] = new Map();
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
        return Response.json({
          node: worker,
          models: placements
            .filter((row) => row['worker'] === worker)
            .map((row) => ({
              id: row['model'],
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
      if (new Headers(init?.headers).get('X-Homelab-Reclaim') === 'true')
        reclaims.push(worker);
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
      reclaims,
      failures,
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

Given('the Cloudflare gateway requires an API key', (world) => {
  const { options } = edges.get(world)!;
  options['ALLOW_ANONYMOUS'] = 'false';
  options['CLIENT_TOKEN'] = 'k'.repeat(32);
});

async function send(world: FleetSyncWorld, request: Request) {
  const edge = edges.get(world)!;
  const entrypoint = '../../../ansible/inference/edge/worker.mjs';
  const worker = (await import(entrypoint)) as {
    createGateway: (fetchOrigin: typeof fetch) => {
      fetch: (request: Request, env: Edge['options']) => Promise<Response>;
    };
  };
  edge.response = await worker
    .createGateway(edge.fetchOrigin)
    .fetch(request, edge.options);
}

When(
  'the Cloudflare gateway receives a streaming chat request for {string}',
  async (world, model: string) => {
    await send(
      world,
      new Request('https://gateway.example.org/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({ model, stream: true }),
      })
    );
  }
);

When(
  'the Cloudflare gateway receives a model discovery request',
  async (world) => {
    await send(world, new Request('https://gateway.example.org/v1/models'));
  }
);

When('a browser opens the Cloudflare gateway', async (world) => {
  await send(world, new Request('https://gateway.example.org/'));
});

Then(
  'the Cloudflare gateway answers with a page that runs only its own script',
  async (world) => {
    const response = edges.get(world)!.response!;
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe(
      'text/html; charset=utf-8'
    );
    const policy = response.headers.get('Content-Security-Policy')!;
    const nonce = /script-src 'nonce-([^']+)'/.exec(policy)?.[1];
    const nonces: (string | null)[] = [];
    let source = '';
    await new HTMLRewriter()
      .on('script', {
        element: (script) => void nonces.push(script.getAttribute('nonce')),
        text: (chunk) => void (source += chunk.text),
      })
      .transform(response)
      .text();
    expect(nonces).toEqual([nonce!]);
    // The script is text to every other check, so prove that it parses.
    expect(source).toContain('/v1/chat/completions');
    new Bun.Transpiler({ loader: 'js' }).transformSync(source);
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
    expect(edges.get(world)!.attempts).toEqual(workers.split(','));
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
