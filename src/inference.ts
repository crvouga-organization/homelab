import { z } from 'zod';

const alias = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/);
const segment = '[A-Za-z0-9_][A-Za-z0-9_.-]*';
// Same immutable GGUF locations and download limits as inference/artifacts.py.
const artifact = z.strictObject({
  url: z
    .string()
    .max(2048)
    .regex(
      new RegExp(
        `^https://huggingface\\.co/${segment}/${segment}/resolve/[0-9a-f]{40}/(?:${segment}/)*${segment}\\.gguf$`
      )
    ),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z
    .int()
    .min(4)
    .max(128 * 2 ** 30),
});

const model = z.strictObject({
  model: alias,
  device: z.string().regex(/^(?:cpu|(?:Vulkan|CUDA|MTL)(?:0|[1-9][0-9]?))$/),
  slots: z.int().min(1).max(128),
  context: z.int().min(1).max(1048576),
  threads: z.int().min(1).max(1024),
  memoryMiB: z.int().min(1).max(16777216),
  tools: z.boolean(),
  state: z.enum(['cached', 'serve', 'absent']),
  idleSeconds: z.int().min(0).max(86400),
});

const node = z.strictObject({
  backend: z.enum(['cpu', 'vulkan', 'metal', 'cuda']),
  reserveMiB: z.int().min(0).max(16777216),
  cacheMiB: z.int().min(1).max(16777216).optional(),
  budgetMiB: z.int().min(1).max(16777216),
  models: z.array(model).max(128),
});

const inference = z.strictObject({
  credentials: z.enum(['local', 'provider']).optional(),
  catalog: z.record(alias, artifact),
  nodes: z.record(z.string().regex(/^[a-z][a-z0-9-]{0,62}$/), node),
});

export type Inference = z.infer<typeof inference>;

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

function checkResources(
  id: string,
  settings: z.infer<typeof node>,
  catalog: Inference['catalog']
) {
  const files = new Map<string, number>();
  for (const instance of settings.models) {
    if (instance.state === 'absent') continue;
    const pin = catalog[instance.model]!;
    files.set(pin.sha256, pin.bytes);
    if (instance.state === 'serve' && instance.memoryMiB > settings.budgetMiB)
      throw new Error(`an instance that fits the memory budget on ${id}`);
  }
  const bytes = [...files.values()].reduce((sum, size) => sum + size, 0);
  if (bytes > (settings.cacheMiB ?? 2 * settings.budgetMiB) * 2 ** 20)
    throw new Error(`models that fit the download budget on ${id}`);
}

export function parseInference(
  value: unknown,
  ids: ReadonlySet<string>
): Inference {
  const parsed = parseShape(value);
  const { catalog, nodes } = parsed;
  for (const [id, settings] of Object.entries(nodes)) {
    if (!ids.has(id))
      throw new Error('an inference node declared in this fleet');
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
