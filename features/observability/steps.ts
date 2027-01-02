import { expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import beszelPolicy from '../../ansible/monitoring/policy.json';
import observabilityPolicy from '../../ansible/observability/policy.json';
import { loadDefinition, type FleetDefinition } from '../../src/definition';
import {
  convergeObservabilityAgent,
  convergeObservabilityHub,
  isTailnetAddress,
  observabilityGatewayTargets,
  observabilityGpuTargets,
  observabilityTargets,
} from '../../src/monitoring/observability';
import { convergeObservabilityOnWorker } from '../../src/node-converge-linux';
import { failed, succeeded } from '../support/commands';
import { steps, type DataTable } from '../support/gherkin';
import { CommandWorld, commandSteps } from '../support/command-steps';

export class ObservabilityWorld extends CommandWorld {
  definition: FleetDefinition | undefined;
  playbookVariables: Record<string, unknown> | undefined;
}

export const observability = steps<ObservabilityWorld>();
commandSteps(observability);
const { Given, When, Then } = observability;

const root = resolve(import.meta.dir, '../..');

function need(world: ObservabilityWorld): FleetDefinition {
  if (!world.definition) throw new Error('The example fleet is not loaded');
  return world.definition;
}

Given('the example fleet', (world) => {
  world.definition = loadDefinition(resolve(root, 'examples/fleet.json'));
});

Given('the fleet names the anchor {string}', (world, anchor: string) => {
  world.definition = { ...need(world), anchor };
});

Given(
  'the fleet declares inference on worker-one on a CUDA device and on worker-two on a CPU',
  (world) => {
    world.definition = {
      ...need(world),
      services: {
        ...need(world).services,
        inference: {
          nodes: {
            'worker-one': { models: [{ device: 'CUDA0' }] },
            'worker-two': { models: [{ device: 'cpu' }] },
          },
        },
      },
    } as unknown as FleetDefinition;
  }
);

Given(
  'the workers serve inference themselves behind the gateway {string}',
  (world, gateway: string) => {
    world.definition = {
      ...need(world),
      services: {
        ...need(world).services,
        inference: { gateway, catalog: {}, nodes: {} },
      },
    } as FleetDefinition;
  }
);

Given(
  'the fleet declares the observability public URL {string}',
  (world, url: string) => {
    world.definition = {
      ...need(world),
      services: {
        ...need(world).services,
        monitoring: {
          ...need(world).services.monitoring,
          observabilityPublicUrl: url,
        },
      },
    };
  }
);

Given(
  'the public Grafana origin answers with this health:',
  (world, body: string) => {
    world.commands.answer(
      (command) => command.join(' ').includes('grafana.example.com'),
      succeeded(`${body}\n200`)
    );
  }
);

Given('the public Grafana origin answers with a tunnel error', (world) => {
  world.commands.answer(
    (command) => command.join(' ').includes('grafana.example.com'),
    succeeded('error\n530')
  );
});

Given('the public Grafana origin answers without Grafana health', (world) => {
  world.commands.answer(
    (command) => command.join(' ').includes('grafana.example.com'),
    succeeded('ok\n200')
  );
});

Given(
  'the observability playbook applies but Grafana does not answer',
  (world) => {
    world.commands.answer(
      (command) => command.includes('hub.yml'),
      (command) => {
        const file = command.find((arg) => arg.startsWith('@'));
        if (file)
          world.playbookVariables = JSON.parse(
            readFileSync(file.slice(1), 'utf8')
          ) as Record<string, unknown>;
        return succeeded('');
      }
    );
    world.commands.answer(
      (command) => command.join(' ').includes('127.0.0.1:3000/api/health'),
      failed()
    );
    world.commands.answer(
      (command) => command.join(' ').includes('127.0.0.1:8428/health'),
      succeeded('')
    );
  }
);

Given('monitoring is disabled', (world) => {
  world.definition = {
    ...need(world),
    services: {
      ...need(world).services,
      monitoring: { ...need(world).services.monitoring, enabled: false },
    },
  };
});

Given(
  'the observability playbook applies and both health endpoints answer',
  (world) => {
    world.commands.answer(
      (command) => command.includes('hub.yml'),
      (command) => {
        const file = command.find((arg) => arg.startsWith('@'));
        if (file)
          world.playbookVariables = JSON.parse(
            readFileSync(file.slice(1), 'utf8')
          ) as Record<string, unknown>;
        return succeeded('');
      }
    );
    world.commands.answer(
      (command) =>
        command.join(' ').includes('127.0.0.1:8428/health') ||
        command.join(' ').includes('127.0.0.1:3000/api/health'),
      succeeded('')
    );
  }
);

Given(
  'the observability agent playbook applies and the exporter is active',
  (world) => {
    world.commands.answer(
      (command) => command.includes('agent.yml'),
      (command) => {
        const file = command.find((arg) => arg.startsWith('@'));
        if (file)
          world.playbookVariables = JSON.parse(
            readFileSync(file.slice(1), 'utf8')
          ) as Record<string, unknown>;
        return succeeded('');
      }
    );
    world.commands.answer(
      (command) =>
        command.join(' ').includes('systemctl is-active node-exporter.service'),
      succeeded('active')
    );
    world.commands.answer(
      (command) => command.join(' ').includes('/metrics'),
      succeeded('')
    );
  }
);

When('the observability hub is converged', async (world) => {
  world.checks = await convergeObservabilityHub(root, need(world), world.run);
});

When(
  'the observability hub is converged on {string}',
  async (world, node: string) => {
    // The fleet names worker-one as anchor; converging as worker-two is refused.
    world.checks = await convergeObservabilityHub(
      root,
      need(world),
      world.run,
      {
        node,
      }
    );
  }
);

When(
  'the observability is converged on {string}',
  async (world, node: string) => {
    world.checks = await convergeObservabilityOnWorker(
      root,
      node,
      need(world),
      world.run
    );
  }
);

When(
  'the observability agent is converged on {string}',
  async (world, node: string) => {
    world.checks = await convergeObservabilityAgent(
      root,
      need(world),
      node,
      world.run
    );
  }
);

Then('the observability targets are:', (world, table: DataTable) => {
  expect(observabilityTargets(need(world))).toEqual(
    table.hashes() as unknown as { node: string; address: string }[]
  );
});

Then('the GPU targets are:', (world, table: DataTable) => {
  expect(
    observabilityGpuTargets(need(world)).map((target) => ({
      node: target.node,
    }))
  ).toEqual(table.hashes() as unknown as { node: string }[]);
});

Then('the gateway targets are:', (world, table: DataTable) => {
  expect(observabilityGatewayTargets(need(world))).toEqual(
    table.hashes() as unknown as { node: string; address: string }[]
  );
});

Then('the gateway targets are empty', (world) => {
  expect(observabilityGatewayTargets(need(world))).toEqual([]);
});

Then('{string} is a tailnet address', (_world, address: string) => {
  expect(isTailnetAddress(address)).toBe(true);
});

Then('{string} is not a tailnet address', (_world, address: string) => {
  expect(isTailnetAddress(address)).toBe(false);
});

Then('the observability hub check passes', (world) => {
  expect(world.checks[0]?.id).toBe('observability:hub');
  expect(world.checks[0]?.status).toBe('pass');
});

Then(
  'the observability hub check fails with {string}',
  (world, summary: string) => {
    expect(world.checks[0]?.id).toBe('observability:hub');
    expect(world.checks[0]?.status).toBe('fail');
    expect(world.checks[0]?.summary).toBe(summary);
  }
);

Then(
  'the observability hub playbook was given targets for every machine',
  (world) => {
    const targets = world.playbookVariables?.['obs_targets'] as
      { node: string }[] | undefined;
    expect(targets?.map((target) => target.node)).toEqual([
      'manager-mac',
      'worker-one',
      'worker-two',
    ]);
  }
);

Then('the observability agent check passes', (world) => {
  expect(world.checks[0]?.id).toBe('observability:agent');
  expect(world.checks[0]?.status).toBe('pass');
});

Then('the observability agent check also passes', (world) => {
  expect(world.checks[1]?.id).toBe('observability:agent');
  expect(world.checks[1]?.status).toBe('pass');
});

Then(
  'the observability agent playbook was given the tailnet address of {string}',
  (world, node: string) => {
    const worker = need(world).workers.find((entry) => entry.id === node);
    expect(world.playbookVariables?.['obs_bind_address']).toBe(
      worker?.network?.tailscaleName
    );
  }
);

Then('there are no checks', (world) => {
  expect(world.checks).toEqual([]);
});

Then('the observability public-endpoint check passes', (world) => {
  expect(world.checks[1]?.id).toBe('observability:public-endpoint');
  expect(world.checks[1]?.status).toBe('pass');
});

Then(
  'the observability public-endpoint check fails with {string}',
  (world, summary: string) => {
    expect(world.checks[1]?.id).toBe('observability:public-endpoint');
    expect(world.checks[1]?.status).toBe('fail');
    expect(world.checks[1]?.summary).toBe(summary);
  }
);

Then('there is one check', (world) => {
  expect(world.checks).toHaveLength(1);
});

function grafanaIniSections(): Record<string, Record<string, string>> {
  const sections: Record<string, Record<string, string>> = {};
  let current: Record<string, string> | undefined;
  for (const line of readFileSync(
    resolve(root, 'ansible/observability/grafana.ini.j2'),
    'utf8'
  ).split('\n')) {
    const section = line.match(/^\[([^\]]+)\]$/);
    if (section) {
      current = sections[section[1]!] ??= {};
      continue;
    }
    const setting = line.match(/^([a-z_]+)\s*=\s*(.+)$/);
    if (current && setting) current[setting[1]!] = setting[2]!.trim();
  }
  return sections;
}

