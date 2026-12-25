import { z } from 'zod';
import type { GithubRunners } from './policy';
import type { Check } from '../types';

export type GroupRequest = (
  path: string,
  method?: 'POST' | 'PUT' | 'PATCH',
  body?: object
) => Promise<unknown>;

const repository = z.object({
  id: z.number().int().positive(),
  full_name: z.string(),
  private: z.boolean(),
});

const group = z.object({
  id: z.number().int().positive(),
  name: z.string(),
  default: z.literal(false),
  inherited: z.literal(false),
  workflow_restrictions_read_only: z.literal(false),
  visibility: z.string(),
  allows_public_repositories: z.boolean(),
  restricted_to_workflows: z.boolean(),
  selected_workflows: z.array(z.string()).nullish(),
});

type Group = z.infer<typeof group>;
type Repository = z.infer<typeof repository>;

const failures = {
  RUNNERS_GROUP_UNREADABLE:
    'Check the GitHub App’s access to runner groups and repository metadata. Use a dedicated, writable organisation group.',
  RUNNERS_GROUP_MEMBERSHIP:
    'Move the declared registrations into their dedicated group with homelab converge. Check for duplicate names or busy runners first.',
  RUNNERS_GROUP_ACCESS:
    'Verify the App can manage runner groups and run homelab converge.',
  RUNNERS_GROUP_WIDE:
    'Run homelab converge to enforce the workflow refs and public repository setting declared by github.runners.workflows.',
  RUNNERS_GROUP_REPOSITORIES:
    'Run homelab converge to limit the group to the repositories named by github.runners.workflows.',
};

const id = 'runners:group-access';
export function groupFailure(summary: keyof typeof failures): Check {
  return { id, status: 'fail', summary, remedy: { action: failures[summary] } };
}

/** A partial list or a name collision cannot establish ownership. */
async function findGroup(request: GroupRequest, path: string, name: string) {
  const list = z
    .object({
      total_count: z.number(),
      runner_groups: z.array(z.looseObject({ name: z.string() })),
    })
    .parse(await request(path + '?per_page=100'));
  const matches = list.runner_groups.filter(
    (item) => item.name.toLowerCase() === name.toLowerCase()
  );
  if (
    list.total_count !== list.runner_groups.length ||
    matches.length > 1 ||
    name.trim().toLowerCase() === 'default'
  )
    throw new Error();
  if (!matches.length) return null;
  const found = group.parse(matches[0]);
  if (found.name !== name) throw new Error();
  return found;
}

async function desiredAccess(policy: GithubRunners, request: GroupRequest) {
  const names = new Set(
    policy.workflows.map((ref) => ref.split('/', 2).join('/'))
  );
  const repos: Repository[] = [];
  for (const name of names) {
    const repo = repository.parse(await request('/repos/' + name));
    if (repo.full_name !== name) throw new Error();
    repos.push(repo);
  }
  return {
    settings: {
      name: policy.group,
      visibility: 'selected',
      restricted_to_workflows: true,
      selected_workflows: policy.workflows,
      allows_public_repositories: repos.some((repo) => !repo.private),
    },
    repos,
  };
}
type Desired = Awaited<ReturnType<typeof desiredAccess>>;

function matchesSettings(found: Group, { settings }: Desired): boolean {
  return (
    found.name === settings.name &&
    found.visibility === settings.visibility &&
    found.allows_public_repositories === settings.allows_public_repositories &&
    found.restricted_to_workflows &&
    found.selected_workflows?.length === settings.selected_workflows.length &&
    settings.selected_workflows.every((ref) =>
      found.selected_workflows?.includes(ref)
    )
  );
}

async function matchesRepositories(
  request: GroupRequest,
  path: string,
  { repos }: Desired
) {
  const held = z
    .object({
      total_count: z.number(),
      repositories: z.array(repository),
    })
    .parse(await request(path + '/repositories?per_page=100'));
  if (held.repositories.length !== held.total_count) throw new Error();
  return (
    held.total_count === repos.length &&
    repos.every((repo) =>
      held.repositories.some(
        (item) =>
          item.id === repo.id &&
          item.full_name === repo.full_name &&
          item.private === repo.private
      )
    )
  );
}

