/* global AbortSignal, Response, TextDecoder, URL, crypto, fetch */
const MAX_BODY = 1024 * 1024;
const NODE_ID = /^[a-z][a-z0-9-]{0,62}$/;
const responseHeaders = { 'Cache-Control': 'no-store, no-transform' };

// A page to try the models by hand. It calls the API below like any client, so
// it knows nothing a caller without it could not ask. The gateway is deployed
// as one module, so the page lives in it. No backslash, backtick or dollar
// brace inside.
const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Inference</title>
<style nonce="NONCE">
:root { color-scheme: light dark; --line: light-dark(#d9d9de, #34343a); --soft: light-dark(#65656d, #a0a0a8); --own: light-dark(#eef1f6, #24262c); }
* { box-sizing: border-box; }
body { margin: 0 auto; max-width: 760px; height: 100dvh; display: flex; flex-direction: column; padding: 12px; gap: 12px; font: 16px/1.5 system-ui, sans-serif; }
header, form { display: flex; gap: 8px; flex-wrap: wrap; align-items: end; }
label { display: grid; gap: 2px; font-size: 13px; color: var(--soft); flex: 1 1 160px; }
select, input, textarea, button { font: inherit; padding: 8px 10px; border: 1px solid var(--line); border-radius: 8px; background: transparent; color: inherit; min-width: 0; }
option { background: Canvas; color: CanvasText; }
textarea { flex: 1 1 200px; resize: vertical; }
button { cursor: pointer; }
button:disabled, select:disabled { opacity: .5; cursor: default; }
main { flex: 1; overflow-y: auto; display: flex; flex-direction: column; gap: 14px; }
article { white-space: pre-wrap; overflow-wrap: anywhere; }
.user { align-self: end; max-width: 85%; padding: 8px 12px; border-radius: 12px; background: var(--own); }
.call { font: 14px/1.5 ui-monospace, monospace; padding: 8px 12px; border: 1px solid var(--line); border-radius: 8px; margin: 6px 0; }
.check { display: flex; flex: none; gap: 6px; align-items: center; padding: 10px 0; }
details, .facts, #status { color: var(--soft); font-size: 14px; }
#status { min-height: 1.5em; margin: 0; }
[hidden] { display: none; }
</style>
</head>
<body>
<header>
<label>Model<select id="model"></select></label>
<label>Machine<select id="node"></select></label>
<label id="keybox" hidden>API key<input id="key" type="password" autocomplete="off"></label>
<label class="check" title="Offer the model a clock, a calculator and made-up weather"><input id="tools" type="checkbox">Demo tools</label>
<button id="refresh" type="button">Refresh</button>
<button id="clear" type="button">New chat</button>
</header>
<main id="chat"></main>
<p id="status" role="status"></p>
<form id="form">
<textarea id="text" rows="2" aria-label="Message" placeholder="Message" required></textarea>
<button id="send">Send</button>
<button id="stop" type="button" hidden>Stop</button>
</form>
<script nonce="NONCE">
const $ = (id) => document.getElementById(id);
const newline = String.fromCharCode(10);
const text = { type: 'string' };
const number = { type: 'number' };
// Run here in the page, so that a tool call can be seen from end to end.
const tools = {
  get_time: {
    description: 'Get the current date and time in a time zone',
    parameters: { timezone: { ...text, description: 'IANA name, such as Europe/Oslo' } },
    run: ({ timezone }) => ({ time: new Date().toLocaleString('en-GB', { timeZone: timezone, dateStyle: 'full', timeStyle: 'long' }) }),
  },
  calculate: {
    description: 'Calculate with two numbers',
    parameters: { a: number, operation: { ...text, enum: ['add', 'subtract', 'multiply', 'divide'] }, b: number },
    run: ({ a, operation, b }) => ({ result: { add: a + b, subtract: a - b, multiply: a * b, divide: a / b }[operation] }),
  },
  get_weather: {
    description: 'Get the current weather in a city',
    parameters: { city: text },
    run: ({ city }) => ({ city, celsius: 7, sky: 'light rain', note: 'made up by the test page' }),
  },
};
const offered = Object.entries(tools).map(([name, tool]) => ({
  type: 'function',
  function: {
    name,
    description: tool.description,
    parameters: { type: 'object', properties: tool.parameters, required: Object.keys(tool.parameters) },
  },
}));
let models = [];
let messages = [];
let running = null;

function headers() {
  const key = $('key').value.trim();
  return key ? { Authorization: 'Bearer ' + key } : {};
}
function add(parent, tag, name, text) {
  const node = document.createElement(tag);
  if (name) node.className = name;
  node.textContent = text || '';
  parent.append(node);
  return node;
}
function choose(select, values, first) {
  const before = select.value;
  select.replaceChildren();
  if (first) select.add(new Option(first, ''));
  for (const value of values) select.add(new Option(value, value));
  if (values.includes(before)) select.value = before;
}
function nodes() {
  const model = models.find((entry) => entry.id === $('model').value);
  choose($('node'), model ? model.homelab.ready_nodes : [], 'Any ready machine');
}
async function problem(reply) {
  if (reply.status === 401) $('keybox').hidden = false;
  const hint = {
    400: 'The request was refused. The chat may be longer than the model can read: start a new one.',
    401: 'An API key is needed.',
    429: 'Every machine with this model is busy. Try again in a moment.',
    503: 'No machine has room for this model right now' + ($('tools').checked ? ', or it is not set up for tools.' : '.'),
  }[reply.status];
  return new Error(hint || 'The gateway answered ' + reply.status + '.');
}
async function refresh() {
  $('status').textContent = 'Looking for ready models…';
  try {
    const reply = await fetch('/v1/models', { headers: headers() });
    if (!reply.ok) throw await problem(reply);
    models = (await reply.json()).data;
    choose($('model'), models.map((entry) => entry.id));
    nodes();
    $('status').textContent = models.length ? '' : 'No machine is ready to serve a model.';
  } catch (failure) {
    $('status').textContent = failure.message;
  }
}
function busy(on) {
  $('send').hidden = on;
  $('stop').hidden = !on;
  for (const id of ['model', 'node', 'tools', 'refresh', 'clear']) $(id).disabled = on;
}
async function* events(body) {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let rest = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) return;
    const lines = (rest + value).split(newline);
    rest = lines.pop();
    for (const line of lines) {
      const data = line.startsWith('data:') ? line.slice(5).trim() : '';
      if (data && data !== '[DONE]') yield JSON.parse(data);
    }
  }
}
function rate(count, speed) {
  return count + ' tokens' + (speed ? ' at ' + speed.toFixed(1) + '/s' : '');
}
function use(call) {
  try {
    return JSON.stringify(tools[call.function.name].run(JSON.parse(call.function.arguments)));
  } catch (failure) {
    return JSON.stringify({ error: failure.message });
  }
}
// One request and its streamed reply, as the message to keep in the chat.
async function complete(history) {
  const chat = $('chat');
  const turn = add(chat, 'section');
  const thinking = add(turn, 'details');
  thinking.hidden = true;
  add(thinking, 'summary', '', 'Thinking');
  const thought = add(thinking, 'article');
  const answer = add(turn, 'article');
  const facts = add(turn, 'div', 'facts');
  const started = performance.now();
  const seconds = () => ((performance.now() - started) / 1000).toFixed(1) + ' s';
  const clock = setInterval(() => {
    $('status').textContent = 'Waiting for the first word, ' + seconds() + '. A model that is not loaded yet takes longer.';
  }, 200);
  const target = $('node').value;
  const calls = [];
  let first = '';
  let cut = '';
  let timings = null;
  try {
    const reply = await fetch('/v1/chat/completions', {
      method: 'POST',
      signal: running.signal,
      headers: { 'Content-Type': 'application/json', ...headers(), ...(target && { 'X-Homelab-Node': target }) },
      body: JSON.stringify({ model: $('model').value, stream: true, messages: history, ...($('tools').checked && { tools: offered }) }),
    });
    if (!reply.ok) throw await problem(reply);
    const node = reply.headers.get('X-Homelab-Node');
    const report = () => {
      const parts = [node];
      if (first) parts.push('first word after ' + first);
      if (timings) {
        const cached = timings.cache_n ? ' (and ' + timings.cache_n + ' from cache)' : '';
        parts.push('total ' + seconds());
        if (timings.prompt_n) parts.push('read ' + rate(timings.prompt_n, timings.prompt_per_second) + cached);
        if (timings.predicted_n) parts.push('wrote ' + rate(timings.predicted_n, timings.predicted_per_second));
      }
      facts.textContent = parts.join(' · ') + cut;
    };
    for await (const event of events(reply.body)) {
      if (event.error) throw new Error('The machine stopped: ' + event.error.message);
      const delta = event.choices?.[0]?.delta || {};
      if (!first && (delta.content || delta.reasoning_content || delta.tool_calls)) {
        first = seconds();
        clearInterval(clock);
        $('status').textContent = '';
      }
      const follow = chat.scrollHeight - chat.scrollTop - chat.clientHeight < 80;
      if (delta.reasoning_content) {
        thinking.hidden = false;
        thought.textContent += delta.reasoning_content;
      }
      if (delta.content) answer.textContent += delta.content;
      for (const part of delta.tool_calls || []) {
        const call = (calls[part.index] ??= { id: '', type: 'function', function: { name: '', arguments: '' } });
        call.id = part.id || call.id;
        call.function.name += part.function?.name || '';
        call.function.arguments += part.function?.arguments || '';
      }
      if (event.choices?.[0]?.finish_reason === 'length') cut = ' · stopped at the length limit';
      if (event.timings) timings = event.timings;
      report();
      if (follow) chat.scrollTop = chat.scrollHeight;
    }
    return { role: 'assistant', content: answer.textContent, ...(calls.length && { tool_calls: calls }) };
  } finally {
    clearInterval(clock);
  }
}
async function ask(question) {
  const chat = $('chat');
  add(chat, 'article', 'user', question).scrollIntoView();
  const added = [{ role: 'user', content: question }];
  running = new AbortController();
  busy(true);
  try {
    for (let round = 0; added.at(-1).role !== 'assistant' || added.at(-1).tool_calls; round++) {
      if (round === 6) throw new Error('Stopped: the model kept calling tools.');
      const message = await complete([...messages, ...added]);
      added.push(message);
      for (const call of message.tool_calls || []) {
        const result = use(call);
        added.push({ role: 'tool', tool_call_id: call.id, content: result });
        add(chat, 'article', 'call', call.function.name + ' ' + call.function.arguments + newline + '→ ' + result);
      }
      chat.scrollTop = chat.scrollHeight;
    }
    messages.push(...added);
    $('status').textContent = '';
  } catch (failure) {
    $('status').textContent = failure.name === 'AbortError' ? 'Stopped. This turn is not part of the chat.' : failure.message;
    if (added.length === 1 && !$('text').value) $('text').value = question;
  } finally {
    running = null;
    busy(false);
    $('text').focus();
  }
}
$('form').addEventListener('submit', (event) => {
  event.preventDefault();
  const text = $('text').value.trim();
  if (!text || running || !$('model').value) return;
  $('text').value = '';
  ask(text);
});
$('text').addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  $('form').requestSubmit();
});
$('stop').addEventListener('click', () => running?.abort());
$('clear').addEventListener('click', () => {
  messages = [];
  $('chat').replaceChildren();
  $('status').textContent = '';
});
$('model').addEventListener('change', nodes);
$('key').addEventListener('change', refresh);
$('refresh').addEventListener('click', refresh);
refresh();
</script>
</body>
</html>
`;

function page() {
  const nonce = crypto.randomUUID();
  return new Response(PAGE.replaceAll('NONCE', nonce), {
    headers: {
      ...responseHeaders,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': `default-src 'none'; connect-src 'self'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function json(data, status = 200) {
  return Response.json(data, { status, headers: responseHeaders });
}

