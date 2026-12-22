import { expect } from 'bun:test';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { lockedRunner } from '../../support/ansible';
import type { DataTable } from '../../support/gherkin';
import { machines, temporary, type MachinesWorld } from './world';

/** The shared tasks that decide whether a private route is published, run by
 * the locked Ansible against a stand-in for the tailscale CLI. */
const { Given, Then } = machines;
const TASKS = resolve(
  import.meta.dir,
  '../../../ansible/monitoring/tasks/serve-route.yml'
);
const names = new WeakMap<MachinesWorld, string>();

Given('a machine whose tailnet name is {string}', (world, name: string) => {
  names.set(world, name);
});

/** A tailscale CLI that prints one Serve configuration. */
function standIn(directory: string, name: string, serve: string): string {
  mkdirSync(directory);
  const status = JSON.stringify({ Self: { DNSName: `${name}.` } });
  const cli = join(directory, 'tailscale');
  writeFileSync(
    cli,
    `#!/bin/sh\nif [ "$1" = serve ]; then printf '%s' '${serve}'; else printf '%s' '${status}'; fi\n`
  );
  chmodSync(cli, 0o755);
  return cli;
}

Then(
  'the plays publish {string} on port {int} as this says:',
  async (world, target: string, port: number, table: DataTable) => {
    const scratch = await temporary(world, 'serve-route-');
    const playbook = join(scratch, 'play.yml');
    const cases = table.rows();
    writeFileSync(
      playbook,
      JSON.stringify(
        cases.map(([publish, serve], index) => ({
          name: `Case ${index + 1}`,
          hosts: 'localhost',
          connection: 'local',
          gather_facts: false,
          tasks: [
            {
              'ansible.builtin.import_tasks': TASKS,
              vars: {
                serve_cli: standIn(
                  join(scratch, `case-${index + 1}`),
                  names.get(world)!,
                  serve === 'nothing' ? '' : serve!
                ),
                serve_port: String(port),
                serve_target: target,
              },
            },
            {
              'ansible.builtin.assert': {
                that: [
                  `serve_route_free is ${publish === 'yes' ? 'true' : 'false'}`,
                ],
              },
            },
          ],
        }))
      )
    );
    const result = await lockedRunner(scratch)(['ansible-playbook', playbook], {
      timeoutMs: 60_000,
    });
    if (!result.ok)
      throw new Error([result.reason, result.stdout, result.stderr].join('\n'));
    expect(result.stdout).toContain('changed=0');
    expect(result.stdout.match(/^PLAY \[/gm)).toHaveLength(cases.length);
  }
);