async function measure(request: GroupRequest, base: string, wanted: Desired) {
  const found = await findGroup(request, base, wanted.settings.name);
  const path = found ? base + '/' + found.id : base;
  const selected = found?.visibility === 'selected';
  const reposMatch =
    selected && (await matchesRepositories(request, path, wanted));
  const settingsMatch = found !== null && matchesSettings(found, wanted);
  return { found, path, reposMatch, settingsMatch };
}

async function repair(
  request: GroupRequest,
  base: string,
  wanted: Desired,
  current: Awaited<ReturnType<typeof measure>>
) {
  const selection = {
    selected_repository_ids: wanted.repos.map((repo) => repo.id),
  };
  if (!current.found)
    return request(base, 'POST', { ...wanted.settings, ...selection });
  // Restrict workflows first. Never add repositories to an unrestricted group.
  if (!current.settingsMatch) {
    if (!(await request(current.path, 'PATCH', wanted.settings))) return null;
    if (!current.reposMatch) {
      const updated = await findGroup(request, base, wanted.settings.name);
      if (
        !updated ||
        updated.id !== current.found.id ||
        !matchesSettings(updated, wanted)
      )
        return null;
    }
  }
  if (!current.reposMatch)
    return request(current.path + '/repositories', 'PUT', selection);
  return true;
}

const registrations = z.object({
  total_count: z.number().int().nonnegative(),
  runners: z.array(
    z.object({
      id: z.number().int().positive(),
      name: z.string(),
      busy: z.boolean(),
    })
  ),
});

async function listRunners(request: GroupRequest, path: string) {
  const all = [];
  const seen = new Set<number>();
  for (let page = 1; ; page++) {
    const { total_count, runners } = registrations.parse(
      await request(path + '?per_page=100&page=' + page)
    );
    all.push(...runners);
    for (const runner of runners) seen.add(runner.id);
    if (seen.size !== all.length) throw new Error();
    if (all.length === total_count) return all;
    if (all.length > total_count || runners.length !== 100) throw new Error();
  }
}

/** GitHub can move registrations independently of the metadata on disk.
 * Move only exact, unambiguous planned names, never replace the group roster.
 */
async function verifyMembers(
  request: GroupRequest,
  path: string,
  names: string[],
  apply: boolean
) {
  const members = new Set(
    (await listRunners(request, path + '/runners')).map((runner) => runner.name)
  );
  const missing = new Set(names.filter((name) => !members.has(name)));
  if (!missing.size) return true;
  const orgPath = path.split('/runner-groups/')[0]!;
  const elsewhere = (await listRunners(request, orgPath + '/runners')).filter(
    (runner) => missing.has(runner.name)
  );
  if (!elsewhere.length) return true; // No registration yet. The worker will request a token.
  if (
    !apply ||
    elsewhere.some((runner) => runner.busy) ||
    new Set(elsewhere.map((runner) => runner.name)).size !== elsewhere.length
  )
    return false;
  for (const runner of elsewhere) {
    if (!(await request(path + '/runners/' + runner.id, 'PUT'))) return false;
  }
  const moved = await listRunners(request, path + '/runners');
  return elsewhere.every(({ id, name }) =>
    moved.some((item) => item.id === id && item.name === name)
  );
}

/** Only an applying manager writes. Always measure again after a change. */
export async function runnerGroupAccess(
  policy: GithubRunners,
  request: GroupRequest,
  apply: boolean,
  names: string[]
): Promise<Check> {
  try {
    const base = '/orgs/' + policy.organization + '/actions/runner-groups';
    const wanted = await desiredAccess(policy, request);
    let current = await measure(request, base, wanted);
    if (apply && (!current.settingsMatch || !current.reposMatch)) {
      if (!(await repair(request, base, wanted, current)))
        return groupFailure('RUNNERS_GROUP_ACCESS');
      current = await measure(request, base, wanted);
    }
    if (!current.settingsMatch) return groupFailure('RUNNERS_GROUP_WIDE');
    if (!current.reposMatch) return groupFailure('RUNNERS_GROUP_REPOSITORIES');
    if (!(await verifyMembers(request, current.path, names, apply)))
      return groupFailure('RUNNERS_GROUP_MEMBERSHIP');
    return {
      id,
      status: 'pass',
      summary: `The ${policy.group} group accepts only the declared workflows.`,
    };
  } catch {
    return groupFailure('RUNNERS_GROUP_UNREADABLE');
  }
}
