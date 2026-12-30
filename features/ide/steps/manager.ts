import { updateT3Worker } from '../../../src/t3/update';
import { installedT3, latestT3 } from '../../../bootstrap/t3-release';
import { expect } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { nativeT3Artifact } from '../../../bootstrap/native-t3';
import { updatesCheck, workerVersion } from '../../../src/t3/version';
import { failed, succeeded } from '../../support/commands';
import { ide, ROOT, withNightly, type IdeWorld } from './world';

const { Given, When, Then } = ide;

type Play = { tasks: { [module: string]: Record<string, unknown> }[] };
interface Manager {
  feed?: string;
  requests?: number;
  complete?: boolean;
  artifact?: { name: string; sha256: string; url: string } | null;
  policy?: string;
  playbook?: Play[];
}
const managers = new WeakMap<IdeWorld, Manager>();
const of = (world: IdeWorld): Manager => {
  let value = managers.get(world);
  if (!value) managers.set(world, (value = {}));
  return value;
};

When(
  /^the nightly T3 archive for (\w+) (\w+) is resolved$/,
  (world, platform: string, architecture: string) => {
    const config = installedT3()!;
    try {
      of(world).artifact = nativeT3Artifact(config, architecture, platform);
    } catch {
      of(world).artifact = null;
    }
  }
);

