import { z } from 'zod';
import type { SecretName } from './secrets';

const alias = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/);
const segment = '[A-Za-z0-9_][A-Za-z0-9_.-]*';
// Keep file limits and immutable locations in sync with inference/artifacts.py.
const revision = new RegExp(
  `^https://huggingface\\.co/${segment}/${segment}/resolve/[0-9a-f]{40}/`
);
const nativeSuffix =
  '\\.(?:json|safetensors|model|txt|onnx|onnx\\.data|data|bin|onnx_data)';
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const size = z.int().max(128 * 2 ** 30);
function location(suffix: string) {
  return z
    .string()
    .max(2048)
    .regex(
      new RegExp(`${revision.source}(?:${segment}/)*${segment}${suffix}$`)
    );
}

const nativeFile = z.strictObject({
  name: z
    .string()
    .max(255)
    .regex(new RegExp(`^${segment}${nativeSuffix}$`)),
  url: location(nativeSuffix),
  sha256,
  bytes: size.min(1),
});
const bundle = z
  .array(nativeFile)
  .min(1)
  .max(32)
  .refine((files) => {
    const names = new Set(files.map((file) => file.name.toLowerCase()));
    const revisions = new Set(
      files.map((file) => file.url.match(revision)?.[0])
    );
    return names.size === files.length && revisions.size === 1;
  }, 'distinct file names from one repository revision');
const variants = z
  .strictObject({
    mlx: bundle.optional(),
    onnx: bundle.optional(),
  })
  .refine((value) => value.mlx || value.onnx, 'at least one native variant');
const gguf = z.strictObject({
  url: location('\\.gguf'),
  sha256,
  bytes: size.min(4),
});
const hfRepo = z
  .string()
  .max(256)
  .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/);
const hfRevision = z.string().regex(/^[0-9a-f]{40}$/);
const hfAssistant = z.strictObject({
  repo: hfRepo,
  revision: hfRevision,
  method: z.enum(['dflash', 'mtp']),
  weightsBytes: size.min(0).optional(),
  numSpeculativeTokens: z.int().min(1).max(32).optional(),
});
const huggingface = z.strictObject({
  repo: hfRepo,
  revision: hfRevision,
  quantization: z.enum(['NVFP4', 'FP8', 'BF16']),
  // The engine's quantisation method when it is not auto-detected from the
  // checkpoint's own config, e.g. "modelopt" for a ModelOpt NVFP4 export.
  quantizationMethod: z.string().min(1).max(64).optional(),
  license: z.string().min(1).max(128).optional(),
  weightsBytes: size.min(1),
  assistant: hfAssistant.optional(),
});
const artifact = z.union([
  gguf
    .extend({
      dflash2: gguf.optional(),
      mmproj: gguf.optional(),
      // The other files of a model that is published in several.
      shards: z.array(gguf).min(1).max(31).optional(),
      variants: variants.optional(),
      huggingface: huggingface.optional(),
    })
    .refine((pin) => {
      const files = [
        pin,
        ...(pin.shards ?? []),
        ...(pin.dflash2 ? [pin.dflash2] : []),
        ...(pin.mmproj ? [pin.mmproj] : []),
      ];
      return (
        new Set(files.map((file) => file.sha256)).size === files.length &&
        new Set(files.map((file) => file.url.match(revision)?.[0])).size === 1
      );
    }, 'distinct shards from one repository revision'),
  z.strictObject({ variants, huggingface: huggingface.optional() }),
  z.strictObject({ huggingface }),
]);

