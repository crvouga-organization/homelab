import { z } from 'zod';
import { FleetUsageError } from '../errors';
import { record } from '../config';
import type { FleetDefinition } from '../definition';
import { currentId } from '../../bootstrap/worker-renames';
import { allowsWorkload } from '../../bootstrap/worker-workloads';

/** How the fleet signs in to GitHub, from the optional `github` block of its
 * fleet configuration. The fleet login itself is `worker.githubLogin`.
 */
export interface GithubPolicy {
  /** `fleet`: the manager signs in as the fleet login, like every worker.
   * `{ login }`: the manager keeps a person's own login, which is checked and
   * never replaced.
   */
  manager: 'fleet' | { login: string };
  /** `shared`: one token for every node (`github-token`). `per-node`: each
   * node has its own (`github-token-<node>`), so one can be revoked alone.
   */
  credential: 'shared' | 'per-node';
  /** Scopes the token must carry, such as `repo` and `workflow`. */
  scopes: string[];
  /** `owner/name` of repositories every node must be able to push to. */
  repositories: string[];
  /** Organisations whose single sign-on must have authorised the token. */
  organizations: string[];
  /** `owner/name` of a repository `check-github` may branch, push to
   * and open pull requests on, then clean up.
   */
  sandbox?: string;
  /** A fixed number of self-hosted runners on each CI worker. Absent, the fleet
   * runs none.
   */
  runners?: GithubRunners;
}

/** One organisation's static runners. `globalNamespace` and `name` are the
 * first two parts of each runner's name. `name` is also the `runs-on`
 * label. `count` is how many each CI worker keeps running.
 */
export interface GithubRunners {
  organization: string;
  globalNamespace: string;
  name: string;
  labels: string[];
  group: string;
  count: number;
  /** Exact workflow refs. Their repositories are the group’s entire allowlist. */
  workflows: string[];
  app: { clientId: string; installationId: number };
}

export const DEFAULT_GITHUB: GithubPolicy = {
  manager: 'fleet',
  credential: 'shared',
  scopes: [],
  repositories: [],
  organizations: [],
};

const LOGIN = /^[a-zA-Z0-9-]{1,39}$/;
const REPOSITORY = /^[a-zA-Z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;
const WORKFLOW =
  /^[a-zA-Z0-9-]{1,39}\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}\/\.github\/workflows\/[A-Za-z0-9_-][A-Za-z0-9._-]*\.ya?ml@(?:[a-f0-9]{40}|refs\/(?:heads|tags)\/(?!.*(?:\.\.|\/\/|\/\.|\.lock(?:\/|$)))[A-Za-z0-9_-][A-Za-z0-9._/-]*(?<![./]))$/;
const SCOPE = /^[a-z:_]{1,40}$/;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** A name part. `--` is the separator between parts, so a part cannot contain it. */
const PART = /^[A-Za-z0-9][A-Za-z0-9._-]{0,30}$/;
const GROUP = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
const part = z
  .string()
  .regex(PART)
  .refine((value) => !value.includes('--'));
const unique = (items: string[]) => new Set(items).size === items.length;

const uniqueList = (pattern: RegExp) =>
  z
    .array(z.string().regex(pattern))
    .max(64)
    .refine((items) => new Set(items).size === items.length)
    .default([]);

