import { expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';
import type { DataTable } from '../../support/gherkin';
import { machines } from './world';

const { Then } = machines;

const UBUNTU = resolve(import.meta.dir, '../../../ansible/ubuntu');

interface Task {
  name?: string;
  'ansible.builtin.copy'?: { dest: string; content?: string };
  loop?: unknown;
  vars?: Record<string, unknown>;
  when?: unknown;
}

/** The text a resources.yml task writes to the file that ends with `suffix`. */
function written(suffix: string): string {
  const tasks = parse(
    readFileSync(join(UBUNTU, 'tasks/resources.yml'), 'utf8')
  ) as Task[];
  const content = tasks.find((task) =>
    task['ansible.builtin.copy']?.dest.endsWith(suffix)
  )?.['ansible.builtin.copy']?.content;
  if (!content) throw new Error(`resources.yml writes no ${suffix}`);
  return content;
}

const policy = (): Record<string, unknown> =>
  (
    JSON.parse(readFileSync(join(UBUNTU, 'policy.json'), 'utf8')) as {
      resourceSafety: Record<string, unknown>;
    }
  ).resourceSafety;

const percent = (value: unknown): number =>
  Number(/^(\d+)%$/.exec(String(value))?.[1]);

Then(
  'an agent scope is slowed at memory.high below the memory.max where the kernel kills it',
  () => {
    const lines = written('t3code-.scope.d/60-personal-fleet.conf').split('\n');
    const high = lines.indexOf('MemoryHigh={{ worker_agent_memory_high }}');
    const max = lines.indexOf('MemoryMax={{ resourceSafety.agentMemoryMax }}');
    expect(high).toBeGreaterThanOrEqual(0);
    expect(max).toBeGreaterThan(high);
    for (const tier of tiers())
      expect(tier.percent).toBeLessThan(percent(policy()['agentMemoryMax']));
  }
);

interface Tier {
  fromMemoryMiB: number;
  percent: number;
}

const tiers = (): Tier[] => policy()['agentMemoryHighTiers'] as Tier[];

Then(
  'an agent scope on a larger worker begins reclaim at a higher share of memory',
  () => {
    const declared = tiers();
    expect(declared[0]?.fromMemoryMiB).toBe(0);
    for (const [i, tier] of declared.entries()) {
      const before = declared[i - 1];
      if (!before) continue;
      expect(tier.fromMemoryMiB).toBeGreaterThan(before.fromMemoryMiB);
      expect(tier.percent).toBeGreaterThan(before.percent);
    }
    const sizing = readFileSync(join(UBUNTU, 'tasks/sizing.yml'), 'utf8');
    expect(sizing).toContain('resourceSafety.agentMemoryHighTiers');
    expect(sizing).toContain('worker_agent_memory_high:');
  }
);

Then(
  'the hard memory cap of an agent scope is the same share on every worker',
  () => {
    const max = written('t3code-.scope.d/60-personal-fleet.conf');
    expect(max).toContain('MemoryMax={{ resourceSafety.agentMemoryMax }}');
    expect(max).toContain('MemorySwapMax={{ resourceSafety.agentSwapMax }}');
    expect(percent(policy()['agentMemoryMax'])).toBe(30);
  }
);

Then('the per-user task cap sits above the agent slices', () => {
  const slice = policy()['agentSlice'] as {
    tasks: number;
    userTasksMax: number;
    highPercent: number;
    maxPercent: number;
    threadHighPercent: number;
    threadMaxPercent: number;
  };
  expect(slice.userTasksMax).toBeGreaterThan(slice.tasks);
  expect(slice.threadHighPercent).toBeLessThan(slice.highPercent);
  expect(slice.threadMaxPercent).toBeLessThanOrEqual(slice.maxPercent);
  const tasks = parse(
    readFileSync(join(UBUNTU, 'tasks/resources.yml'), 'utf8')
  ) as { loop?: { dest?: string; content?: string }[] }[];
  const dropIns = tasks.flatMap((task) =>
    Array.isArray(task.loop) ? task.loop : []
  );
  const generic = dropIns.find(
    (entry) =>
      entry?.dest === '/etc/systemd/system/user-.slice.d/60-personal-fleet.conf'
  );
  const specific = dropIns.find(
    (entry) =>
      entry?.dest ===
      '/etc/systemd/system/user-{{ development_uid }}.slice.d/60-personal-fleet.conf'
  );
  expect(generic?.content).toContain(
    'TasksMax={{ resourceSafety.agentSlice.userTasksMax }}'
  );
  expect(specific?.content).toContain('MemoryLow={{ sizing.t3ReservedMiB }}M');
  expect(specific?.content).toContain(
    'TasksMax={{ resourceSafety.agentSlice.userTasksMax }}'
  );
});

Then(
  'converge removes these properties set on the slices and service above the agents:',
  (_world, table: DataTable) => {
    const tasks = parse(
      readFileSync(join(UBUNTU, 'tasks/resources.yml'), 'utf8')
    ) as Task[];
    const task = tasks.find(
      (entry) => entry.name === 'Remove stale limits above the agent slices'
    );
    expect(task?.vars?.['units']).toEqual([
      'user.slice',
      'user-{{ development_uid }}.slice',
      'user@{{ development_uid }}.service',
      'system.slice',
    ]);
    for (const [property] of table.raw())
      expect(task?.vars?.['limits']).toContain(property);
    const restored = tasks.find((entry) =>
      entry.name?.startsWith('Restore declared properties for aggregate')
    );
    const pattern = /app-t3code\\+\.slice\\+\.d\/50-(\S+?)\\+\.conf\$/.exec(
      String(restored?.when)
    )?.[1];
    for (const [property] of table.raw())
      expect(new RegExp(`^${pattern}$`).test(property!)).toBe(true);
  }
);

Then(
  'these detached units join the agent slice:',
  (_world, table: DataTable) => {
    expect(
      (policy()['detachedUnits'] as { prefix: string; type: string }[]).map(
        (unit) => `${unit.prefix}-.${unit.type.toLowerCase()}`
      )
    ).toEqual(table.raw().map(([name]) => name!));
    expect(
      written(
        '{{ item.prefix }}-.{{ item.type | lower }}.d/60-personal-fleet.conf'
      ).split('\n')
    ).toContain('Slice=app-t3code-agents.slice');
  }
);

Then(
  'the scopes of detached builds are slowed and bounded the same way',
  () => {
    const lines = written(
      '{{ item.prefix }}-.{{ item.type | lower }}.d/60-personal-fleet.conf'
    ).split('\n');
    expect(lines).toContain('MemoryHigh={{ worker_agent_memory_high }}');
  }
);

Then(
  'converge removes the weights and memory reserves set there and on system.slice',
  () => {
    const tasks = parse(
      readFileSync(join(UBUNTU, 'tasks/resources.yml'), 'utf8')
    ) as Task[];
    const limits = tasks.find(
      (entry) => entry.name === 'Remove stale limits above the agent slices'
    )?.vars?.['limits'];
    for (const property of ['CPUWeight', 'IOWeight', 'MemoryLow'])
      expect(limits).toContain(property);
  }
);

Then(
  'no agent slice, agent scope, detached job or shell tool has a CPU quota',
  () => {
    for (const file of [
      't3code-.scope.d/60-personal-fleet.conf',
      't3code-codex-.scope.d/60-personal-fleet.conf',
      '{{ item.prefix }}-.{{ item.type | lower }}.d/60-personal-fleet.conf',
      '{{ item.unit }}.slice.d/60-personal-fleet.conf',
    ])
      expect(written(file)).not.toMatch(/^CPUQuota=/m);
    expect(readFileSync(join(UBUNTU, 'agent-tool.py'), 'utf8')).not.toContain(
      'property=CPUQuota'
    );
  }
);

Then('the T3 server has a higher CPU weight than all agents together', () => {
  const server = /CPUWeight=(\d+)/.exec(
    readFileSync(join(UBUNTU, 't3-headless.yml'), 'utf8')
  )?.[1];
  const agents = (policy()['agentSlice'] as { weight: number }).weight;
  expect(written('{{ item.unit }}.slice.d/60-personal-fleet.conf')).toContain(
    'CPUWeight={{ resourceSafety.agentSlice.weight }}'
  );
  expect(Number(server)).toBeGreaterThan(agents);
});

Then(
  'every agent scope, detached job and shell tool has a CPU share of its own',
  () => {
    for (const file of [
      't3code-.scope.d/60-personal-fleet.conf',
      't3code-codex-.scope.d/60-personal-fleet.conf',
      '{{ item.prefix }}-.{{ item.type | lower }}.d/60-personal-fleet.conf',
    ])
      expect(written(file)).toMatch(/^CPUWeight=100$/m);
    expect(readFileSync(join(UBUNTU, 'agent-tool.py'), 'utf8')).toContain(
      "'--property=CPUWeight=100'"
    );
  }
);

Then(
  'the tool wrapper bounds each tool by memory.max, with no memory.high',
  () => {
    const tool = readFileSync(join(UBUNTU, 'agent-tool.py'), 'utf8');
    expect(tool).toContain("'--property=MemoryMax=' + str(budget)");
    expect(tool).not.toContain("'--property=MemoryHigh=");
  }
);