const model = z.strictObject({
  model: alias,
  engine: z
    .enum([
      'auto',
      'llama.cpp',
      'ik_llama.cpp',
      'mlx',
      'onnx',
      'vllm',
      'sglang',
      'tensorrt-llm',
    ])
    .optional(),
  device: z.string().regex(/^(?:cpu|(?:Vulkan|CUDA|MTL)(?:0|[1-9][0-9]?))$/),
  slots: z.int().min(1).max(128),
  context: z.int().min(1).max(1048576),
  threads: z.int().min(1).max(1024),
  memoryMiB: z.int().min(1).max(16777216),
  tools: z.boolean(),
  state: z.enum(['cached', 'serve', 'absent']),
  idleSeconds: z.int().min(0).max(86400),
  batch: z.int().min(32).max(4096).optional(),
  // Speculative decoding with the extra layers the model brings itself.
  draft: z.literal('mtp').optional(),
  computeDtype: z.enum(['float16', 'bfloat16']).optional(),
  kvCacheDtype: z
    .enum([
      'auto',
      'nvfp4_swa_fp8',
      'nvfp4',
      'fp8',
      'bf16',
      'q8_0',
      'q4_0',
      'f8_e4m3',
    ])
    .optional(),
  gpuMemoryUtilization: z.number().min(0.1).max(0.98).optional(),
  prefixCaching: z.boolean().optional(),
  slotPromptSimilarity: z.number().min(0).max(1).optional(),
  speculativeTokens: z.int().min(1).max(32).optional(),
  speculativeSampling: z.enum(['greedy', 'probabilistic']).optional(),
  reasoningParser: z
    .string()
    .regex(/^[a-z0-9_-]{1,64}$/)
    .optional(),
  toolCallParser: z
    .string()
    .regex(/^[a-z0-9_-]{1,64}$/)
    .optional(),
  strictGpuResidency: z.boolean().optional(),
});

const workerId = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);
const placement = model.omit({ device: true, state: true }).extend({
  backend: z.enum(['cpu', 'cuda', 'vulkan']),
  replicas: z.int().min(1).max(64),
  minVramMiB: z.int().min(1).max(16777216).optional(),
  // Converge records its selection with the approved definition. Workers
  // never independently select replicas on a pull.
  assigned: z.record(workerId, model.shape.device).optional(),
});
export type Placement = z.infer<typeof placement>;

const node = z.strictObject({
  backend: z.enum(['cpu', 'vulkan', 'metal', 'cuda']),
  reserveMiB: z.int().min(0).max(16777216),
  cacheMiB: z.int().min(1).max(16777216).optional(),
  budgetMiB: z.int().min(1).max(16777216),
  preload: alias.optional(),
  managedNvidiaDriver: z.boolean().optional(),
  keepOneLoaded: z.boolean().optional(),
  models: z.array(model).max(128),
});

const cloudflare = z.strictObject({
  allowAnonymous: z.boolean().optional(),
  hostname: z
    .string()
    .max(253)
    .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/),
  tunnelId: z.string().regex(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/),
  originPort: z
    .int()
    .min(1024)
    .max(65535)
    .refine((port) => port !== 11435),
});

const hostname = z
  .string()
  .max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/);

/** How clients reach origins the workers run themselves: through a tunnel per
 * worker and a public gateway, or not at all from outside the worker. Without
 * the setting no worker runs an origin, and the manager is the gateway.
 */
const gateway = z.enum(['cloudflare-worker', 'private']);

const inference = z
  .strictObject({
    gateway: gateway.optional(),
    hostname: hostname.optional(),
    cloudflare: cloudflare.optional(),
    credentials: z.enum(['local', 'provider']).optional(),
    catalog: z.record(alias, artifact),
    nodes: z.record(workerId, node),
    placements: z.array(placement).min(1).max(128).optional(),
  })
  .refine(
    (value) => !value.gateway || (!value.cloudflare && !value.credentials),
    'origins on workers only, with no manager inference settings'
  )
  .refine(
    (value) => !value.hostname || value.gateway === 'cloudflare-worker',
    'a public hostname only with the Cloudflare Worker gateway'
  );

export type Inference = z.infer<typeof inference>;

/** The secrets of each worker's own origin: what a request to it must show,
 * and what opens its tunnel. A private origin has no tunnel.
 */
export function originSecrets({
  gateway: way,
}: Pick<Inference, 'gateway'>): SecretName[] {
  if (!way) return [];
  return way === 'private'
    ? ['inference-origin-token']
    : ['inference-origin-token', 'inference-tunnel-token'];
}