function error(status, message) {
  return json({ error: { message, code: status } }, status);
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
    if (!reply.ok) return [];
    const data = await reply.json();
    if (data.node !== origin.id || !Array.isArray(data.models)) return [];
    return data.models.map((model) => ({ ...model, origin }));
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

async function chat(request, models, { body, limit }) {
  const compatible = models.filter(
    (model) =>
      model.id === body.model &&
      (!body.tools?.length || model.tools) &&
      limit < model.context
  );
  if (!compatible.length) return error(503, 'No ready placement');
  const candidates = compatible
    .filter((model) => model.active < model.slots)
    .map((model) => ({ ...model, tie: Math.random() }))
    .sort(
      (a, b) =>
        Number(a.reclaim === true) - Number(b.reclaim === true) ||
        Number(b.loaded) - Number(a.loaded) ||
        a.active / a.slots - b.active / b.slots ||
        b.tokensPerSecond - a.tokensPerSecond ||
        a.tie - b.tie
    );
  for (const { origin, reclaim } of candidates) {
    const reply = await dispatch(request, origin, body, reclaim === true);
    if (reply) return reply;
  }
  return error(429, 'All eligible placements are busy');
}

async function dispatch(request, origin, body, reclaim) {
  const { fetchOrigin } = origin;
  let reply;
  try {
    reply = await fetchOrigin(origin.url + '/v1/chat/completions', {
      method: 'POST',
      redirect: 'error',
      headers: {
        ...origin.headers,
        'Content-Type': 'application/json',
        // Every ready replica is full: let this one unload its idle models.
        ...(reclaim && { 'X-Homelab-Reclaim': 'true' }),
      },
      body: JSON.stringify(body),
      signal: request.signal,
    });
  } catch {
    return error(502, 'Origin connection interrupted');
  }
  if (
    [429, 503].includes(reply.status) &&
    reply.headers.get('X-Homelab-Admission') === 'rejected'
  ) {
    await reply.body?.cancel();
    return null;
  }
  if (!reply.ok) {
    await reply.body?.cancel();
    return error(
      [400, 413, 429, 503].includes(reply.status) ? reply.status : 502,
      'Origin rejected the request'
    );
  }
  if (reply.headers.get('X-Homelab-Node') !== origin.id) {
    await reply.body?.cancel();
    return error(502, 'Unexpected origin response');
  }
  return new Response(reply.body, {
    headers: {
      ...responseHeaders,
      'Content-Type': body.stream ? 'text/event-stream' : 'application/json',
      'X-Homelab-Node': origin.id,
    },
  });
}

async function route(request, env, fetchOrigin) {
  const path = new URL(request.url).pathname;
  const operation = request.method + ' ' + path;
  if (operation === 'GET /') return page();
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

  const input = discovery ? null : await parseChat(request);
  if (input instanceof Response) return input;
  const models = (await Promise.all(available.map(status))).flat();
  return discovery ? discoveryReply(models) : chat(request, models, input);
}

export function createGateway(fetchOrigin = fetch) {
  return {
    async fetch(request, env) {
      try {
        return await route(request, env, fetchOrigin);
      } catch {
        return error(503, 'Gateway unavailable');
      }
    },
  };
}

export default createGateway();
