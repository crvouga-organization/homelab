import { isDeepStrictEqual } from 'node:util';
import { parseDefinition, type FleetDefinition } from '../definition';
import {
  checkResources,
  inferenceNodes,
  placedModel,
  type Inference,
  type Placement,
} from '../inference';
import {
  inventory,
  type InventoryRow,
  type InventoryServices,
} from './capabilities';

type Node = Inference['nodes'][string];
type Candidate = { id: string; device: string; policy: InventoryRow['policy'] };
type Rule = { rule: Placement; catalog: Inference['catalog'] };

function deviceFor(
  { rule, catalog }: Rule,
  hw: NonNullable<InventoryRow['capabilities']>,
  row: InventoryRow
) {
  if (rule.backend === 'cpu') return 'cpu';
  const pin = catalog[rule.model]!;
  const nvfp4 =
    rule.kvCacheDtype?.startsWith('nvfp4') ||
    (rule.backend === 'cuda' &&
      'huggingface' in pin &&
      pin.huggingface?.quantization === 'NVFP4');
  const required = Math.max(rule.minVramMiB ?? 0, rule.memoryMiB);
  const matches = hw.accelerators.filter(
    (gpu) =>
      gpu.backend === rule.backend &&
      gpu.device?.toLowerCase().startsWith(rule.backend) &&
      (gpu.vramMiB ?? 0) >= required &&
      (!nvfp4 || gpu.nvfp4)
  );
  return (
    matches.find((gpu) => !tooHot(row, gpu.device!))?.device ??
    matches[0]?.device
  );
}

function eligibleRuntime(
  { rule, catalog }: Rule,
  hw: NonNullable<InventoryRow['capabilities']>
) {
  // The installer supplies GGUF and native adapters. CUDA servers must
  // already be available on the worker, including in its private venv.
  if (rule.backend === 'cpu') {
    if (
      rule.engine === 'ik_llama.cpp' ||
      rule.engine === 'onnx' ||
      !('url' in catalog[rule.model]!)
    )
      return hw.architecture === 'x86_64';
    return true;
  }
  if (rule.backend !== 'cuda') return true;
  if (rule.engine === 'llama.cpp') return true;
  if (rule.engine && rule.engine !== 'auto')
    return hw.runtimes.some((r) => r === rule.engine);
  return (
    'url' in catalog[rule.model]! ||
    hw.runtimes.some((r) => ['vllm', 'sglang', 'tensorrt-llm'].includes(r))
  );
}

function tooHot(row: InventoryRow, device: string) {
  const sample = row.availability?.devices.find((d) => d.device === device);
  return (sample?.temperatureC ?? 0) >= 85;
}

function availabilityFault(row: InventoryRow, device: string, model: string) {
  if (tooHot(row, device)) return 'GPU too hot';
  const origin = row.availability?.inference;
  if (origin?.status === 'Available') {
    const replica = origin.models[model];
    const health = replica?.health ?? origin.health;
    // Only the desired policy decides a drain. An old sample must allow resuming.
    if (health === 'recovering') return health;
    if (replica && health === 'unavailable') return health;
  }
  return undefined;
}

function candidate(
  row: InventoryRow,
  node: Node,
  request: Rule
): Candidate | string {
  const { policy, id, capabilities: hw } = row;
  if (!policy.workloads.includes('inference')) return 'inference not permitted';
  if (policy.draining) return 'draining';
  if (!hw || row.status !== 'available') return row.status;
  if (node.reserveMiB + request.rule.memoryMiB > hw.ramMiB)
    return 'insufficient RAM';
  if (!eligibleRuntime(request, hw)) return 'missing runtime';
  const device = deviceFor(request, hw, row);
  if (!device) return 'no compatible accelerator';
  const fault = availabilityFault(row, device, request.rule.model);
  if (fault) return fault;
  if (node.models.length >= 128) return 'model limit';
  try {
    checkResources(
      id,
      { ...node, models: [...node.models, placedModel(request.rule, device)] },
      request.catalog
    );
  } catch {
    return 'engine or budget incompatible';
  }
  return { id, policy, device };
}

function rank(candidates: Candidate[]) {
  // Compare prices only when the whole class has a common currency. A
  // pairwise currency check would make the comparator non-transitive.
  const rentals = candidates.filter((c) => c.policy.rented);
  const currency = rentals[0]?.policy.currency;
  const comparable =
    currency && rentals.every((c) => c.policy.currency === currency);
  return candidates.sort(
    (a, b) =>
      Number(a.policy.rented) - Number(b.policy.rented) ||
      (comparable && a.policy.rented && b.policy.rented
        ? a.policy.hourlyRate! - b.policy.hourlyRate!
        : 0) ||
      a.id.localeCompare(b.id)
  );
}