function parseShape(value: unknown): Inference {
  // Zod records silently discard this key. Reject it like every other invalid name.
  if (value && typeof value === 'object') {
    for (const entries of Object.values(value)) {
      if (
        entries &&
        typeof entries === 'object' &&
        Object.hasOwn(entries, '__proto__')
      )
        throw new Error('valid inference catalog and node names');
    }
  }
  const parsed = inference.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new Error(
      `valid inference settings at ${issue.path.join('.') || 'inference'} (${issue.message})`
    );
  }
  return parsed.data;
}

function nativeVariant(
  instance: z.infer<typeof model>,
  backend: z.infer<typeof node>['backend']
) {
  if (instance.slots !== 1 || instance.tools) return;
  if (instance.device === 'MTL0') return 'mlx';
  if (backend === 'cpu' && instance.device === 'cpu') return 'onnx';
  return undefined;
}

function runsGguf(
  { engine = 'auto', device }: z.infer<typeof model>,
  backend: z.infer<typeof node>['backend']
): boolean {
  if (engine === 'ik_llama.cpp') return device === 'cpu' && backend !== 'metal';
  return engine === 'auto' || engine === 'llama.cpp';
}

const CUDA_SERVING_ENGINES = new Set(['vllm', 'sglang', 'tensorrt-llm']);

function runsCudaCheckpoint(
  { engine = 'auto', device }: z.infer<typeof model>,
  backend: z.infer<typeof node>['backend']
): boolean {
  if (backend !== 'cuda' || !device.startsWith('CUDA')) return false;
  return engine === 'auto' || CUDA_SERVING_ENGINES.has(engine);
}

function nativeDownload(
  instance: z.infer<typeof model>,
  backend: z.infer<typeof node>['backend'],
  pin: Inference['catalog'][string]
): [string, number] | null {
  const variant = nativeVariant(instance, backend);
  const engine = instance.engine ?? 'auto';
  if (
    !variant ||
    (engine !== 'auto' && engine !== variant) ||
    !('variants' in pin)
  )
    return null;
  const bundle = pin.variants?.[variant];
  if (!bundle) return null;
  return [
    JSON.stringify(bundle),
    bundle.reduce((total, file) => total + file.bytes, 0),
  ];
}

function cudaDownload(
  instance: z.infer<typeof model>,
  backend: z.infer<typeof node>['backend'],
  pin: Inference['catalog'][string]
): [string, number] | null {
  if (
    !('huggingface' in pin) ||
    !pin.huggingface ||
    !runsCudaCheckpoint(instance, backend)
  )
    return null;
  const hf = pin.huggingface;
  return [
    `${hf.repo}@${hf.revision}`,
    hf.weightsBytes + (hf.assistant?.weightsBytes ?? 0),
  ];
}

function downloads(
  instance: z.infer<typeof model>,
  backend: z.infer<typeof node>['backend'],
  pin: Inference['catalog'][string]
): [string, number][] {
  const files: [string, number][] = [];
  if ('url' in pin && runsGguf(instance, backend)) {
    for (const { sha256, bytes } of [pin, ...(pin.shards ?? [])])
      files.push([sha256, bytes]);
    if (pin.dflash2) files.push([pin.dflash2.sha256, pin.dflash2.bytes]);
    if (pin.mmproj) files.push([pin.mmproj.sha256, pin.mmproj.bytes]);
  }
  const nativeFile = nativeDownload(instance, backend, pin);
  if (nativeFile) files.push(nativeFile);
  const cudaFile = cudaDownload(instance, backend, pin);
  if (cudaFile) files.push(cudaFile);
  return files;
}

const GGUF_KV_DTYPES = new Set(['q8_0', 'q4_0']);
const LLAMA_ONLY_KV_DTYPES = new Set(['f8_e4m3']);
const CUDA_KV_DTYPES = new Set(['nvfp4_swa_fp8', 'nvfp4', 'fp8', 'bf16']);
const GGUF_ENGINES = new Set(['llama.cpp', 'ik_llama.cpp']);

