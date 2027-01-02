# Inference

The manager can [place replicas by requirements](worker-workloads.md#request-replicas)
or apply explicit pins. Both gateways use the same approved placements and
[health states](worker-workloads.md#drain-move-and-recover). The dashboard
includes [native vLLM measurements and cost estimates](inference-metrics.md).

## Cloudflare Worker gateway

Set `services.inference.gateway` to `cloudflare-worker`. Keep the catalog
and worker placements in `fleet.json`. Set `services.inference.hostname` to
the public hostname clients call. `check --workers` then asks
`GET /v1/models` there, and `notify` reports when that answer stops. This
mode rejects the manager ID in `nodes` and the settings for the manager's
tunnel and API credentials.
After the public cutover, manager convergence retires its inference
LaunchAgent, local listener, tunnel connector, and gateway credentials.

Converge the origins before publishing the gateway. Check that each
authenticated `/status` response includes a fresh `sampledAt`, a node
`health` and a `health` for every advertised replica. The gateway skips
origins and models with missing readiness information.

Each worker with a placement installs its origin itself, on every pull: two
independently supervised systemd services, one for the origin and one for its
tunnel (`ansible/inference/edge/origins.yml`). No manager takes part, and a
release or a changed placement reaches every origin with the worker's own
update, [without interrupting requests](#updates-without-interruption). Drain
and price changes alone reload in place. Its
runtime and artifacts use a directory of their own, so plan disk space for
both caches while an earlier SSH deployment still has one. A worker that loses
its placement stops both services and keeps its models.

Give every worker a separate random origin bearer of at least 32 characters
and its own tunnel token, and declare where they are as
`inference-origin-token` and `inference-tunnel-token`. With Vault, write
`{node}` in the path so that each worker has a document of its own:

```json
{
  "inference-origin-token": {
    "path": "inference/origins/{node}",
    "field": "ORIGIN_TOKEN"
  },
  "inference-tunnel-token": {
    "path": "inference/tunnels/{node}",
    "field": "TUNNEL_TOKEN"
  }
}
```

The policy homelab writes for a worker grants it those two documents and no
other worker's. A worker whose login may not read them keeps the credentials
it was installed with, so a rotation does not reach it until it may.

The `gateway/` directory is an OpenTofu root that creates all of this, and
the Worker with these bindings, from the Worker packaged in this release. It
names nothing of your fleet: you supply the Cloudflare account and zone, the
public hostname, one origin hostname per worker, Vault, and the state passphrase
and bucket as variables kept outside this repository (a `*.tfvars` file is
ignored by Git).

```sh
cd gateway
tofu init -backend-config=bucket=... -backend-config=key=gateway.tfstate \
  -backend-config=endpoint=... -backend-config=region=auto
tofu plan -var-file=PATH/TO/gateway.tfvars -out=gateway.tfplan
tofu apply gateway.tfplan
```

It creates one remotely managed tunnel and one proxied hostname per worker,
each ingress pointing at `http://127.0.0.1:11436` with a final
`http_status:404` rule, and an Access Service Auth policy on every origin
hostname that permits only the gateway's service token. It generates each
worker's origin bearer and writes it, and the worker's tunnel token, to Vault
at `<prefix>/origins/<worker>` and `<prefix>/tunnels/<worker>`: the paths
`inference-origin-token` and `inference-tunnel-token` declare above. It deploys the Worker
with `fetch_redirect_error` to prevent redirects from leaking origin credentials
and `enable_request_signal` to cancel work on disconnect. The Worker uses
these bindings.

| Binding                                       | Value                                                           |
| --------------------------------------------- | --------------------------------------------------------------- |
| `ORIGINS`                                     | JSON map from fleet worker ID to its dedicated HTTPS origin URL |
| `ORIGIN_TOKENS`                               | Secret JSON map from worker ID to its origin bearer credential  |
| `ACCESS_CLIENT_ID` and `ACCESS_CLIENT_SECRET` | Gateway's Access service credential                             |
| `ALLOW_ANONYMOUS`                             | `true`: clients may omit the API token                          |

To require authentication, supply a random bearer token of at least 32
characters through `TF_VAR_client_token`. OpenTofu then sets the secret
`CLIENT_TOKEN` binding and omits `ALLOW_ANONYMOUS`. Leaving the variable
unset preserves anonymous access. Protect the state and keep this client
credential separate from origin, Access and tunnel credentials.

### Check a repair worker before it claims issues

Run `python3 gateway/check_client.py` in the protected job that will call
inference. Set `INFERENCE_HOST` to the trusted gateway hostname,
`INFERENCE_MODEL` to the model ID and `INFERENCE_TOKEN` from the job's secret
store. Keep the hostname and model independent of issue text. The check
sends a fixed chat request and requires the expected answer. It never
prints the bearer, response body or model output.

A successful model listing alone cannot prove that generation works.
An empty secret stops the check before any network request. For a missing
secret, check the job's environment and reusable workflow secret scope.
For HTTP 401, verify the client binding and update the matching secret
from a protected file over stdin. Keep claims paused until the same job
can generate. Run this check at activation or credential rotation to avoid
spending generation capacity on every idle tick.

The gateway compares live readiness from worker origins. Among replicas
with room it favors healthy workers, then owned capacity. It uses comparable
hourly rates for rentals, warm models, occupancy and measured generation
speed to choose between peers. Only when no replica has room does it let one unload its idle
models to serve another; active generations are never displaced. Each origin reserves capacity before dispatch and loads
and expires models using the placement's normal budgets. When an origin has no
room, the gateway tries the next worker. If none can accept the request,
it refreshes readiness up to six times over roughly 24–30 seconds of backoff.
That spans the 15-second cooldown after a worker failure. A connection failure
or server error before the answer can trigger a second attempt, even on a
single worker. Two failed generation attempts stop the request so a prompt
that crashes an engine cannot reach the whole fleet. Timeouts and invalid
input stop immediately. Busy and unavailable replies include `Retry-After`
for clients that can keep waiting. A request that names a worker stays there.
A cold origin that has sent only SSE keepalives can retry a transient
generation or availability failure once in the same reservation. The edge
marks its second attempt as final, so this limit also covers failover.
Any answer event, including a tool call, ends eligibility for retry.
Cancellation stops retries. The gateway streams successful responses directly and
includes the same model discovery and selected-node metadata as the manager
gateway.

Stage on a temporary Cloudflare hostname. Check discovery, streaming, and
non-streaming chat against each worker before routing the production hostname
to the Cloudflare Worker. Once production traffic uses the Cloudflare Worker,
apply the fleet configuration to retire the old manager gateway. Verify
production requests with the old listener and connector stopped. Keep the
previous public gateway until the new one answers `GET /v1/models`.

## Updates without interruption

An origin is updated as soon as its worker pulls a release, whatever it is
serving. A reload of `homelab-inference-origin.service` starts the new origin
beside the running one and gives it the listening sockets. The old one stops
accepting once the new one can serve, and ends with its last request. If the
new one does not start, the old one goes on and `converge` fails.

The engine runs under the worker's node, in a unit of its own named
`homelab-inference-node-*.service`. Each origin attaches to it. So a new
gateway, a restart or a crash of the origin keeps the loaded model and its
prompt cache. A node without an origin ends after a minute and frees the GPU.

| What changed                                                 | What happens                                                         |
| ------------------------------------------------------------ | -------------------------------------------------------------------- |
| Gateway, origin or credential                                | The engine stays. No request notices                                 |
| `memoryMiB`, `idleSeconds` or the node's budgets             | The same, and the running engine gets the new memory limit           |
| Code or binaries the node runs, weights, context, slots, ... | The node finishes what it generates and is replaced. Streams wait    |
| The unit itself, or any change on a Vulkan worker            | The origin restarts. It accepts nothing until its last request ended |

One GPU rarely has room for the old and the new engine together, so a new
engine costs the time to load it. A streaming request gets keepalives until
then. Other requests are refused with `Retry-After`, because they could not
be told to wait. Serve the model from two workers to avoid that pause.

A memory limit below what the engine holds applies the next time it loads.

## Private origins

Set `services.inference.gateway` to `private` to leave no way in from the
internet. Each worker with a placement runs its origin as above, behind its
own `inference-origin-token`, and opens no tunnel. `hostname` is refused.

`converge` closes a tunnel an earlier configuration opened: it stops the
connector and removes its unit and its token before anything else, and it
fails while the tunnel is open. With Vault, the worker's policy no longer
grants it the token. What Cloudflare holds is yours to take down, with `tofu
destroy` in `gateway/`.

The origin listens on `127.0.0.1:11436` of its worker and homelab opens no
other way to it. Reach it over SSH or put a listener of your own on the
tailnet in front of it.

To close the way in to one worker at once, give its tunnel a start condition
that does not hold, then stop it:

```sh
printf '[Unit]\nConditionPathExists=/etc/homelab-inference/open\n' |
  sudo install -D -m 0644 /dev/stdin \
    /etc/systemd/system/homelab-inference-tunnel.service.d/closed.conf
sudo systemctl daemon-reload
sudo systemctl stop homelab-inference-tunnel.service
```

`converge` leaves that alone and reports `INFERENCE_TUNNEL_HELD`, a warning,
until `fleet.json` says `private` or the file is removed. No other worker
waits for it.

## Connect a chat UI

The gateway serves no UI. Give any app that takes an OpenAI-compatible URL the
address of the gateway followed by `/v1`, and the API key if it asks for one. An
app that calls the API from a web page of its own is blocked by the browser: the
gateway sends no CORS headers.

Open WebUI calls it from its server. It adds about 30 tools of its own to every
request, some 10,000 tokens, and a placement with a smaller context refuses
that. Start it with this to leave them out and to show the speed of each reply:

```sh
DEFAULT_MODEL_METADATA='{"capabilities":{"builtin_tools":false,"usage":true}}'
```

## Chat about your machines

homelab can run a private Open WebUI beside the models of one worker, set up
to answer questions about the fleet from Grafana's metrics:

```json
"services": { "chat": { "node": "WORKER" } }
```

The worker needs a model with `tools: true` and a declared `gateway`. After
`homelab converge` the chat is at `https://WORKER:8445` under the worker's
tailnet name. There is no login: whoever can reach that worker on your tailnet
can use it and read all its conversations. It has no public address.

Questions, metrics and answers stay on your machines. The chat calls the
worker's own origin on loopback, and Grafana's MCP server with every write tool
off, so it can read metrics and alerts and change nothing. What the model is
told is in `ansible/chat/instructions.md`. Conversations are kept in
`/var/lib/homelab/chat` and are not backed up. Remove `services.chat` to stop
the chat and keep them.

A worker whose origin you replaced may refuse homelab's credential. Name
another OpenAI-compatible API on that worker's loopback address, and the file
in its home directory that holds a key for it:

```json
"chat": { "node": "WORKER", "api": { "port": 18094, "keyFile": ".config/example/key" } }
```

Only the path is configuration. The worker reads the key itself. Everyone who
can open the chat then uses that API with this key.

## Dedicated inference machines

Set `keepOneLoaded: true` on a node under `services.inference.nodes` to
keep the last requested model warm. This ignores the idle timeout for that
node. A switch waits for active requests to finish or returns busy. The old
model exits before the next one loads, even if both would fit. Each model
can still serve concurrent requests up to its slot limit. Low memory, engine
failure, explicit unload and service shutdown can still release the model.
When a warm dedicated model returns a single 502 or 504 generation error, the
origin runs one bounded synthetic check before entering recovery so a
request-local error does not restart the engine for other clients.
The setting does not affect rental expiration or billing.

## Change models without a converge

A worker with an inference origin loads a model on its first request and
unloads it after `idleSeconds`, under memory pressure, or to make room for
another. Nothing has to be loaded by hand. `homelab models` does so anyway, and
also adds and removes models, on the running origin: no converge, no restart, no
interrupted generation. It works from any machine that reaches the worker over
the fleet's SSH; on the worker itself `--node` may be left out.

```sh
homelab models                                   # what every worker serves, and its state
homelab models --node worker-one --load coder    # before the first request
homelab models --node worker-one --unload coder  # free its memory; a request loads it again
homelab models --node worker-one --name coder \
  --add OWNER/REPOSITORY/FILE.gguf               # download and serve another model
homelab models --node worker-one --remove coder  # stop serving it, delete its file
```

`--add` takes one GGUF file of a public Hugging Face repository. The worker looks
up its commit, size and SHA-256 now, and downloads and verifies exactly that. The
model appears in `/v1/models` of the gateway when it is ready. Defaults come from
the file and the machine: the GPU if there is one, one slot, 32768 tokens of
context and tools allowed. The memory limit is the size of the file, of the cache
for that context as the header of the file describes it, and 2560 MiB, or the
whole budget when that is less. A smaller limit leaves room for other models:
set it once `homelab models` has shown that the model works.
`--context`, `--memory`, `--device`, `--engine`, `--threads`, `--batch`, `--idle`
and `--no-draft` change them. Any one file of a split model stands for all of
them. The budget in `fleet.json` still holds: a model that needs more than
`budgetMiB` is refused, and so is a download that leaves less than 20 GiB of
free disk. Models download one after another. A refused or failed change leaves
nothing behind, so the same command can be repeated.

`fleet.json` stays the record. A model added this way survives a restart, a
converge and a release, and is gone when the worker is replaced. To keep it for good,
copy the `placement` and `artifact` that `homelab models --json` prints into
`models` and `catalog`; the declaration then takes the name over. A declared
model can be loaded and unloaded, not removed.

The origin takes these requests on a Unix socket in its private directory,
which only the worker's own account can open. Neither the tunnel nor the public
API reaches it, so no client can load, add or remove anything.

## Manager gateway

The manager exposes OpenAI text chat at `http://127.0.0.1:11435/v1`.
It forwards requests to private engine sockets over existing fleet SSH
sessions. Local inference on the manager uses the same protocol on pipes.
The fleet declares each artifact and placement before download. Workers
expose no network port to the host or the fleet.

For a manager that only routes requests, omit its ID from
`services.inference.nodes`. Declare serving placements on workers.

## Declare a workload

In the consumer project, add `inference` beside `monitoring` in
`services`. The following example uses the example fleet. Replace the
artifact placeholders with the three values in `smokeModel` from the
[release policy](../ansible/inference/policy.json) for a small test.
Use the same version of that file as the installed package.

```json
{
  "credentials": "local",
  "catalog": {
    "small": {
      "url": "REPLACE_WITH_IMMUTABLE_URL",
      "sha256": "REPLACE_WITH_SHA256",
      "bytes": 396705472
    }
  },
  "nodes": {
    "worker-one": {
      "backend": "cpu",
      "reserveMiB": 4096,
      "budgetMiB": 2048,
      "models": [
        {
          "model": "small",
          "state": "serve",
          "device": "cpu",
          "engine": "auto",
          "memoryMiB": 2048,
          "context": 2048,
          "slots": 2,
          "threads": 4,
          "idleSeconds": 90,
          "tools": true
        }
      ]
    }
  }
}
```

To try a model first, [add it to a running worker](#change-models-without-a-converge).
For another model use a public GGUF. Read the upstream model
card and license. The Hugging Face API at
`https://huggingface.co/api/models/OWNER/REPOSITORY?blobs=true` lists the
commit in `sha` and artifact metadata in `siblings`. Use the file's
`lfs.sha256`, exact `size` and
`https://huggingface.co/OWNER/REPOSITORY/resolve/COMMIT/FILENAME.gguf`.
The installer validates HTTPS redirects, bytes, header and digest, reserves
free disk and publishes by atomic rename. The total declared download size
per node is bounded by `cacheMiB`, which defaults to twice `budgetMiB`.
Identical digests count once. Explicitly retire old files to reclaim space. Never put credentials in a URL.

Commit the configuration. Preview with `homelab converge --dry-run`, then
run `homelab converge --no-restart-busy` on the manager. A worker's own origin
[is updated without interrupting requests](#updates-without-interruption). On
a manager gateway, changes to its runtime or to model placements can interrupt
long generations.
[Drain first](worker-workloads.md#drain-move-and-recover) and
wait for active requests to finish. The manager playbook installs engines in
parallel. The gateway verifies and downloads models asynchronously. Check
`homelab check --dashboard --json` before sending traffic. A parked worker
is excluded when the manager reconverges.

| Desired result        | Configuration and action                                                                                                                                 |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Discover hardware     | Give the node a backend and empty `models`, converge, inspect `/metrics`                                                                                 |
| Cache without serving | Set `state` to `cached` and converge                                                                                                                     |
| Enable on demand      | Set `state` to `serve` and converge                                                                                                                      |
| Warm or unload        | [`homelab models`](#change-models-without-a-converge); on a manager gateway POST `/load` or `/unload` with administrator access and a node ID            |
| Stop serving          | Change to `cached` and converge. Unloading alone allows a later request to reload                                                                        |
| Replace               | Add a second alias with the new pin, test it, switch clients, then retire the old alias                                                                  |
| Delete                | Set `state` to `absent`, converge and confirm the worker was reached before removing the entry. Shared digests remain until the last reference is absent |
| Retire                | Delete artifacts first if desired. Remove `services.inference` and converge to stop the gateway and remove its keys and configuration                    |

A node can host multiple instances under distinct aliases. Reuse an alias
across machines for balancing. Declare each GPU separately by its reported
device ID. Instances use one device and never split a model across nodes.
For an external GPU check the IDs again after attaching or disconnecting it.

## Choose an engine and limits

The llama.cpp adapter runs the pinned server with GGUF on
Ubuntu x86-64 and arm64 or Apple Silicon macOS. Backend choices are
`cpu` with `cpu`, `vulkan` with `Vulkan0`, `cuda` with `CUDA0`, and
`metal` with `MTL0`. GPU indices start at zero. Only explicit `cpu`
placements run CPU inference. The gateway requires a device match, sufficient
reported memory and evidence of full layer offload. Driver support is a
prerequisite. Vulkan workers use their existing noninteractive sudo grant to
run the session as the same user with the render group. No group membership
changes. Linux on Apple Silicon uses Mesa Vulkan when supported. Metal requires
macOS. A kernel driver alone does not prove acceleration.

### Automatic selection

Each placement accepts `engine` set to `auto` (the default), `llama.cpp`,
`ik_llama.cpp`, `mlx`, `onnx`, `vllm`, `sglang` or `tensorrt-llm`. Declare the
allowed device, backend and artifacts in Git. For dedicated cloud GPU nodes
running NVFP4/FP8 Blackwell checkpoints with strict single-GPU residency, see
[ephemeral cloud GPU nodes](cloud-gpu.md).
The selector cannot add new downloads or change the device. A single
compatible engine starts directly. An explicit choice requires that engine.

For an explicit `vllm` placement, omit `computeDtype` to let vLLM choose
the precision for computation, or set it to `float16` or `bfloat16`. This
applies to both pinned nodes and manager-selected replicas. It leaves the
catalog's quantized checkpoint and the placement's `kvCacheDtype` unchanged.
For example, some Muse Glimmer NVFP4 exports give the output gate its own
scale. On builds that fuse the gate with the attention projections in BF16,
use `float16` to keep the gate separate. Verify replies and tool calls on
the target GPU before enabling a new precision for users.

When two models share one GPU and only one fits, switching models unloads
the idle model. Requests for the other model can wait through both starts.
Keep the most-used model warm after testing, and plan for an interruption
when draining the only worker that serves it.

| Engine    | Artifact and hardware                                | Supported requests                                 |
| --------- | ---------------------------------------------------- | -------------------------------------------------- |
| llama.cpp | GGUF on a declared CPU, Vulkan, CUDA or Metal device | Text, streaming, multiple slots and function tools |
| mlx       | MLX Qwen3 safetensors on Apple Silicon macOS, MTL0   | Single-slot text and streaming on Metal            |
| onnx      | ONNX Runtime GenAI Qwen3 on Ubuntu x86-64 CPU        | Single-slot text and streaming on CPU              |

For native engines declare `tools: false` and `slots: 1`. Supply plain
string messages with system, user or assistant roles, a token limit and
optionally temperature and seed. The native adapters use non-thinking
Qwen3 templates. Use equivalent weights for every variant of an alias.
Requests with unsupported options such as `top_p` use the approved GGUF
candidate if present. Explicit native placements reject those options.
For tools or parallel slots, use GGUF or a compatible CUDA checkpoint.

Each catalog entry may have a `variants` object beside its GGUF pin, or
only `variants` for native-only use. Each `mlx` or `onnx` array contains the
complete ordered file list for one repository revision. Each item has
`name` (flat local filename), `url`, `sha256` and `bytes`. Pin each URL
to the exact Hugging Face commit as for GGUF. A URL may contain subdirectories.
Approve only trusted model publishers and inspect the configuration and
license before adding a bundle. Use the exact files below for the tested
Qwen3 0.6B variants.

- MLX used `mlx-community/Qwen3-0.6B-4bit` with config.json, model.safetensors,
  model.safetensors.index.json, tokenizer.json, tokenizer_config.json,
  special_tokens_map.json, added_tokens.json, vocab.json and merges.txt.
- ONNX used `onnx-community/Qwen3-0.6B-ONNX` under
  `onnxruntime/cpu_and_mobile/cpu-int4-kld-block-128/` with model.onnx,
  genai_config.json, tokenizer.json and tokenizer_config.json.

Each native environment uses the pinned Python interpreter, binary wheels
and hashed dependency locks. Only eligible environments are installed.
A node downloads every eligible approved bundle once. Budget for all of
them. Replacing a bundle requires the same explicit retirement as GGUF.

On the first cold load with multiple candidates, the node starts them one
at a time inside the placement budget. It sends one synthetic warmup and
two different short prompts, with at most 24 output tokens each. The
score is generated tokens per elapsed second including prompt processing
and excluding startup. A client request is never used as a probe or replayed.
Use administrator `/load` followed by `/unload` to calibrate before serving
interactive traffic. A complete comparison is cached locally for seven
days. Changed artifacts, runtime, placement, OS release or detected hardware
invalidate it on the next cold load. If startup fails, another eligible
engine can start on that same device before the request is sent. Incomplete
comparisons are retried on later cold loads.

`ik_llama.cpp` is a fork of llama.cpp with faster CPU kernels, for a `cpu`
placement of a GGUF on Ubuntu x86-64 whose network namespaces work (see below).
It publishes no binaries: the worker fetches the commit pinned in the release
policy and builds it for its own processor, once, in the background and at low
priority. That takes about ten minutes, in which the model is not ready and
`homelab models` says so. `auto` does not choose it; `homelab models --add` does
on such a CPU for a file of 4 GiB or more, and says so, with
`--engine llama.cpp` to skip the build. Removing the last model that uses it
stops a build that is still running. Its server listens on TCP only, so it runs in a private network
namespace behind a relay to the same kind of Unix socket.

A model published in several GGUF files is pinned by its first file, with the
others in order under `shards`, each with its `url`, `sha256` and `bytes`. Qwen4
keeps a 10.7 GiB lookup table in a file of its own. llama.cpp reads the rows it
needs from disk, so that file counts towards `cacheMiB` and not `memoryMiB`.
A multimodal GGUF model may also pin its projector under `mmproj` from the same
repository revision for `llama.cpp`; automatic projector discovery stays off.

Set `draft` to `mtp` for a model that brings multi-token prediction layers. They
guess the next tokens and the model keeps those it agrees with, so the output is
the same. It helps code more than prose: measure it. For a separate DFlash-2
draft GGUF pinned under `dflash2` on a CUDA `llama.cpp` placement, set
`speculativeTokens` and optionally `speculativeSampling` (`probabilistic` by
default, or `greedy`).

For explicit `llama.cpp` placements, `kvCacheDtype` accepts `q8_0`, `q4_0`, or
`f8_e4m3` (native FP8 KV cache, enabling Flash Attention; `ik_llama.cpp` also
accepts `q8_0` and `q4_0`), `prefixCaching` controls `--cache-prompt` (and MLX
multi-turn prefix KV reuse), and `slotPromptSimilarity` (`0` to `1`, defaulting
to `0.35` on multi-slot GGUF placements) controls how closely an incoming prompt
must match a slot to reuse its cached KV state without evicting unrelated
sessions. Single-file `ik_llama.cpp` placements also enable run-time tensor
repacking (`-rtr`) for faster CPU matrix kernels while sharded models retain
`mmap` for on-disk lookup tables.

Optional `batch` is how many prompt tokens are read at once (32 to 4096,
512 on Vulkan and on a CPU, 256 for `ik_llama.cpp`). A coding agent sends long
prompts, and a larger batch reads them faster on a GPU: measure it. It needs
more device memory, and an abandoned prompt still runs to the end of its batch.

Each active instance reserves `memoryMiB` within `budgetMiB`. Include
weights, KV caches for all slots and runtime overhead. Keep `reserveMiB`
available to T3, Actions runners and the OS. The admission check considers
available RAM, the selected GPU and Linux user slice limits. It counts
only inactive file cache as reclaimable within a limited slice. Unified memory and GPU-visible memory
can overlap. Do not add them together. On Linux, CPU placements run in a
low-weight user scope (`CPUWeight=10`), while GPU placements keep normal host
CPU weight (`CPUWeight=100`) so host CPU load does not starve GPU dispatch;
both keep a CPU quota in cores equal to `threads`, a memory limit and zero
swap. Driver allocations can escape a cgroup. macOS uses low priority for CPU
placements and admission control without a hard memory cap. Idle engines exit
after `idleSeconds` or earlier under memory pressure. Use conservative budgets
on shared machines.

`memoryMiB` is also the limit on the engine's RAM on Linux, even when the
weights and KV caches are on a GPU. llama.cpp keeps up to eight context
snapshots per slot in RAM, so its use grows with the slots in use and the
length of their chats. At the limit the kernel kills the engine: every request
it was answering fails, and their prompts are read again from the start. Size
it for all slots in use, not for an engine that has just started. The alerts
`homelab-inference-engine-memory` (over 90% of the limit, without the file
cache) and `homelab-inference-engine-restarted` show both in Grafana.

On Ubuntu with working Bubblewrap network isolation, each llama.cpp
placement runs the built-in model router inside its resource scope. The
router gets a single preset for the verified GGUF. Its child listens on a
private loopback interface inside that namespace. The manager and workers
without that isolation use the single-model server on a Unix socket.
An explicit node choice or administrator load can reclaim budget by
unloading the least recently used idle models on that machine. Active
generations keep their reservations. Automatic routing uses available
capacity and leaves warm instances in place.

## Publish through Cloudflare Tunnel

For a stable OpenAI base URL such as `https://llm.example.org/v1`, declare
a remotely managed tunnel and proxied DNS record in your infrastructure
project. Give it exactly one hostname pointing to `http://127.0.0.1:1234`
and a final `http_status:404` rule. Reserve the origin port for this gateway.
Add this object under `services.inference` in the consumer project.

```json
{
  "cloudflare": {
    "hostname": "llm.example.org",
    "tunnelId": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    "originPort": 1234
  }
}
```

Provide the account ID as `inference-cloudflare-account` and an API token
with Cloudflare Tunnel Read on that account as `inference-cloudflare-token`
through the manager secrets provider. Converge verifies ingress, fetches the
connector credential and installs the pinned connector. Only the tunnel
credential is saved locally for the connector. Remove the object and converge
to stop publishing and delete that credential. Manage DNS and the remote
tunnel separately in the infrastructure project.

Set the application's OpenAI base URL to the HTTPS URL above and its API
key to the client key. Set `cloudflare.allowAnonymous` to `true` to let
anyone call the public API without a key. The private listener still requires
a key. The public listener accepts only `GET /v1/models`
and `POST /v1/chat/completions`, including streaming and optional node
targeting. The public listener grants no operator privileges. Keep administration on the private
port. Cloudflare terminates TLS and can see requests and responses. All
clients share one key and the manager must be online. Prefer streaming for
long generations. Cloudflare may time out before the first token during
slow loads or long prompts.

## Access

By default Ansible issues separate local random keys in the manager's
private `~/.local/share/homelab/inference` directory. The client key is
`inference-token`. Keep `inference-admin` on the manager. All processes
running as the manager account are in the trust boundary. For reproducible
credentials set `credentials` to `provider` and provision both purposes
through the [secrets provider](authentication.md) for the manager only.
Use independent random strings of 32 to 256 URL-safe characters (letters,
digits, dot, underscore, tilde or hyphen). Rotate them through the provider
and converge. Never commit either value or include one in a command line.
Local keys are replaced after manager recovery.

For remote applications forward the loopback port over an authenticated
SSH connection to the manager. Use the existing trusted alias and replace
`MANAGER` below. Give the application the client key through its secret store.

```sh
ssh -NT -o ExitOnForwardFailure=yes -L 127.0.0.1:11435:127.0.0.1:11435 MANAGER
```

The private listener requires a bearer token. This example runs on the manager and
reads the key without placing it in the process arguments.

```python
from pathlib import Path
import json, urllib.request

root = Path.home() / ".local/share/homelab/inference"
headers = {"Authorization": "Bearer " + (root / "inference-token").read_text().strip(),
           "Content-Type": "application/json"}
body = {"model": "small", "messages": [{"role": "user", "content": "Hello"}],
        "max_tokens": 64}
req = urllib.request.Request("http://127.0.0.1:11435/v1/chat/completions",
                             json.dumps(body).encode(), headers)
with urllib.request.urlopen(req, timeout=180) as response:
    print(response.headers["X-Homelab-Node"], json.load(response)["choices"])
```

- GET `/v1/models` lists ready aliases. Include `X-Homelab-Node` to scope
  discovery and see each alias's load status on a specific machine.
  Each alias includes `homelab.ready_nodes` with the IDs of machines where
  that alias is currently ready.
  GET `/health` returns 503 when no models are ready.
- POST `/v1/chat/completions` accepts text chat, function tools and SSE streaming.
  Set `X-Homelab-Node` to restrict a request to a single node. The response
  names the selected node in the `X-Homelab-Node` header and, for non-streaming
  responses, in the JSON field `homelab.node`. The router checks declared tool support, output
  limit, live capacity and slot occupancy. Ties favor loaded instances and
  measured generation speed. Without an output limit the gateway allows
  up to 2048 generated tokens. Variant aliases default to at most half
  the configured context. The engine validates prompt fit.
  A 404 means no compatible placement, 503 means unavailable and 429 means
  saturated. The queue holds eight requests for at most three seconds.
  Requests must fit in 16 MiB including base64 data. A partial generation is never retried.
  User and tool messages can include inline PNG, JPEG or WebP images as
  `image_url` data URLs. Remote links and local paths are refused. vLLM and
  `llama.cpp` placements with a pinned `mmproj` get the images first. If the
  backend returns 400 or 422 before answering, the engine tries once with an
  explicit image-unavailable notice in place of each image. Other engines using
  the shared chat validator receive the notice directly. This preserves text
  and tool results when a screenshot reappears in history. Assistant tool-call
  history is validated before dispatch so malformed arguments return 400
  without disturbing the engine, while empty arguments for declared no-input
  tools are normalized to `{}`. Clients can pass
  `X-Homelab-Priority: background` (and recognized non-tool title-generation
  prompts are classified automatically) so background tasks yield briefly to
  interactive turns and run one at a time without preempting active work.
  A stream that has nothing to send yet carries an SSE comment every ten
  seconds, so a proxy does not close it while a model loads or reads a long
  prompt. Use `stream: true` for those: a reply without it stays silent.
  Closing the connection cancels the generation and frees its slot within
  seconds, also while the model reads the prompt.
- Administrator GET `/catalog` lists every approved artifact, including offline ones.
- Administrator GET `/prometheus` returns the same numbers as numeric-only
  Prometheus exposition for the VictoriaMetrics hub; GET `/metrics` returns JSON for hardware and per-instance
  readiness, loaded state, traffic, errors, latest latency and generation
  speed when the engine reports it. A model's `preTokenRetries` counts
  retries after keepalives, and `lastError` retains only the most recent
  failure category, even when the retry succeeds. Counters reset on gateway restart.
  Model fields include `engine` (last choice), `candidates` (cached runtimes),
  `benchmark` (probe scores), `degraded` and `startFailed`. The dashboard
  reports the selected engine after a load.
  Missing GPU utilization means the driver did not expose a reading.
- Administrator POST `/load` and `/unload` require `X-Homelab-Node` and
  `{"model":"small"}`. Only declared serving models can be loaded. Active
  requests prevent an unload. The API accepts no download URL or command.
- For a private Open WebUI administrator connection, the manager also
  supports llama.cpp's GET `/models`, POST `/models/load` and POST
  `/models/unload`. Set the provider to llama.cpp, use the manager's local
  base URL and administrator key, and set `X-Homelab-Node` for that connection.
  The list shows cached serving aliases and load state. Downloads and
  deletions go through the fleet configuration.

## Recovery

Launchd restarts the manager gateway. Closing its pipes releases the
engines. The gateway reconnects lost SSH sessions and checks cached files
again. It excludes stale samples after 45 seconds. An engine that exits is
recreated on demand. A worker that missed an update is excluded until it
acknowledges the expected runtime and placement. The manager records
unreachable workers and retries installation on the next scheduled
convergence even with a fresh playbook receipt. Check worker pull status
separately from inference availability. After a release, verify the
scheduled manager job, worker revisions, dashboard and a targeted chat
on every node. If downloads fail, check free space, connectivity
and the pinned metadata. Retries are bounded. Never disable integrity checks
or switch a missing GPU to CPU implicitly. If an upgrade fails, restore the
previous pins in the consumer project and converge.

## Field measurements

These are observations on a busy fleet. They are useful for sizing a
canary, not performance guarantees. Tests ran with normal T3 and Actions
workloads present. The model servers used the [pinned runtime](../ansible/inference/policy.json).
No agent provider settings were changed.

### Muse Glimmer 1.5 30B on Ubuntu Asahi

A 2023 M2 Max with 32 GB unified memory reported 31,919 MiB RAM and a
15,959 MiB Honeykrisp Vulkan heap. The device was visible to the render
group. The ordinary login could not use it. The text-only model was
Unsloth's UD-IQ2_M quantization, 12,251,578,656 bytes. Smaller quantization
left space for two 4,096-token slots and the rest of the machine.
The test used two CPU threads, temperature zero, 512-token batches, no
warmup and a 129-token repeated-word prompt with 16 generated tokens.

| Placement               | Prompt tokens/s | Generated tokens/s | Wall time for two concurrent short requests |
| ----------------------- | --------------: | -----------------: | ------------------------------------------: |
| CPU                     |            0.93 |               0.87 |                                    145.81 s |
| Vulkan, 4 of 53 layers  |           11.29 |               0.76 |                                     21.46 s |
| Vulkan, 53 of 53 layers |           19.58 |               5.99 |                                      7.82 s |

The CPU and partial runs used an 8 GiB scope with memory-mapped weights.
The full run used a 15 GiB scope without memory mapping. Workload and
cache pressure changed across runs, so these measurements compare whole
configurations. The concurrent pair used 65 prompt tokens and three new
tokens per request. It measures cold latency, not sustained throughput.
The partial run recorded 238 successful GPU submissions in seven seconds.
The full run selected Vulkan0 and logged 53 of 53 layers offloaded, with
10,950 MiB of model buffers on Vulkan and 721 MiB in host buffers. The
scope reached 15 GiB including page cache. GPU utilization percentage was
unavailable on Asahi.

Two simultaneous requests used a single `get_stock` function, one required
string argument, distinct SKUs, automatic tool choice, low reasoning and a
96-token output limit. Both partial-offload requests timed out at 240 s.
Both full-offload requests produced exactly one correct call in about 84 s.
Two more concurrent calls through the deployed gateway returned the exact
function and arguments in 82.91 and 83.26 s at 4.53 and 4.65 generated
tokens/s per request. No tool was executed. Four correct Vulkan calls
are too few to establish agent reliability.

An explicit six-thread CPU replica on a 64 GiB AMD worker served both
gateway calls correctly in about 102 s each at 20.17 prompt and 1.26
generated tokens/s per request. It provides capacity during memory
pressure on the Studio. Clients requiring Vulkan can target the Studio.

A 2,049-token prompt completed at 29.19 prompt tokens/s. A 4,081-token
attempt reached 3,072 processed tokens before a competing workload's I/O
pressure stopped the test. A subsequent gateway request completed a
4,052-token prompt at 27.26 tokens/s and generated three tokens in the
4,096-token slot. This tests capacity with repetitive input. It does
not measure long-context recall or the maximum supported window.
Keep a 5 GiB host reserve in addition to the 15 GiB instance budget. When
available RAM falls below 20 GiB the router excludes the cold instance.

### A coding agent on Ubuntu Asahi

The same M2 Max served OpenCode with Qwen3.6 35B A3B (UD-IQ3_S, 13,676,723,168
bytes) in one 40,960-token slot, `batch` 1024 and `memoryMiB` 15872. The
agent's first request was about 12,000 tokens. It fixed a bug, wrote a test and
ran it in 201 s: 149 s for the first reply, 20 to 30 s for each later step,
because the slot keeps the prompt it has read. Generation ran at 20 to 25
tokens/s. A 2,532-token prompt was read at 46, 98 and 121 tokens/s with a batch
of 256, 1024 and 2048. A context of 65,536 with a batch of 2048 did not fit.

Qwen4 35B A3B (UD-IQ2_XS, 12,954,108,000 bytes plus its 11,520,258,240-byte
lookup shard) is the better coding model that fits the same machine. With `batch`
1024, `mtp` and a 40,960-token slot it settled at 14.4 GiB of the 15.5 GiB limit
after 13 requests of up to 3,000 tokens and hang-ups; with 65,536 tokens at 15.0 GiB, which leaves
little to spare, and a limit of 14.9 GiB got it killed. It read a
10,471-token prompt at 89 tokens/s. On the same two prompts, a file edit and new
code, single runs generated:

| Model                  | Edit, tokens/s | New code, tokens/s |
| ---------------------- | -------------- | ------------------ |
| Qwen4 UD-IQ2_XS        | 23.4           | 24.2               |
| Qwen4 UD-IQ2_XS, `mtp` | 29.1           | 26.6               |
| Qwen3.6 UD-IQ3_S       | 29.0           | 30.1               |

With OpenCode, in 40,960 tokens, it read the first 12,743-token prompt and
answered in 197 s including its start. Most later steps took 10 to 35 s.

On prose `mtp` was no faster. An M2 Pro with 16 GB has 7.7 GiB for its GPU, too
little for either; Qwen3.5 9B Q4_K_M read at 62 and generated at 14 tokens/s
there, against 44 and 6 on eight CPU threads.

Inkling 2 Mini read a 7,977-token prompt at 35 tokens/s on this GPU, and at 27
on eight cores of a busy AMD worker. Prompt speed decides whether an agent is
usable: measure it with a prompt of that size.

### Coding models on an AMD CPU

Eight threads of a Ryzen 9 9955HX that was busy with other work. The two engines
took turns with the same prompt of about 1,800 tokens, three times each for the
first model and twice for the second:

| Model               | Engine         | Prompt tokens/s | Generated tokens/s |
| ------------------- | -------------- | --------------- | ------------------ |
| Qwen3.5 9B Q4_K_M   | `llama.cpp`    | 85 to 89        | 6.4 to 8.3         |
| Qwen3.5 9B Q4_K_M   | `ik_llama.cpp` | 115 to 165      | 6.5 to 9.4         |
| Qwen4 35B UD-IQ2_XS | `llama.cpp`    | 79 to 81        | 5.4 to 12.1        |
| Qwen4 35B UD-IQ2_XS | `ik_llama.cpp` | 104 to 117      | 12.4 to 13.8       |

`ik_llama.cpp` took 73 to 106 s to load Qwen4, `llama.cpp` 7 to 17 s. Take turns
when you compare on a worker in use: single runs there differed by a factor of
two for the same settings.

Qwen3.6 35B A3B at UD-Q4_K_M read 248 to 272 prompt tokens/s with
`ik_llama.cpp`, but needs 25 GiB beside everything else on the worker. When other
work leaves less, a load answers `NO_ROOM` and the router skips the worker.

### Smaller workloads

A Qwen3 0.6B Q4_K_M text chat generating 64 tokens through the gateway
reached 72 and 79 tokens/s on two Asahi Vulkan workers, 90 and 81 on two
AMD CPU workers and 190 on the Metal manager. Each machine also returned
a correctly formed weather tool call. Six concurrent requests completed
across the five machines. A single two-slot worker accepted two of twelve
simultaneous long requests and returned 429 to ten. A second Q5_K_M alias
ran concurrently on that worker, expired and was deleted through policy.
Killing the test engine caused the next request to reload it.

On one AMD worker, three 256-prompt and 64-generation benchmark trials
with four threads yielded 558 and 113 tokens/s on CPU versus 677 and 63
on integrated Vulkan. For generation-heavy use the CPU won. On the
Apple Silicon manager, three equivalent native benchmark trials averaged
7,221 and 228 tokens/s using Metal and 7,645 and 246 using MLX with its
own 4-bit weights. These were different quantizations and benchmark
drivers. The MLX result did not test the gateway, concurrency or tool
calls. On a later comparison through the automatic selector, the manager
chose MLX at 250.77 effective tokens/s versus 195.80 for llama.cpp.
The two CPU workers selected llama.cpp at 92.50 and 85.67 versus 72.66
and 66.70 for ONNX. Both native adapters also passed targeted JSON and
streaming requests when explicitly selected. These short probes measure
the entire request with different quantizations. Repeat measurements
under representative load before changing device placement. A single RTX
5090 also served streamed vLLM requests and function calls through the
public gateway. External dock acceleration and multi-GPU placement still
need validation on physical devices.

## Muse Glimmer on an NVIDIA worker

[The Muse Glimmer example](../examples/muse-glimmer.json) is a
`services.inference` fragment for a Cloudflare Worker origin. Merge its
catalog entry and model into the consumer fleet, replacing `worker-one` with
the declared worker ID. Keep the gateway hostname, other models, and secret
references. Set that node's backend to `cuda` and allow space for all three
GGUF files (19,234,547,392 bytes for target, `dflash2`, and `mmproj`) in
addition to any other models. CPU placements can still use `device: "cpu"`. The
example reserves 28 GiB of host RAM for a dedicated `keepOneLoaded` GPU
placement with 16 slots of 524K context, `q8_0` KV cache, prompt caching with
`slotPromptSimilarity: 0.35`, and 7-token probabilistic DFlash-2 drafting. The
public model ID is `muse-glimmer`.

On an amd64 Ubuntu 26.04 generic kernel, `managedNvidiaDriver: true` installs
the pinned open NVIDIA kernel driver and headless tools from the worker
snapshot. Start with the running kernel's headers installed for DKMS.
Existing signed generic modules stay in place. If Secure Boot requires
enrollment, complete it at the console. Reboot after the first driver install
if Nouveau owns the card. Homelab never forcibly unbinds an active GPU.
Omit this option on workers with an independently managed CUDA driver.

Run `homelab converge` with the updated fleet. The worker verifies the target,
DFlash-2 drafter, and vision projector files against their pinned sizes and
SHA-256 digests. All three files must come from one revision. Use an explicit
`llama.cpp` CUDA placement with `speculativeTokens` (seven in the example) and
`speculativeSampling: "probabilistic"`. The node’s `preload` setting requests a
load after the downloads finish. On a 96 GiB Blackwell workstation GPU capped
at 250 W, this configuration keeps about 11 GiB of VRAM free and reaches about
154–161 tokens/s on single-agent coding turns while preserving prefix-cache
reuse across interleaved sessions.
The origin retires the old standalone Muse service when the placement
takes over. Its previous files remain available for rollback. Allow time
for the downloads and health checks before expecting the model in
`GET /v1/models`. T3 Code and OpenCode client preferences remain separate.

## Uncensored Muse Glimmer

[The uncensored example](../examples/muse-glimmer-uncensored.json) serves
the same Muse Glimmer 1.5 30B architecture with its refusal behaviour
removed, as `muse-glimmer-uncensored`. It pins AtomicChat's Q6_K GGUF
(22,867,239,904 bytes, 96.848% top-1 agreement and mean KL 0.00944 against
the original BF16 model) with the Q8_0 DFlash-2 drafter and the BF16 vision
projector, all from one revision. AtomicChat's repository is public, which
the unauthenticated downloader requires: Xylolabs publishes the same
uncensored weights as a gated GGUF and as NVFP4, and NVFP4 needs a CUDA
serving engine rather than llama.cpp. Merge its catalog entry and model
into the same node as `muse-glimmer`, keeping `preload` on
`muse-glimmer` and `keepOneLoaded: true`, so only one of the two is loaded
at a time. Allow space for 29,679,553,536 bytes in addition to the other
model. The client model ID is `muse-glimmer-uncensored`; add it to the
client provider with the same limits as `muse-glimmer`.