Then('Grafana lets anyone view dashboards without logging in', () => {
  const anonymous = grafanaIniSections()['auth.anonymous'];
  expect(anonymous?.['enabled']).toBe('true');
  expect(anonymous?.['org_role']).toBe('Viewer');
  expect(anonymous?.['org_name']).toBe('Main Org.');
});

Then('Grafana shows no login form', () => {
  expect(grafanaIniSections()['auth']?.['disable_login_form']).toBe('true');
});

Then(
  'Grafana sends visitors of its login page to {string}',
  (_world, address: string) => {
    const provider = grafanaIniSections()['auth.generic_oauth'];
    expect(provider?.['enabled']).toBe('true');
    expect(provider?.['auto_login']).toBe('true');
    expect(provider?.['auth_url']).toBe(address);
  }
);

Then('Grafana accepts no password', () => {
  expect(grafanaIniSections()['auth']?.['disable_login']).toBe('true');
});

Then('Grafana uses the {string} theme by default', (_world, theme: string) => {
  expect(grafanaIniSections()['users']?.['default_theme']).toBe(theme);
});

Then('Grafana does not load the plugin {string}', (_world, plugin: string) => {
  expect(grafanaIniSections()['plugins']?.['disable_plugins']).toBe(plugin);
});

Then('Grafana accepts no password over HTTP basic auth', () => {
  expect(grafanaIniSections()['auth.basic']?.['enabled']).toBe('false');
});