function verifyDrafter(
  id: string,
  instance: z.infer<typeof model>,
  backend: z.infer<typeof node>['backend'],
  pin: Inference['catalog'][string]
): void {
  const hasDflash2 = 'dflash2' in pin && Boolean(pin.dflash2);
  if (
    hasDflash2 &&
    (instance.engine !== 'llama.cpp' ||
      backend !== 'cuda' ||
      !instance.device.startsWith('CUDA') ||
      instance.draft ||
      !instance.speculativeTokens)
  )
    throw new Error(
      `CUDA llama.cpp with speculativeTokens and no MTP for DFlash-2 on ${id}`
    );
  if (instance.speculativeSampling && !hasDflash2)
    throw new Error(
      `a dflash2 catalog artifact for speculativeSampling on ${id}`
    );
}

function verifyKvCache(id: string, instance: z.infer<typeof model>): void {
  const kv = instance.kvCacheDtype;
  if (!kv) return;
  if (LLAMA_ONLY_KV_DTYPES.has(kv) && instance.engine !== 'llama.cpp')
    throw new Error(
      `an explicit llama.cpp engine for kvCacheDtype ${kv} on ${id}`
    );
  if (
    GGUF_KV_DTYPES.has(kv) &&
    (!instance.engine || !GGUF_ENGINES.has(instance.engine))
  )
    throw new Error(
      `an explicit llama.cpp or ik_llama.cpp engine for kvCacheDtype ${kv} on ${id}`
    );
  if (
    CUDA_KV_DTYPES.has(kv) &&
    instance.engine &&
    GGUF_ENGINES.has(instance.engine)
  )
    throw new Error(`a CUDA serving engine for kvCacheDtype ${kv} on ${id}`);
}

function verifyLlamaOptions(
  id: string,
  instance: z.infer<typeof model>,
  pin: Inference['catalog'][string]
): void {
  if ('mmproj' in pin && pin.mmproj && instance.engine === 'ik_llama.cpp')
    throw new Error(`llama.cpp rather than ik_llama.cpp for mmproj on ${id}`);
  verifyKvCache(id, instance);
  if (
    instance.slotPromptSimilarity !== undefined &&
    (!instance.engine ||
      !GGUF_ENGINES.has(instance.engine) ||
      instance.prefixCaching === false)
  )
    throw new Error(
      `llama.cpp or ik_llama.cpp with prefixCaching enabled for slotPromptSimilarity on ${id}`
    );
}

function verifyCudaPlacement(
  id: string,
  instance: z.infer<typeof model>,
  backend: z.infer<typeof node>['backend'],
  pin: Inference['catalog'][string]
): void {
  verifyDrafter(id, instance, backend, pin);
  verifyLlamaOptions(id, instance, pin);
  if (instance.computeDtype && instance.engine !== 'vllm')
    throw new Error(`an explicit vllm engine for computeDtype on ${id}`);
  if (
    instance.engine &&
    CUDA_SERVING_ENGINES.has(instance.engine) &&
    (backend !== 'cuda' || !instance.device.startsWith('CUDA'))
  )
    throw new Error(`a CUDA device for ${instance.engine} on ${id}`);
  const checkpoint = cudaDownload(instance, backend, pin);
  if (!checkpoint || instance.strictGpuResidency === false) return;
  const weightsMiB = Math.ceil(checkpoint[1] / 2 ** 20);
  if (instance.memoryMiB < weightsMiB)
    throw new Error(
      `strict GPU residency memoryMiB covering model weights on ${id}`
    );
}

export function checkResources(
  id: string,
  settings: z.infer<typeof node>,
  catalog: Inference['catalog']
) {
  const files = new Map<string, number>();
  for (const instance of settings.models) {
    if (instance.state === 'absent') continue;
    const pin = catalog[instance.model]!;
    verifyCudaPlacement(id, instance, settings.backend, pin);
    const candidates = downloads(instance, settings.backend, pin);
    if (!candidates.length)
      throw new Error(`a compatible inference engine on ${id}`);
    for (const [key, size] of candidates) files.set(key, size);
    if (instance.state === 'serve' && instance.memoryMiB > settings.budgetMiB)
      throw new Error(`an instance that fits the memory budget on ${id}`);
  }
  const bytes = [...files.values()].reduce((sum, size) => sum + size, 0);
  if (bytes > (settings.cacheMiB ?? 2 * settings.budgetMiB) * 2 ** 20)
    throw new Error(`models that fit the download budget on ${id}`);
}