const GithubPolicySchema = z.strictObject({
  manager: z
    .union([
      z.literal('fleet'),
      z.strictObject({ login: z.string().regex(LOGIN) }),
    ])
    .default('fleet'),
  credential: z.enum(['shared', 'per-node']).default('shared'),
  scopes: uniqueList(SCOPE),
  repositories: uniqueList(REPOSITORY),
  organizations: uniqueList(LOGIN),
  sandbox: z.string().regex(REPOSITORY).optional(),
  runners: z
    .strictObject({
      organization: z.string().regex(LOGIN),
      globalNamespace: part,
      name: part,
      labels: z
        .array(z.string().regex(LABEL))
        .min(1)
        .max(16)
        .refine(unique)
        .optional(),
      group: z
        .string()
        .regex(GROUP)
        .refine((value) => value.trim() === value)
        .optional(),
      count: z.number().int().min(1).max(64).default(1),
      workflows: z
        .array(z.string().max(512).regex(WORKFLOW))
        .min(1)
        .max(50)
        .refine(unique),
      app: z.strictObject({
        clientId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/),
        installationId: z.number().int().positive().max(2_147_483_647),
      }),
    })
    .refine(({ group, name }) => (group ?? name).toLowerCase() !== 'default')
    .refine(({ organization, workflows }) =>
      workflows.every((workflow) => workflow.startsWith(organization + '/'))
    )
    .optional(),
});

export function parseGithubPolicy(value: unknown): GithubPolicy {
  const parsed = GithubPolicySchema.safeParse(value);
  if (!parsed.success)
    throw new FleetUsageError(
      'Invalid github block in fleet.json. "manager" is "fleet" or {"login": ...}, "credential" is "shared" or "per-node", "scopes", "repositories" (owner/name) and "organizations" are lists, "sandbox" is owner/name. "runners", when set, names an organisation, a global namespace, a namespace, a dedicated group other than Default, exact workflows (owner/repo/.github/workflows/file.yml@refs/heads/main or a tag or SHA) and the GitHub App that registers its runners.'
    );
  const { sandbox, runners, ...rest } = parsed.data;
  return {
    ...rest,
    ...(sandbox === undefined ? {} : { sandbox }),
    ...(runners === undefined ? {} : { runners: compactRunners(runners) }),
  };
}

function compactRunners(
  value: NonNullable<z.infer<typeof GithubPolicySchema>['runners']>
): GithubRunners {
  const { labels, ...rest } = value;
  return {
    ...rest,
    labels: labels ?? [value.name],
    group: value.group ?? value.name,
  };
}

export type GithubRole = 'manager' | 'worker';

/** What GitHub sign-in on one node is held to. */
export interface GithubNode {
  role: GithubRole;
  /** The node's id: it names a per-node credential. */
  node: string;
  /** The login the node must be signed in as; null when the fleet declares
   * none (no worker policy).
   */
  login: string | null;
  /** Whether homelab signs this node in from the stored credential, or only
   * checks a person's own login.
   */
  managed: boolean;
}

export function githubPolicy(definition: FleetDefinition): GithubPolicy {
  return definition.github ?? DEFAULT_GITHUB;
}

/** Also usable with the previous, possibly older, document in a dry run. */
export function hasWorkerRunners(definition: unknown, node: string): boolean {
  const github = record(definition) ? definition['github'] : undefined;
  return (
    record(github) &&
    record(github['runners']) &&
    allowsWorkload(definition, node, 'ci')
  );
}

/** The same decision drives installation, registration and health checks. */
export function workerRunners(
  definition: FleetDefinition,
  node: string
): GithubRunners | undefined {
  return hasWorkerRunners(definition, node)
    ? githubPolicy(definition).runners
    : undefined;
}

/** The manager when `node` is not a declared worker. */
export function githubNode(
  definition: FleetDefinition,
  named?: string
): GithubNode {
  // The sign-in job names the machine by its host name, which a rename of the
  // worker leaves as it is.
  const node = named === undefined ? named : currentId(definition, named);
  const policy = githubPolicy(definition);
  const fleetLogin = definition.worker?.githubLogin ?? null;
  if (node !== undefined && definition.workers.some((w) => w.id === node))
    return { role: 'worker', node, login: fleetLogin, managed: true };
  const personal = policy.manager !== 'fleet';
  return {
    role: 'manager',
    node: definition.manager.id,
    login: policy.manager === 'fleet' ? fleetLogin : policy.manager.login,
    managed: !personal,
  };
}
