import type { Command } from 'commander';
import { readFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { currentId } from '../../bootstrap/worker-renames';
import {
  sshTarget,
  type MachineDefinition,
  type FleetDefinition,
} from '../definition';
import { FleetUsageError } from '../errors';
import { fleet } from '../fleet-config';
import { inferenceNodes, type Inference } from '../inference';
import { PACKAGE_ROOT } from '../package-info';
import { mapBounded } from '../report';
import { runCommand } from '../runner';
import { sshArgs } from '../ssh';
import { readParked } from '../state/workers';
import { hostId } from '../topology';
import type { Runner } from '../types';
import { workerAdmission } from '../workload-policy';
import type { CommandOutcome } from './contracts';
import { nodeMetrics } from './inference-dashboard';

const count = z.int().nonnegative();
const device = z.string().regex(/^(CUDA|Vulkan)(0|[1-9][0-9]?)$/);
const identifier = z.string().regex(/^[a-zA-Z0-9_.-]{1,64}$/);
const sample = z.object({
  sampledAt: z.number().positive(),
  capabilities: z.object({
    architecture: identifier,
    cores: count.positive(),
    ramMiB: count.positive(),
    accelerators: z
      .array(
        z.object({
          name: z.string().regex(/^[ -~]{1,150}$/),
          driver: identifier,
          backend: z.enum(['cuda', 'vulkan']).nullable(),
          device: device.nullable(),
          vramMiB: count.nullable(),
          nvfp4: z.boolean(),
        })
      )
      .max(100),
    runtimes: z
      .array(
        z.enum([
          'vllm',
          'sglang',
          'tensorrt-llm',
          'llama.cpp',
          'ik_llama.cpp',
          'onnx',
        ])
      )
      .max(8),
  }),
  availability: z.object({
    availableMiB: count,
    load1: z.number().nonnegative(),
    freeDiskMiB: count,
    devices: z
      .array(
        z.object({
          device,
          freeMiB: count.nullable(),
          temperatureC: z.number().min(0).max(150).nullable(),
          utilization: z.number().min(0).max(100).nullable(),
        })
      )
      .max(100),
    inference: z
      .object({
        sampledAt: z.number(),
        models: z.unknown(),
        hardware: z.unknown(),
        health: z.unknown().optional(),
      })
      .optional(),
  }),
});

type Sample = z.infer<typeof sample>;
export interface InventoryRow {
  id: string;
  policy: ReturnType<typeof workerAdmission>;
  status: 'available' | 'parked' | 'unavailable' | 'stale';
  sampledAt?: number;
  capabilities?: Sample['capabilities'];
  availability?: Omit<Sample['availability'], 'inference'> & {
    inference?: ReturnType<typeof nodeMetrics>;
  };
}

async function probe(
  worker: MachineDefinition,
  script: string,
  local: string,
  run: Runner
) {
  const command = ['/usr/bin/python3', '-I', '-'];
  const argv =
    local === worker.id
      ? command
      : [
          ...sshArgs(
            { id: worker.id, ssh: sshTarget(worker) },
            { readOnly: true }
          ),
          command.join(' '),
        ];
  const result = await run(argv, { input: script, timeoutMs: 15_000 });
  if (!result.ok) return;
  try {
    return sample.parse(JSON.parse(result.stdout));
  } catch {
    return;
  }
}

export interface InventoryServices {
  run: Runner;
  local: string;
  parked: Record<string, string>;
  now?: () => number;
}

export async function inventory(
  workers: MachineDefinition[],
  inference: Inference | undefined,
  { run, local, parked, now = Date.now }: InventoryServices
): Promise<InventoryRow[]> {
  const script = await readFile(
    join(PACKAGE_ROOT, 'ansible/net/capabilities.py'),
    'utf8'
  );
  const nodes = inference && inferenceNodes(inference);
  const rows = await mapBounded(workers, async (worker) => ({
    worker,
    data: Object.hasOwn(parked, worker.id)
      ? undefined
      : await probe(worker, script, local, run),
  }));
  const time = now() / 1000;
  return rows.map(({ worker, data }) => {
    const id = worker.id;
    const base = { id, policy: workerAdmission(worker) };
    if (Object.hasOwn(parked, id)) return { ...base, status: 'parked' };
    if (!data) return { ...base, status: 'unavailable' };
    const { sampledAt, capabilities, availability } = data;
    if (Math.abs(time - sampledAt) > 30)
      return { ...base, status: 'stale', sampledAt };
    const { inference: metrics, ...resources } = availability;
    const node = nodes?.[id];
    const modelData =
      metrics &&
      node &&
      time - metrics.sampledAt >= 0 &&
      time - metrics.sampledAt <= 45
        ? nodeMetrics(metrics, node, worker.billing, time)
        : undefined;
    return {
      ...base,
      status: 'available',
      sampledAt,
      capabilities,
      availability: {
        ...resources,
        ...(modelData && { inference: modelData }),
      },
    };
  });
}

export function inventoryServices(run: Runner): InventoryServices {
  return {
    run,
    local: currentId(fleet, hostId(hostname())),
    parked: readParked(),
  };
}

function render(row: InventoryRow) {
  const { id, policy, status, capabilities: hw, availability: live } = row;
  const title = [
    id,
    policy.draining ? 'draining' : status,
    policy.rented ? 'rented' : 'owned',
    policy.workloads.join(', ') || 'no workloads',
  ].join('  ');
  if (!hw || !live) return title;
  return [
    title,
    `  ${hw.architecture} · ${hw.cores} CPUs · ${live.availableMiB}/${hw.ramMiB} MiB RAM free · ${live.freeDiskMiB} MiB disk free`,
    ...hw.accelerators.map((card) => {
      const gpu = live.devices.find((d) => d.device === card.device);
      return `  ${card.name} (${card.driver}) · ${card.device ?? 'detected, no verified backend'} · ${gpu?.freeMiB ?? '?'}/${card.vramMiB ?? '?'} MiB VRAM free${card.nvfp4 ? ' · NVFP4' : ''}`;
    }),
    `  Inference runtimes: ${hw.runtimes.join(', ') || 'none detected'}`,
  ].join('\n');
}

export async function capabilities(
  definition: Pick<FleetDefinition, 'workers' | 'services'>,
  selected: string[],
  services: InventoryServices
): Promise<CommandOutcome> {
  if (selected.some((id) => !definition.workers.some((w) => w.id === id)))
    throw new FleetUsageError('--node must name a declared worker.');
  const rows = await inventory(
    definition.workers.filter(
      (w) => !selected.length || selected.includes(w.id)
    ),
    definition.services.inference,
    services
  );
  const ok = rows.every(
    (row) => row.status === 'available' || row.status === 'parked'
  );
  return {
    exitCode: ok ? 0 : 1,
    data: { version: 1, command: 'capabilities', ok, workers: rows },
    text: rows.map(render).join('\n'),
  };
}

export function registerCapabilities(
  program: Command,
  complete: (result: CommandOutcome) => void
) {
  program
    .command('capabilities')
    .description(
      'Show worker hardware, allowed workloads and current availability'
    )
    .option(
      '--node <id>',
      'Inspect a declared worker, repeatable',
      (id: string, ids: string[]) => [...ids, id],
      []
    )
    .action(async ({ node }: { node: string[] }) =>
      complete(await capabilities(fleet, node, inventoryServices(runCommand)))
    );
}
