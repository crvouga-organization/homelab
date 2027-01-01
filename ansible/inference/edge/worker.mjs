/* global AbortSignal, Response, TextDecoder, URL, fetch, setTimeout, clearTimeout */
const MAX_BODY = 16 * 1024 * 1024;
const NODE_ID = /^[a-z][a-z0-9-]{0,62}$/;
const responseHeaders = { 'Cache-Control': 'no-store, no-transform' };
const serving = new Set(['healthy', 'degraded', 'busy']);

function json(data, status = 200) {
  return Response.json(data, { status, headers: responseHeaders });
}

function error(status, message) {
  const reply = json({ error: { message, code: status } }, status);
  if (status === 429 || status >= 500) reply.headers.set('Retry-After', '5');
  return reply;
}

async function readRequest(request) {
  if (!request.body) throw new Error('Missing body');
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let text = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) return JSON.parse(text + decoder.decode());
    size += value.byteLength;
    if (size > MAX_BODY) {
      await reader.cancel();
      throw new RangeError('Request is too large');
    }
    text += decoder.decode(value, { stream: true });
  }
}

function origins(env, fetchOrigin) {
  const settings = JSON.parse(env.ORIGINS);
  const tokens = JSON.parse(env.ORIGIN_TOKENS);
  if (!env.ACCESS_CLIENT_ID || !env.ACCESS_CLIENT_SECRET) {
    throw new Error('Missing Access credential');
  }
  return Object.entries(settings).map(([id, endpoint]) => {
    const url = new URL(endpoint);
    const token = tokens[id];
    if (
      !NODE_ID.test(id) ||
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.port ||
      url.pathname !== '/' ||
      url.search ||
      url.hash ||
      typeof token !== 'string' ||
      token.length < 32
    ) {
      throw new Error('Invalid origin configuration');
    }
    return {
      id,
      fetchOrigin,
      url: url.origin,
      headers: {
        Authorization: `Bearer ${token}`,
        'CF-Access-Client-Id': env.ACCESS_CLIENT_ID,
        'CF-Access-Client-Secret': env.ACCESS_CLIENT_SECRET,
      },
    };
  });
}

async function status(origin) {
  const { fetchOrigin } = origin;
  try {
    const reply = await fetchOrigin(origin.url + '/status', {
      headers: origin.headers,
      redirect: 'error',
      signal: AbortSignal.timeout(2000),
    });
    if (!reply.ok) {
      await reply.body?.cancel();
      return [];
    }
    const data = await reply.json();
    if (data.node !== origin.id || !Array.isArray(data.models)) return [];
    const age = Date.now() / 1000 - data.sampledAt;
    if (
      !serving.has(data.health) ||
      !Number.isFinite(data.sampledAt) ||
      age < -5 ||
      age >= 45
    )
      return [];
    return data.models
      .filter((model) => serving.has(model.health))
      .map((model) => ({
        ...model,
        origin,
        rented: data.rented === true,
        hourlyRate: data.hourlyRate,
        currency: data.currency,
        busy: data.health === 'busy' || model.health === 'busy',
        degraded: data.health === 'degraded' || model.health === 'degraded',
      }));
  } catch {
    return [];
  }
}

async function parseChat(request) {
  let body;

  try {
    body = await readRequest(request);
  } catch (failure) {
    return failure instanceof RangeError
      ? error(413, 'Request is too large')
      : error(400, 'Invalid JSON');
  }
  if (typeof body?.model !== 'string')
    return error(400, 'Invalid chat request');
  const limits = [body.max_completion_tokens, body.max_tokens].filter(
    (value) => value !== undefined
  );
  const [limit = 1] = limits;
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limits.length > 1 ||
    (Object.hasOwn(body, 'stream') && typeof body.stream !== 'boolean')
  ) {
    return error(400, 'Invalid chat request');
  }
  return { body, limit };
}

function discoveryReply(models) {
  const aliases = new Map();
  for (const model of models) {
    if (!aliases.has(model.id)) aliases.set(model.id, []);
    aliases.get(model.id).push(model.origin.id);
  }
  return json({
    object: 'list',
    data: [...aliases]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, nodes]) => ({
        id,
        object: 'model',
        created: 0,
        owned_by: 'homelab',
        homelab: { ready_nodes: nodes.sort() },
      })),
  });
}

function compatibleModels(models, { body, limit }) {
  return models.filter(
    (model) =>
      model.id === body.model &&
      (!body.tools?.length || model.tools) &&
      limit < model.context
  );
}

function candidatesFor(compatible, queued = false) {
  const ranked = compatible
    .filter((model) =>
      queued
        ? model.busy || model.active >= model.slots
        : !model.busy && model.active < model.slots
    )
    .map((model) => ({ ...model, tie: Math.random() }))
    .sort(
      (a, b) =>
        Number(a.reclaim === true) - Number(b.reclaim === true) ||
        Number(a.degraded) - Number(b.degraded) ||
        Number(a.rented) - Number(b.rented) ||
        Number(b.loaded) - Number(a.loaded) ||
        a.active / a.slots - b.active / b.slots ||
        b.tokensPerSecond - a.tokensPerSecond ||
        a.tie - b.tie
    );
  // Price only reorders equally available rentals in the same currency.
  // A pairwise sort comparing prices conditionally would be non-transitive.
  const groups = new Map();
  for (const [index, model] of ranked.entries()) {
    if (!model.rented || !model.currency || !Number.isFinite(model.hourlyRate))
      continue;
    const group = JSON.stringify([
      !!model.reclaim,
      model.degraded,
      model.currency,
    ]);
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(index);
  }
  for (const indexes of groups.values()) {
    const sorted = indexes
      .map((i) => ranked[i])
      .sort((a, b) => a.hourlyRate - b.hourlyRate);
    indexes.forEach((i, j) => {
      ranked[i] = sorted[j];
    });
  }
  return ranked;
}

