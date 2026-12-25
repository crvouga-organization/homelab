import type { Check } from '../../../src/types';
import { expect } from 'bun:test';
import { managerRunnerGroupCheck } from '../../../src/github/runners';
import { standInSecrets } from '../../support/secrets';
import { github, type GithubWorld } from './world';
import { generateKeyPairSync } from 'node:crypto';

const { Given, When, Then } = github;
const TEST_APP_KEY = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();

export const WORKFLOW =
  'example-org/homelab/.github/workflows/runners.yml@refs/heads/main';

class RunnerGroup {
  hasKey = true;
  secretRead = false;
  public = false;
  scenario = '';
  writes: { method: string; body: unknown }[] = [];
  check?: Check;
  registered = false;
  permission?: string;

  hooks(token?: string) {
    return {
      secret: standInSecrets(() => {
        this.secretRead = true;
        return this.hasKey ? TEST_APP_KEY : null;
      }),
      fetch: this.fetch(token),
    };
  }

  fetch(token?: string): typeof fetch {
    const mode = this.scenario;
    const repo = {
      id: 99,
      full_name: 'example-org/homelab',
      private: !this.public,
    };
    let repos = [repo];
    if (mode === 'extra repository')
      repos.push({ ...repo, id: 101, full_name: 'example-org/other' });
    const branch = WORKFLOW.replace('/main', '/other');
    const current = {
      id: 7,
      name: 'homelab',
      visibility:
        mode === 'all repositories' || mode === 'ignored restrictions'
          ? 'all'
          : 'selected',
      default: mode === 'default',
      inherited: mode === 'inherited',
      workflow_restrictions_read_only: mode === 'read only',
      restricted_to_workflows: ![
        'all workflows',
        'all repositories',
        'ignored update',
        'ignored restrictions',
      ].includes(mode),
      selected_workflows:
        mode === 'another branch'
          ? [branch]
          : mode === 'extra workflow'
            ? [WORKFLOW, branch]
            : [WORKFLOW],
      allows_public_repositories: mode === 'accepts public jobs',
    };
    let exists = mode !== 'missing';
    const runner = {
      id: 21,
      name: 'example--homelab--worker-one--1',
      busy: mode === 'busy elsewhere',
    };
    const members = [
      { id: 22, name: 'example--homelab--worker-two--1', busy: false },
    ];
    if (!mode.includes('elsewhere')) members.push(runner);
    const denied = () => new Response(null, { status: 403 });
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith('/access_tokens')) {
        this.permission = JSON.parse(
          String(init?.body)
        ).permissions.organization_self_hosted_runners;
        return Response.json({ token: 'INSTALLTOKEN' });
      }
      if (path.endsWith('/registration-token')) {
        this.registered = true;
        return token ? Response.json({ token }) : denied();
      }
      if (path === '/repos/example-org/homelab') {
        if (mode === 'unknown repository') return denied();
        return Response.json(
          mode === 'renamed repository'
            ? { ...repo, full_name: 'example-org/moved' }
            : repo
        );
      }
      const method = init?.method ?? 'GET';
      if (method !== 'GET') {
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        if (method === 'PUT' && path.endsWith('/runner-groups/7/runners/21')) {
          this.writes.push({ method, body: path });
          members.push(runner);
          return new Response(null, { status: 204 });
        }
        this.writes.push({ method, body });
        if (
          method === 'PUT' &&
          path.endsWith('/runner-groups/7/repositories')
        ) {
          repos = [repo];
          return new Response(null, { status: 204 });
        }
        if (
          (method === 'POST' && path.endsWith('/runner-groups')) ||
          (method === 'PATCH' && path.endsWith('/runner-groups/7'))
        ) {
          exists = true;
          if (!mode.startsWith('ignored')) Object.assign(current, body);
          return Response.json({ ...current, ...body });
        }
        return denied();
      }
      if (path.endsWith('/runner-groups/7/runners'))
        return Response.json({ total_count: members.length, runners: members });
      if (path.endsWith('/actions/runners'))
        return Response.json({
          total_count: 2,
          runners: [runner, { id: 88, name: 'other-pool', busy: false }],
        });
      if (path.endsWith('/runner-groups')) {
        if (mode === 'forbidden') return denied();
        const groups = exists ? [current] : [];
        if (mode === 'ambiguous')
          groups.push({ ...current, id: 8, name: 'HOMELAB' });
        return Response.json({
          total_count: mode === 'partial list' ? 101 : groups.length,
          runner_groups: groups,
        });
      }
      if (path.endsWith('/runner-groups/7/repositories')) {
        if (mode === 'unavailable selection') return denied();
        return Response.json({
          total_count: repos.length,
          repositories: repos,
        });
      }
      return denied();
    }) as typeof fetch;
  }
}

const groups = new WeakMap<GithubWorld, RunnerGroup>();
export function group(world: GithubWorld) {
  let githubGroup = groups.get(world);
  if (!githubGroup) {
    githubGroup = new RunnerGroup();
    groups.set(world, githubGroup);
  }
  return githubGroup;
}

Given('the runner repository is public', (world) => {
  group(world).public = true;
});
Given('the manager has no runner App key', (world) => {
  group(world).hasKey = false;
});
Given('GitHub reports the runner group as {string}', (world, mode: string) => {
  group(world).scenario = mode;
});
When('the manager checks runner group access', async (world) => {
  const [check] = await managerRunnerGroupCheck(
    world.definition,
    false,
    group(world).hooks()
  );
  group(world).check = check!;
});
Then('runner group access fails with {string}', (world, code: string) => {
  expect(group(world).check?.status).toBe('fail');
  expect(group(world).check?.summary).toBe(code);
});
Then('the manager made no group changes', (world) => {
  expect(group(world).writes).toEqual([]);
});
function settings(ref: string, isPublic: boolean) {
  return {
    name: 'homelab',
    visibility: 'selected',
    allows_public_repositories: isPublic,
    restricted_to_workflows: true,
    selected_workflows: [ref],
  };
}
Then(
  'the manager created the group for only {string} in public repository {int}',
  (world, ref: string, id: number) => {
    expect(group(world).writes).toEqual([
      {
        method: 'POST',
        body: { ...settings(ref, true), selected_repository_ids: [id] },
      },
    ]);
  }
);
Then(
  'the manager restricted the group to {string} before selecting private repository {int}',
  (world, ref: string, id: number) => {
    expect(group(world).writes).toEqual([
      { method: 'PATCH', body: settings(ref, false) },
      { method: 'PUT', body: { selected_repository_ids: [id] } },
    ]);
  }
);

Then('the manager requested no registration token', (world) => {
  expect(group(world).registered).toBe(false);
});

Then(
  'only registration {int} moved to group {int}',
  (world, runner: number, id: number) => {
    expect(group(world).writes).toEqual([
      {
        method: 'PUT',
        body: `/orgs/example-org/actions/runner-groups/${id}/runners/${runner}`,
      },
    ]);
  }
);

Then(
  'the manager requested {string} access to runners',
  (world, permission: string) => {
    expect(group(world).permission).toBe(permission);
  }
);
Then('the repository selection was left alone', (world) => {
  expect(group(world).writes.map((write) => write.method)).not.toContain('PUT');
});