export interface ReplicaPlan {
  model: string;
  replicas: number;
  assigned: Record<string, string>;
  excluded: Record<string, string>;
  retained?: true;
}

/** Placement is a durable decision, unlike per-request admission. A loaded
 * model already occupies its VRAM. Never evict it just because free VRAM fell. */
export function planReplicas(
  settings: Inference,
  rows: InventoryRow[]
): ReplicaPlan[] {
  const nodes = structuredClone(settings.nodes);
  return (settings.placements ?? []).map((rule) => {
    const excluded: Record<string, string> = {};
    const candidates: Candidate[] = [];
    for (const row of rows) {
      const node = nodes[row.id];
      if (!node || node.backend !== rule.backend) continue;
      const match = candidate(row, node, { rule, catalog: settings.catalog });
      if (typeof match === 'string') excluded[row.id] = match;
      else candidates.push(match);
    }
    const assigned: Record<string, string> = {};
    for (const { id, device } of rank(candidates).slice(0, rule.replicas)) {
      assigned[id] = device;
      nodes[id]!.models.push(placedModel(rule, device));
    }
    return { model: rule.model, replicas: rule.replicas, assigned, excluded };
  });
}

function requirements(settings: Inference) {
  return {
    ...settings,
    placements: settings.placements?.map(
      ({ assigned: _assigned, ...rule }) => rule
    ),
  };
}

/** A drain or scoped repair must leave a running model exactly where the
 * manager put it. Only the last approved definition may supply that decision.
 * A changed pool or model requires another fleet-wide placement. */
export function retainedReplicas(
  definition: Pick<FleetDefinition, 'services' | 'workers'>,
  applied: unknown,
  scoped: boolean
): ReplicaPlan[] | undefined {
  const settings = definition.services.inference;
  if (!settings?.placements || !applied) return;
  let prior: Inference | undefined;
  try {
    prior = parseDefinition(applied).services.inference;
  } catch {
    return;
  }
  if (
    !prior?.placements?.every((rule) => rule.assigned) ||
    !isDeepStrictEqual(requirements(prior), requirements(settings))
  )
    return;
  const draining = definition.workers.filter((worker) => worker.draining);
  if (
    !scoped &&
    !prior.placements.some((rule) =>
      draining.some(({ id }) => Object.hasOwn(rule.assigned!, id))
    )
  )
    return;
  return prior.placements.map(({ model, replicas, assigned }) => ({
    model,
    replicas,
    assigned: assigned!,
    retained: true,
    excluded: {},
  }));
}

export async function selectReplicas(
  definition: Pick<FleetDefinition, 'services' | 'workers'>,
  services: InventoryServices
) {
  const settings = definition.services.inference;
  if (!settings?.placements) return [];
  const workers = definition.workers.filter((w) =>
    Object.hasOwn(settings.nodes, w.id)
  );
  const rows = await inventory(workers, settings, services);
  return planReplicas(settings, rows);
}

export function resolvedInference(
  settings: Inference,
  plan: ReplicaPlan[]
): Inference {
  if (!settings.placements) return settings;
  const placements = settings.placements.map((rule, index) => {
    const picked = plan[index];
    if (
      !picked ||
      picked.model !== rule.model ||
      Object.keys(picked.assigned).length !== rule.replicas
    )
      throw new Error(`No complete replica plan for ${rule.model}`);
    return { ...rule, assigned: picked.assigned };
  });
  const resolved = { ...settings, placements };
  const nodes = inferenceNodes(resolved);
  for (const [id, node] of Object.entries(nodes))
    checkResources(id, node, settings.catalog);
  return resolved;
}

export function planDescription(plan: ReplicaPlan[]) {
  return plan
    .map(({ model, assigned, replicas, excluded, retained }) => {
      const picked = Object.entries(assigned).map(
        ([id, device]) => id + '/' + device
      );
      const reasons = Object.entries(excluded).map(
        ([id, why]) => id + ' (' + why + ')'
      );
      return [
        `${model} ${picked.length}/${replicas}`,
        ...(retained ? ['keeping approved placement'] : []),
        ...picked,
        ...reasons,
      ].join(' · ');
    })
    .join('\n');
}
