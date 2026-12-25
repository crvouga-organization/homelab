import { expect } from 'bun:test';
import schema from '../../../schema/fleet.schema.json';
import { conforms } from '../../core/support/json-schema';
import { capabilities, localCapabilities } from '../../../src/cli/capabilities';
import {
  selectReplicas,
  retainedReplicas,
  resolvedInference,
  type ReplicaPlan,
} from '../../../src/cli/inference-placement';
import {
  parseDefinition,
  installedDefinition,
  DefinitionError,
} from '../../../src/definition';
import { inferenceNodes } from '../../../src/inference';
import { exampleFleet, workersOf } from '../../support/fleet';
import { Commands, failed, succeeded } from '../../support/commands';
import type { DataTable } from '../../support/gherkin';
import { cli, part, type CliWorld } from './world';

const { Given, When, Then } = cli;
const now = 1700000000;
const state = part(() => ({
  doc: exampleFleet(),
  commands: new Commands(),
  parked: {} as Record<string, string>,
  plan: [] as ReplicaPlan[],
  fault: '',
  approved: undefined as unknown,
}));
const inputs = (world: CliWorld) => ({
  local: 'manager-mac',
  now: () => now * 1000,
  run: state(world).commands.run,
  parked: state(world).parked,
});

Given(
  'a fleet requesting {int} NVFP4 replica with a {int} MiB memory budget on each worker',
  (world, count: number, memory: number) => {
    const { doc } = state(world);
    const workers = workersOf(doc);
    for (const worker of workers) worker['workloads'] = ['inference'];
    (doc['services'] as Record<string, unknown>)['inference'] = {
      catalog: {
        demo: {
          huggingface: {
            repo: 'example/demo',
            revision: 'a'.repeat(40),
            quantization: 'NVFP4',
            weightsBytes: 1_000_000,
          },
        },
      },
      nodes: Object.fromEntries(
        workers.map((worker) => [
          worker['id'],
          { backend: 'cuda', reserveMiB: 512, budgetMiB: memory, models: [] },
        ])
      ),
      placements: [
        {
          model: 'demo',
          backend: 'cuda',
          engine: 'vllm',
          slots: 1,
          context: 2048,
          threads: 2,
          memoryMiB: memory,
          tools: true,
          idleSeconds: 0,
          replicas: count,
        },
      ],
    };
  }
);