Then(
  'it is the file {string} with a SHA-256 digest from the release',
  (world, name: string) => {
    const artifact = of(world).artifact!;
    expect(artifact.url.endsWith(`/${withNightly(name)}`)).toBe(true);
    expect(artifact.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(installedT3()!.assets[withNightly(name)]).toBe(artifact.sha256);
  }
);

Then('no archive is available', (world) => {
  expect(of(world).artifact).toBeNull();
});

Given(
  /^the (local )?worker server answers the environment query with '(.*)'$/,
  (world, local: string | undefined, body: string) => {
    world.commands.answer(
      (argv) =>
        argv[0] === (local ? 'curl' : 'ssh') &&
        argv.includes('http://127.0.0.1:3773/.well-known/t3/environment'),
      body === 'unreachable' ? failed() : succeeded(withNightly(body))
    );
  }
);

When(
  'the T3 version of the worker {string} is checked',
  async (world, id: string) => {
    world.checks = [
      await workerVersion(
        { id, ssh: id, workspace: '/w', required: [] },
        world.run
      ),
    ];
  }
);

Given(
  'the T3 administrator policy on the manager is:',
  (world, text: string) => {
    of(world).policy = join(world.directory('ide-policy-'), 'policy.json');
    writeFileSync(of(world).policy!, text);
  }
);

When('the T3 updater of the manager is checked', async (world) => {
  world.checks = [
    await updatesCheck(
      of(world).policy!,
      'ansible-playbook -K manager-privilege.yml'
    ),
  ];
});

When("the manager's T3 playbook is read", (world) => {
  of(world).playbook = parse(
    readFileSync(join(ROOT, 'ansible/macos/t3-policy.yml'), 'utf8')
  ) as Play[];
});

const copies = (world: IdeWorld) =>
  of(world).playbook!.flatMap((play) =>
    play.tasks.flatMap((task) =>
      task['ansible.builtin.copy'] ? [task['ansible.builtin.copy']] : []
    )
  );
const policyDirectory = '/Library/Application Support/T3Code';

Then(
  'it installs {string} at {string}',
  (world, source: string, path: string) => {
    const install = copies(world).find((copy) =>
      String(copy['dest']).endsWith('/policy.json')
    )!;
    expect(String(install['content'])).toContain(`'${source}'`);
    expect(
      String(install['dest']).replace(
        '{{ t3_policy_directory }}',
        policyDirectory
      )
    ).toBe(path);
  }
);

const policyVars = (world: IdeWorld) =>
  (of(world).playbook![0] as unknown as { vars: Record<string, unknown> }).vars;

Then('it records the ownership marker {string}', (world, marker: string) => {
  const record = copies(world).find((copy) =>
    String(copy['dest']).endsWith('/.personal-fleet-policy')
  )!;
  expect(record['content']).toBe('{{ t3_policy_marker }}\n');
  expect(policyVars(world)['t3_policy_marker']).toBe(marker);
});

Then(
  'it adopts a policy recorded by the marker {string}',
  (world, marker: string) => {
    expect(policyVars(world)['t3_policy_markers']).toContain(marker);
    // The workers' policy playbook records that text.
    expect(
      readFileSync(join(ROOT, 'ansible/ubuntu/t3-policy.yml'), 'utf8')
    ).toContain(`content: "${marker}\\n"`);
  }
);

When("the manager's T3 policy is read", (world) => {
  world.result = JSON.parse(
    readFileSync(join(ROOT, 'ansible/macos/t3/policy.json'), 'utf8')
  );
});

Then(
  "it keeps {string} as the workers' policy does",
  (world, setting: string) => {
    const workers = JSON.parse(
      readFileSync(join(ROOT, 'ansible/ubuntu/t3/policy.json'), 'utf8')
    ) as { settings: Record<string, unknown> };
    const manager = world.result as { settings: Record<string, unknown> };
    expect(manager.settings[setting]).toEqual(workers.settings[setting]);
  }
);

Then('{string} imports it', (_world, playbook: string) => {
  const plays = parse(readFileSync(join(ROOT, playbook), 'utf8')) as Record<
    string,
    unknown
  >[];
  expect(
    plays.some(
      (play) => play['ansible.builtin.import_playbook'] === 't3-policy.yml'
    )
  ).toBe(true);
});

When(
  'the worker {string} checks its own T3 version',
  async (world, id: string) => {
    world.checks = [await workerVersion(id, world.run)];
  }
);

Given(
  'the upstream T3 feed lists {string} with {string} release assets',
  (world, tags: string, assets: string) => {
    of(world).feed = tags
      .split(',')
      .map(
        (tag) =>
          `<link href="https://github.com/pingdotgg/t3code/releases/tag/${tag}"/>`
      )
      .join('');
    of(world).complete = assets === 'complete';
  }
);
When('the machine checks for a newer nightly', async (world) => {
  const state = of(world);
  state.requests = 0;
  const current = installedT3()!;
  try {
    world.result = (
      await latestT3(current, async (url) => {
        if (url.endsWith('/releases.atom')) return new Response(state.feed);
        state.requests!++;
        const tag = url.split('/').at(-1)!;
        const assets = Object.entries(current.assets).map(([name, hash]) => ({
          name: name.replace(current.version, tag.slice(1)),
          digest: 'sha256:' + hash,
        }));
        if (!state.complete) assets.pop();
        return Response.json({ tag_name: tag, draft: false, assets });
      })
    ).version;
  } catch (error) {
    world.refusal = error;
  }
});
Then(
  'the selected T3 release is {string} after {int} metadata requests',
  (world, result: string, requests: number) => {
    expect(of(world).requests).toBe(requests);
    if (result === 'refused') expect(world.refusal).toBeInstanceOf(Error);
    else expect(world.result).toBe(result);
  }
);

Given('the worker unit uses T3 {string}', (world, version: string) => {
  const running = withNightly(version);
  world.commands.answer(
    'systemctl --user show --property=ExecStart',
    succeeded(`/managed/t3-${running}-linux-x64/t3 serve`)
  );
  world.commands.answer('t3 --version', succeeded('t3 v' + running));
  world.commands.answer('systemctl --user is-active', succeeded());
  world.commands.answer('systemctl --user is-enabled', succeeded());
  world.commands.answer('ansible/ubuntu/t3-headless.yml', (command) => {
    world.result = JSON.parse(readFileSync(command.at(-1)!.slice(1), 'utf8'));
    return succeeded();
  });
});
When('the scheduled worker update runs', async (world) => {
  await updateT3Worker(
    world.run,
    {
      version: installedT3()!.version,
      path: withNightly('/managed/t3-<nightly>-linux-x64/t3'),
    },
    ROOT
  );
});
Then(
  'the headless installer receives the verified nightly with busy restarts disabled',
  (world) => {
    expect(world.result).toMatchObject({
      t3_server_path: withNightly('/managed/t3-<nightly>-linux-x64/t3'),
      t3_restart_busy: false,
    });
  }
);
Then('only the installed worker release was read', (world) => {
  expect(world.commands.calls).toHaveLength(1);
  expect(world.commands.calls[0]!.command).toContain('--property=ExecStart');
});