Then('Grafana creates no default admin when no password secret is set', () => {
  const template = readFileSync(
    resolve(root, 'ansible/observability/grafana.ini.j2'),
    'utf8'
  );
  const [beforeElse, afterElse] = template.split('{% else %}', 2);
  expect(afterElse?.split('{% endif %}')[0]).toContain(
    'disable_initial_admin_creation = true'
  );
  expect(beforeElse).not.toContain('disable_initial_admin_creation');
  expect(beforeElse).toContain('admin_password');
});

Then('Grafana sends no usage reports', () => {
  expect(grafanaIniSections()['analytics']?.['reporting_enabled']).toBe(
    'false'
  );
  expect(grafanaIniSections()['analytics']?.['check_versions']).toBe('false');
});

Then('Grafana session cookies require HTTPS', () => {
  expect(grafanaIniSections()['security']?.['cookie_secure']).toBe('true');
});

Then(
  'the observability hub check fails with a remedy naming {string}',
  (world, detail: string) => {
    expect(world.checks[0]?.id).toBe('observability:hub');
    expect(world.checks[0]?.status).toBe('fail');
    expect(world.checks[0]?.summary).toBe('OBSERVABILITY_HUB_UNHEALTHY');
    expect(world.checks[0]?.remedy?.action).toContain(detail);
  }
);

const observabilityPlaybook = (name: string): string =>
  readFileSync(resolve(root, 'ansible/observability', name), 'utf8');

Then('every observability playbook extracts archives without ownership', () => {
  for (const name of [
    'hub.yml',
    'hub-darwin.yml',
    'agent.yml',
    'agent-darwin.yml',
  ]) {
    const lines = observabilityPlaybook(name).split('\n');
    for (const [index, line] of lines.entries())
      if (line.trim() === '/usr/bin/tar,')
        expect(lines[index + 1]).toContain('--no-same-owner');
  }
});