Given('these worker observations:', (world, rows: DataTable) => {
  const { doc, commands, parked } = state(world);
  for (const row of rows.hashes()) {
    const id = row['worker']!;
    const worker = workersOf(doc).find((w) => w['id'] === id)!;
    if (row['ownership'] === 'rented')
      worker['labels'] = { role: 'ephemeral-gpu' };
    const evidence = row['evidence'];
    if (evidence === 'parked') parked[id] = '2026-01-01';
    if (evidence === 'draining') worker['draining'] = true;
    const card = row['device'] === 'PCI' ? null : row['device'];
    commands.answer(
      (argv) => argv[0] === 'ssh' && argv.includes(id),
      (argv, options) => {
        expect(argv.at(-1)).toBe('/usr/bin/python3 -I -');
        expect(options?.input).toContain('def probe(');
        if (evidence === 'failed') return failed('private output');
        return succeeded(
          JSON.stringify({
            sampledAt: now - (evidence === 'stale' ? 46 : 0),
            secret: 'private output',
            capabilities: {
              architecture: 'x86_64',
              cores: 8,
              ramMiB: 48000,
              runtimes: evidence === 'no runtime' ? [] : ['vllm'],
              accelerators: [
                {
                  name: 'Example GPU',
                  driver: card ? 'nvidia' : 'nouveau',
                  device: card,
                  backend: card ? 'cuda' : null,
                  vramMiB: Number(row['memory']),
                  nvfp4: evidence !== 'no NVFP4',
                },
              ],
            },
            availability: {
              availableMiB: 40000,
              load1: 0.1,
              freeDiskMiB: 100000,
              devices: card
                ? [
                    {
                      device: card,
                      freeMiB: 3000,
                      temperatureC: evidence === 'hot' ? 90 : 44,
                      utilization: 10,
                    },
                  ]
                : [],
            },
          })
        );
      }
    );
  }
});
When('the manager chooses model replicas', async (world) => {
  const item = state(world);
  item.plan = await selectReplicas(parseDefinition(item.doc), inputs(world));
});
Then(
  'the approved replica is on {string} device {string}',
  (world, id: string, device: string) => {
    expect(state(world).plan[0]?.assigned).toEqual({ [id]: device });
  }
);
Then(
  'the installed definition preserves the approved model and its device',
  (world) => {
    const { doc, plan } = state(world);
    const definition = parseDefinition(doc);
    const resolved = resolvedInference(definition.services.inference!, plan);
    definition.services.inference = resolved;
    const installed = JSON.parse(installedDefinition(definition));
    expect(conforms(schema, installed)).toBe(true);
    const read = parseDefinition(installed).services.inference!;
    expect(inferenceNodes(read)).toEqual(inferenceNodes(resolved));
    expect(
      Object.values(inferenceNodes(read))
        .flatMap((node) => node.models)
        .map((model) => model.model)
    ).toEqual(['demo']);
  }
);
When('the operator inspects the workload inventory', async (world) => {
  world.outcome = await capabilities(
    parseDefinition(state(world).doc),
    [],
    inputs(world)
  );
});
Then(
  'the inventory includes {string} and excludes {string}',
  (world, yes: string, no: string) => {
    expect(world.outcome?.text).toContain(yes);
    expect(JSON.stringify(world.outcome)).not.toContain(no);
  }
);
Then('the inventory never contacts {string}', (world, id: string) => {
  expect(state(world).commands.calls.flatMap((c) => c.command)).not.toContain(
    id
  );
});
Then('no partial set of replicas can be approved', (world) => {
  const { doc, plan } = state(world);
  expect(() =>
    resolvedInference(parseDefinition(doc).services.inference!, plan)
  ).toThrow('No complete replica plan');
});
Given(
  'worker {string} permits only {string} in the placement fleet',
  (world, id: string, workload: string) => {
    workersOf(state(world).doc).find((w) => w['id'] === id)!['workloads'] = [
      workload,
    ];
  }
);
Given(
  'worker {string} is the anchor in the placement fleet',
  (world, id: string) => {
    state(world).doc['anchor'] = id;
  }
);
Given('the automatic model is also pinned on {string}', (world, id: string) => {
  const def = parseDefinition(state(world).doc);
  const config = def.services.inference!;
  const {
    backend: _backend,
    replicas: _replicas,
    ...model
  } = config.placements![0]!;
  config.nodes[id]!.models.push({ ...model, state: 'serve', device: 'CUDA0' });
  state(world).doc = JSON.parse(JSON.stringify(def));
});
When('the manager checks the placement fleet', (world) => {
  try {
    parseDefinition(state(world).doc);
  } catch (error) {
    if (!(error instanceof DefinitionError)) throw error;
    state(world).fault = error.message;
  }
});
Then('the placement fleet is refused at {string}', (world, path: string) => {
  expect(state(world).fault).toContain(path);
});

Given(
  'the manager approved {string} on {string}',
  (world, device: string, id: string) => {
    const item = state(world);
    const approved = parseDefinition(item.doc);
    approved.services.inference!.placements![0]!.assigned = { [id]: device };
    item.approved = approved;
  }
);
Given('worker {string} starts draining', (world, id: string) => {
  workersOf(state(world).doc).find((w) => w['id'] === id)!['draining'] = true;
});
When(
  'the manager checks whether to preserve placements for a {word} converge',
  (world, scope: string) => {
    const item = state(world);
    item.plan =
      retainedReplicas(
        parseDefinition(item.doc),
        item.approved,
        scope === 'scoped'
      ) ?? [];
  }
);
Then('a new fleet placement is required', (world) => {
  expect(state(world).plan).toEqual([]);
});
Given(
  'worker {string} costs {int} {word} per hour',
  (world, id: string, amount: number, currency: string) => {
    const worker = workersOf(state(world).doc).find((w) => w['id'] === id)!;
    worker['billing'] = { hourlyRate: amount, currency };
  }
);

Given(
  'an unenrolled worker with {int} CPUs and {int} MiB of RAM',
  (world, cores: number, ramMiB: number) => {
    state(world).commands.answer('/usr/bin/python3 -I -', () =>
      succeeded(
        JSON.stringify({
          sampledAt: Date.now() / 1000,
          policy: { workloads: ['private output'] },
          capabilities: {
            architecture: 'x86_64',
            cores,
            ramMiB,
            accelerators: [],
            runtimes: [],
          },
          availability: {
            availableMiB: 1000,
            load1: 1,
            freeDiskMiB: 2000,
            devices: [],
          },
        })
      )
    );
  }
);

When('the operator inspects only local hardware', async (world) => {
  world.outcome = await localCapabilities(state(world).commands.run);
});

Then(
  'the local probe claims no fleet permissions and makes no SSH calls',
  (world) => {
    expect(world.outcome?.data).not.toHaveProperty('policy');
    expect(state(world).commands.calls.map(({ command }) => command)).toEqual([
      ['/usr/bin/python3', '-I', '-'],
    ]);
  }
);