function backoff(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
    if (signal?.aborted) done();
  });
}

async function chat(request, available, input, pause) {
  // Recheck capacity across the origin's 15-second failure cooldown. Keep
  // individual HTTP requests within proxy limits and let callers renew them.
  let failure;
  let compatible;
  for (const delay of [0, 500, 1000, 2000, 4000, 8000, 8000]) {
    if (delay) await pause(delay * (1 + Math.random() / 4), request.signal);
    request.signal.throwIfAborted();
    const models = (await Promise.all(available.map(status))).flat();
    compatible = compatibleModels(models, input);
    for (const candidate of candidatesFor(compatible)) {
      request.signal.throwIfAborted();
      const { reply, outcome } = await dispatch(
        request,
        candidate,
        input.body,
        { retry: !!failure }
      );
      if (request.signal.aborted || outcome === 'answered') return reply;
      if (outcome === 'refused') continue;
      // Limit actual failed generations to two, even across readiness
      // refreshes. A single-node fleet gets a second chance as well.
      if (failure) return reply;
      failure = reply;
    }
  }
  if (failure) return failure;
  // A CUDA startup can take minutes. Once other replicas have had a chance,
  // let a single busy origin hold the stream and enforce its own queue cap.
  const [waiting] = candidatesFor(compatible, true);
  if (waiting && input.body.stream) {
    request.signal.throwIfAborted();
    const result = await dispatch(request, waiting, input.body, { wait: true });
    return result.reply;
  }
  return compatible.length
    ? error(429, 'All eligible placements are busy')
    : error(503, 'No ready placement');
}

// What a refusal means for the next worker. Any 5xx may come from the worker or
// from the tunnel before it, but after a timeout another would take as long.
function outcomeOf({ status, headers }) {
  if (
    [429, 503].includes(status) &&
    headers.get('X-Homelab-Admission') === 'rejected'
  )
    return 'refused';
  return status >= 500 && ![504, 524].includes(status) ? 'failed' : 'answered';
}

function admissionHeaders(reclaim, { wait, retry } = {}) {
  return {
    ...(reclaim === true && { 'X-Homelab-Reclaim': 'true' }),
    ...(wait && { 'X-Homelab-Wait': 'true' }),
    // The origin can recover after keepalives only on our first attempt.
    ...(retry && { 'X-Homelab-Retry': 'true' }),
  };
}

async function dispatch(request, { origin, reclaim }, body, options) {
  const { fetchOrigin } = origin;
  let reply;
  try {
    reply = await fetchOrigin(origin.url + '/v1/chat/completions', {
      method: 'POST',
      redirect: 'error',
      headers: {
        ...origin.headers,
        'Content-Type': 'application/json',
        ...admissionHeaders(reclaim, options),
      },
      body: JSON.stringify(body),
      signal: request.signal,
    });
  } catch {
    return {
      outcome: 'failed',
      reply: error(502, 'Origin connection interrupted'),
    };
  }
  if (!reply.ok) {
    await reply.body?.cancel();
    return {
      outcome: outcomeOf(reply),
      reply: error(
        [400, 413, 429, 503].includes(reply.status) ? reply.status : 502,
        {
          400: 'Invalid chat input or model context exceeded',
          413: 'Chat exceeds the origin request limit',
          429: 'Origin is busy',
          503: 'Origin is unavailable',
        }[reply.status] ?? 'Origin failed before answering'
      ),
    };
  }
  if (reply.headers.get('X-Homelab-Node') !== origin.id) {
    await reply.body?.cancel();
    return {
      outcome: 'answered',
      reply: error(502, 'Unexpected origin response'),
    };
  }
  return {
    outcome: 'answered',
    reply: new Response(reply.body, {
      headers: {
        ...responseHeaders,
        'Content-Type': body.stream ? 'text/event-stream' : 'application/json',
        'X-Homelab-Node': origin.id,
      },
    }),
  };
}

async function route(request, env, fetchOrigin, pause) {
  const path = new URL(request.url).pathname;
  const operation = request.method + ' ' + path;
  const discovery = operation === 'GET /v1/models';
  if (!discovery && operation !== 'POST /v1/chat/completions') {
    return error(404, 'Not Found');
  }
  if (
    env.ALLOW_ANONYMOUS !== 'true' &&
    (!env.CLIENT_TOKEN ||
      request.headers.get('Authorization') !== `Bearer ${env.CLIENT_TOKEN}`)
  ) {
    return error(401, 'Unauthorized');
  }
  let available = origins(env, fetchOrigin);
  const target = request.headers.get('X-Homelab-Node');
  if (target !== null) {
    available = available.filter((origin) => origin.id === target);
    if (!available.length) return error(404, 'Unknown node');
  }

  if (discovery)
    return discoveryReply((await Promise.all(available.map(status))).flat());
  const input = await parseChat(request);
  if (input instanceof Response) return input;
  return chat(request, available, input, pause);
}

export function createGateway(fetchOrigin = fetch, pause = backoff) {
  return {
    async fetch(request, env) {
      try {
        return await route(request, env, fetchOrigin, pause);
      } catch {
        return error(503, 'Gateway unavailable');
      }
    },
  };
}

export default createGateway();