Then('the datasource reads its port from policy', () => {
  const template = provisioned('datasources/datasources.yml.j2');
  expect(template).toContain('http://127.0.0.1:{{ obs_policy.vmPort }}');
  expect(template).not.toContain('8428');
});

Then('the scrape configuration times out a hung exporter', () => {
  expect(
    readFileSync(resolve(root, 'ansible/observability/scrape.yml.j2'), 'utf8')
  ).toContain('scrape_timeout: 10s');
});

Then('a worker without a GPU stops a stale GPU exporter', () => {
  const playbook = observabilityPlaybook('agent.yml');
  expect(playbook).toContain(
    'Stop a GPU exporter the fleet no longer declares'
  );
  expect(playbook).toContain('when: not obs_gpu');
});

Then('the hub removes a gateway token the scrape no longer uses', () => {
  for (const name of ['hub.yml', 'hub-darwin.yml'])
    expect(observabilityPlaybook(name)).toContain(
      'Remove a gateway token the scrape no longer uses'
    );
});

Then('the GPU alert thresholds come from policy', () => {
  const warn = alertRules().find((rule) => rule.uid === 'homelab-gpu-hot');
  const fail = alertRules().find((rule) => rule.uid === 'homelab-gpu-failing');
  expect(warn?.data[0]?.model.expr).toContain(
    `>= bool ${observabilityPolicy.alerts.gpuWarnC}`
  );
  expect(fail?.data[0]?.model.expr).toContain(
    `>= bool ${observabilityPolicy.alerts.gpuFailC}`
  );
});

interface AlertRule {
  uid: string;
  for: string;
  data: { model: { expr: string; instant?: unknown; range?: unknown } }[];
}

const provisioned = (path: string): string =>
  readFileSync(
    resolve(root, 'ansible/observability/grafana/provisioning', path),
    'utf8'
  );

function alertRules(): AlertRule[] {
  const file = Bun.YAML.parse(provisioned('alerting/rules.yml')) as {
    groups: { rules: AlertRule[] }[];
  };
  return file.groups.flatMap((group) => group.rules);
}

Then('every alert rule is an instant query', () => {
  const models = alertRules().flatMap((rule) => rule.data.map((d) => d.model));
  expect(models.length).toBeGreaterThan(0);
  for (const model of models)
    expect([model.instant, model.range]).toEqual([true, false]);
});

Then('every alert rule compares with {string}', (_world, word: string) => {
  for (const rule of alertRules())
    for (const { model } of rule.data)
      expect(model.expr).toMatch(new RegExp(`(==|>=?|<=?) ${word} `));
});

Then(
  'the alert {string} reads {string}',
  (_world, uid: string, metric: string) => {
    const rule = alertRules().find((candidate) => candidate.uid === uid);
    expect(rule?.data[0]?.model.expr).toContain(metric);
  }
);

Then(
  'the panel {string} reads {string}',
  (_world, title: string, metric: string) => {
    const { panels } = JSON.parse(
      provisioned('dashboards/homelab-fleet.json')
    ) as {
      panels: {
        title: string;
        targets?: { expr: string }[];
        panels?: { title: string; targets: { expr: string }[] }[];
      }[];
    };
    const flat: { title: string; targets: { expr: string }[] }[] =
      panels.flatMap((panel) =>
        panel.panels
          ? panel.panels
          : panel.targets
            ? [{ title: panel.title, targets: panel.targets }]
            : []
      );
    const found = flat.find((candidate) => candidate.title === title);
    expect(found?.targets.map((target) => target.expr).join('\n')).toContain(
      metric
    );
  }
);

interface InferencePanel {
  title: string;
  targets: { expr: string }[];
  fieldConfig: { defaults: { noValue?: string } };
}

function inferencePanels(): InferencePanel[] {
  const { panels } = JSON.parse(
    provisioned('dashboards/homelab-fleet.json')
  ) as { panels: { title: string; panels?: InferencePanel[] }[] };
  return panels.find(({ title }) => title === 'Inference')?.panels ?? [];
}

Then(
  'the inference panel {string} shows {string}',
  (_world, title: string, metric: string) => {
    const found = inferencePanels().find((panel) => panel.title === title);
    expect(found, `no inference panel titled ${title}`).toBeDefined();
    expect(found?.targets.map((target) => target.expr).join('\n')).toContain(
      metric
    );
  }
);