export function placedModel(
  rule: Placement,
  device: string
): z.infer<typeof model> {
  const {
    backend: _backend,
    replicas: _replicas,
    assigned: _assigned,
    minVramMiB: _minVram,
    ...instance
  } = rule;
  return { ...instance, device, state: 'serve' };
}

/** Both pinned and selected replicas use the same budget and engine checks. */
export function inferenceNodes(settings: Inference): Inference['nodes'] {
  if (!settings.placements) return settings.nodes;
  const nodes = structuredClone(settings.nodes);
  for (const rule of settings.placements) {
    for (const [id, device] of Object.entries(rule.assigned ?? {})) {
      const target = nodes[id];
      if (
        !target ||
        target.backend !== rule.backend ||
        target.models.length >= 128
      )
        throw new Error(`an eligible placement for ${rule.model} on ${id}`);
      target.models.push(placedModel(rule, device));
    }
  }
  return nodes;
}

function validateAssigned(rule: Placement, managerId: string) {
  const assigned = Object.entries(rule.assigned ?? {});
  if (rule.assigned && assigned.length !== rule.replicas)
    throw new Error('one worker per replica');
  for (const [id, device] of assigned) {
    if (id === managerId || !device.toLowerCase().startsWith(rule.backend))
      throw new Error('a matching worker device for every replica');
  }
}

function validatePlacements(settings: Inference, managerId: string) {
  const used = new Set(
    Object.values(settings.nodes).flatMap((node) =>
      node.models.map((m) => m.model)
    )
  );
  for (const rule of settings.placements ?? []) {
    if (used.has(rule.model) || !Object.hasOwn(settings.catalog, rule.model))
      throw new Error(
        `one placement policy or explicit nodes for catalog model ${rule.model}`
      );
    used.add(rule.model);
    if (rule.backend === 'cpu' && rule.minVramMiB)
      throw new Error('a GPU backend for a VRAM requirement');
    validateAssigned(rule, managerId);
    const device = { cpu: 'cpu', cuda: 'CUDA0', vulkan: 'Vulkan0' }[
      rule.backend
    ];
    const instance = placedModel(rule, device);
    const pin = settings.catalog[rule.model]!;
    if (!downloads(instance, rule.backend, pin).length)
      throw new Error(`a compatible inference engine for ${rule.model}`);
    verifyCudaPlacement(rule.model, instance, rule.backend, pin);
  }
}

function verifyOrigin(
  settings: z.infer<typeof node>,
  gateway: Inference['gateway']
) {
  if (settings.managedNvidiaDriver && (!gateway || settings.backend !== 'cuda'))
    throw new Error('a CUDA origin on a worker for managedNvidiaDriver');
  if (
    settings.preload &&
    !settings.models.some(
      (m) => m.model === settings.preload && m.state === 'serve'
    )
  )
    throw new Error('a served model on this worker for preload');
}

export function parseInference(
  value: unknown,
  ids: ReadonlySet<string>,
  managerId: string
): Inference {
  const parsed = parseShape(value);
  validatePlacements(parsed, managerId);
  const { catalog } = parsed;
  const nodes = inferenceNodes(parsed);
  if (parsed.gateway && Object.hasOwn(nodes, managerId)) {
    throw new Error(
      'origins on workers only, with no manager inference settings'
    );
  }
  for (const [id, settings] of Object.entries(nodes)) {
    if (!ids.has(id))
      throw new Error('an inference node declared in this fleet');
    verifyOrigin(settings, parsed.gateway);
    const assigned = new Set<string>();
    for (const { model, device } of settings.models) {
      if (!Object.hasOwn(catalog, model))
        throw new Error(`a catalog model on ${id}`);
      if (assigned.has(model)) throw new Error(`each model only once on ${id}`);
      assigned.add(model);
      if (
        device !== 'cpu' &&
        !device
          .toLowerCase()
          .startsWith(settings.backend === 'metal' ? 'mtl' : settings.backend)
      )
        throw new Error(`cpu or a ${settings.backend} device on ${id}`);
    }
    checkResources(id, settings, catalog);
  }
  return parsed;
}