Then(
  'every inference panel without data says {string}',
  (_world, text: string) => {
    const said = inferencePanels().map(
      (panel) => panel.fieldConfig.defaults.noValue
    );
    expect(said.length).toBeGreaterThan(0);
    expect(new Set(said)).toEqual(new Set([text]));
  }
);

const inferenceSource = (path: string): string =>
  readFileSync(resolve(root, 'ansible/inference', path), 'utf8');

Then(
  'the origin writes its measurements to {string}',
  (_world, path: string) => {
    expect(inferenceSource('origin.py')).toContain(
      `EXPOSITION = Path("${path}")`
    );
  }
);

Then(
  'the origin may write to the directory {string}',
  (_world, path: string) => {
    const [play] = Bun.YAML.parse(inferenceSource('edge/origins.yml')) as [
      { tasks: Record<string, Record<string, string> | undefined>[] },
    ];
    const directory = play.tasks
      .map((task) => task['ansible.builtin.file'])
      .find((file) => file?.['path'] === path);
    expect(directory).toEqual({
      path,
      owner: '{{ edge_user }}',
      mode: '0755',
      state: 'directory',
    });
  }
);

Then('the exporter serves the files of {string}', (_world, path: string) => {
  const pattern = observabilityPlaybook('agent.yml').match(
    /--collector\.textfile\.directory=(\S+)/
  )?.[1];
  expect(new Bun.Glob(pattern ?? '').match(path)).toBe(true);
});

Then('a stopped origin removes {string}', (_world, path: string) => {
  expect(inferenceSource('edge/origin.service.j2').split('\n')).toContain(
    `ExecStopPost=-/usr/bin/rm -f ${path}`
  );
});

Then(
  'the hub keeps the machine that these jobs report for a model:',
  (_world, table: DataTable) => {
    const jobs = observabilityPlaybook('scrape.yml.j2').split('- job_name: ');
    for (const { job } of table.hashes())
      expect(jobs.find((text) => text.startsWith(`${job}\n`))).toContain(
        'honor_labels: true'
      );
  }
);

Then(
  'these alerts watch what each Beszel alert watches:',
  (_world, table: DataTable) => {
    const rows = table.hashes();
    expect(rows.map((row) => row['Beszel']!)).toEqual(
      Object.keys(beszelPolicy.alerts)
    );
    for (const row of rows) {
      const rule = alertRules().find(({ uid }) => uid === row['alert']);
      expect(rule?.for).toBe(row['for']!);
      const declared = (
        beszelPolicy.alerts as Record<
          string,
          { above?: number; abovePerThread?: number }
        >
      )[row['Beszel']!];
      const threshold = declared?.above ?? declared?.abovePerThread;
      if (threshold !== undefined)
        expect(rule?.data[0]?.model.expr).toEndWith(`> bool ${threshold}`);
    }
  }
);

interface Overview {
  panels: {
    type: string;
    transformations?: { options: { renameByName?: Record<string, string> } }[];
  }[];
}

Then('Grafana opens on the dashboard {string}', (_world, uid: string) => {
  expect(
    grafanaIniSections()['dashboards']?.['default_home_dashboard_path']
  ).toEndWith(`/dashboards/${uid}.json`);
});

Then(
  'its first panel is a table with these columns:',
  (_world, table: DataTable) => {
    const overview = JSON.parse(
      provisioned('dashboards/homelab-fleet.json')
    ) as Overview;
    const [first] = overview.panels;
    expect(first?.type).toBe('table');
    const names = (first?.transformations ?? []).flatMap((step) =>
      Object.values(step.options.renameByName ?? {})
    );
    for (const row of table.hashes()) expect(names).toContain(row['column']!);
  }
);

/** The units the exporter's service names, as systemd hands them over. */
function exportedUnits(): RegExp {
  const playbook = readFileSync(
    resolve(root, 'ansible/observability/agent.yml'),
    'utf8'
  );
  const include = playbook.match(/--collector\.systemd\.unit-include=(\S+)/);
  if (!include) throw new Error('The exporter reports no units');
  return new RegExp(include[1]!.replaceAll('$$', '$').replaceAll('\\\\', '\\'));
}

Then('the exporter reports the state of {string}', (_world, unit: string) => {
  expect(unit).toMatch(exportedUnits());
});

Then(
  'the exporter does not report the state of {string}',
  (_world, unit: string) => {
    expect(unit).not.toMatch(exportedUnits());
  }
);
