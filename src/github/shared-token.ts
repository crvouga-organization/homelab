import { allowsWorkload } from '../../bootstrap/worker-workloads';
import type { FleetDefinition } from '../definition';
import { FleetUsageError } from '../errors';
import { mapBounded } from '../report';
import {
  openSecretStore,
  requireWritable,
  type SecretStore,
  type SignIn,
} from '../secrets-store';
import { shellQuote, sshArgs } from '../ssh';
import type { Check, FleetNode, NodeReport, Runner } from '../types';
import { workerGithubCheck } from '../worker-access-checks';
import { missingScopes, parseResponse } from './checks';
import { signInCode } from './converge';
import { githubPolicy } from './policy';
import { GITHUB_STEP_TIMEOUT_MS, refused, TOKEN } from './sync';

export interface SharedTokenServices {
  run: Runner;
  home: string;
  /** Asks for one hidden value on the terminal; null when there is none. */
  ask: ((question: string) => Promise<string>) | null;
  /** Shows the operator a line before a question. */
  say: (text: string) => void;
  signIn: SignIn;
  now: () => Date;
  /** The enrolled workers that are not parked. */
  nodes: FleetNode[];
}

/** What gh itself needs to accept a token (`gh auth login --with-token`):
 * without them no worker could sign in, whatever the fleet declares.
 */
const GH_SCOPES = ['repo', 'read:org'];
/** What a fleet that declares no scopes is offered. */
const DEFAULT_SCOPES = ['repo', 'read:org', 'workflow', 'gist'];

/** GitHub's page for a new classic token, filled in. */
export function tokenLink(scopes: string[], now: Date): string {
  const wanted = scopes.length
    ? [...new Set([...scopes, ...GH_SCOPES])]
    : DEFAULT_SCOPES;
  const day = now.toISOString().slice(0, 10);
  return `https://github.com/settings/tokens/new?description=homelab-fleet-${day}&scopes=${wanted.join(',')}`;
}

const check = (
  status: Check['status'],
  summary: string,
  action?: string
): Check => ({
  id: 'github:token-store',
  status,
  summary,
  ...(action ? { remedy: { action } } : {}),
});

const NOTHING_STORED = 'Nothing was stored.';

/** Why GitHub's answer for the token rules it out, or null when it does not.
 * The token is in gh's environment, never in an argument, and nothing gh
 * prints is kept.
 */
async function unsuitable(
  token: string,
  definition: FleetDefinition,
  run: Runner
): Promise<Check | null> {
  const answer = await run(['gh', 'api', '--include', 'user'], {
    timeoutMs: GITHUB_STEP_TIMEOUT_MS,
    env: { GH_TOKEN: token, GITHUB_TOKEN: undefined },
  });
  if (!answer.ok)
    return refused(answer) === 'GITHUB_TOKEN_REJECTED'
      ? check(
          'fail',
          'GITHUB_TOKEN_REJECTED',
          `GitHub refuses this token. ${NOTHING_STORED} Copy the token again, or create another one.`
        )
      : check(
          'fail',
          'GITHUB_UNREACHABLE',
          `GitHub did not answer gh on this manager, so the token could not be verified. ${NOTHING_STORED} Check the network and that gh runs here, then repeat the command.`
        );
  const { headers, body } = parseResponse(answer.stdout);
  if (body?.['login'] !== definition.worker?.githubLogin)
    return check(
      'fail',
      'GITHUB_LOGIN_MISMATCH',
      `This token belongs to another account than worker.githubLogin in fleet.json. ${NOTHING_STORED} Open the link while signed in to GitHub as the fleet login.`
    );
  const granted = headers['x-oauth-scopes'];
  if (granted === undefined)
    return check(
      'fail',
      'GITHUB_SCOPES_NOT_OBSERVABLE',
      `This token reports no scopes (a fine-grained token), so it cannot be held to the ones the fleet declares. ${NOTHING_STORED} Create a classic token with the link.`
    );
  const missing = missingScopes(granted, [
    ...new Set([...githubPolicy(definition).scopes, ...GH_SCOPES]),
  ]);
  return missing.length
    ? check(
        'fail',
        `GITHUB_PERMISSION_MISSING: ${missing.join(', ')}`,
        `The token lacks the scopes named. ${NOTHING_STORED} Create one with the link, which selects them.`
      )
    : null;
}

/** Writes the token and reads it back in the same session. */
async function writeAndRead(store: SecretStore, token: string): Promise<Check> {
  if (!(await store.write('github-token', token)))
    return check(
      'fail',
      'GITHUB_TOKEN_NOT_STORED',
      'The secrets provider refused the write. Verify that worker.vaultUser may write the document fleet.json names for github-token (or that this account may write the secrets directory), then repeat the command.'
    );
  if ((await store.read('github-token')) !== token)
    return check(
      'fail',
      'GITHUB_TOKEN_READ_BACK_MISMATCH',
      'The secrets provider took the token but does not return it, so no worker was told to use it. Something else may be writing github-token, or the login may not read it: look at that document, then repeat the command.'
    );
  return check(
    'pass',
    'The fleet GitHub token is in the secrets provider, and was read back.'
  );
}

/** The same, and the session is ended whatever came of it. */
async function keep(store: SecretStore, token: string): Promise<Check[]> {
  const session: Check[] = [];
  try {
    session.push(await writeAndRead(store, token));
  } finally {
    if (!(await store.close()))
      session.push(
        check(
          'warn',
          'VAULT_SESSION_NOT_REVOKED',
          'The Vault session opened to store the token could not be revoked; it ends at its own TTL. Nothing holds its token any more.'
        )
      );
  }
  return session;
}

/** Has one worker run its sign-in job now, instead of at its next timer. It
 * is the job `worker:github-sync` answers for: a pull would do nothing on a
 * worker that is up to date.
 */
async function signInWorker(node: FleetNode, run: Runner): Promise<Check> {
  const job = `export PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:$PATH"; cd "$HOME/.local/share/personal/fleet/current" && exec mise exec --locked bun -- bun bootstrap/worker-github.ts --node ${shellQuote(node.id)}`;
  const result = await run([...sshArgs(node), job], { timeoutMs: 240_000 });
  const code = signInCode(result.stdout);
  if (!code)
    return {
      id: 'worker:github-sync',
      status: 'fail',
      summary: 'GITHUB_SIGN_IN_UNCONFIRMED',
      remedy: {
        action: `${node.id} did not answer over SSH, or did not report its sign-in. The token is stored: the worker signs in by itself within ten minutes of being back, and homelab check --workers then says so. If it stays away, homelab converge --node ${node.id} names what is wrong.`,
      },
    };
  if (code === 'GITHUB_TOKEN_MISSING')
    return {
      ...workerGithubCheck(code),
      remedy: {
        action: `The token is stored, so ${node.id} could not read it: its own login to the secrets provider is missing or has lapsed (worker:vault-renewal in homelab check --workers), or it keeps its secrets apart from this manager's. Fix that; the worker then signs in by itself within ten minutes.`,
      },
    };
  return workerGithubCheck(code);
}

/** `state --github-token`: takes the fleet's shared token from the terminal,
 * verifies it with GitHub, stores it through the secrets provider and signs
 * every worker in with it. Nothing is stored unless GitHub says the token is
 * the fleet login's and has the scopes the fleet needs.
 */
export async function storeSharedToken(
  definition: FleetDefinition,
  services: SharedTokenServices
): Promise<NodeReport[]> {
  const policy = githubPolicy(definition);
  const manager = (checks: Check[]): NodeReport[] => [
    { node: definition.manager.id, checks },
  ];
  if (!definition.worker?.githubLogin)
    throw new FleetUsageError(
      'Declare the fleet GitHub login as worker.githubLogin in fleet.json first: the token must be its.'
    );
  if (policy.credential === 'per-node')
    throw new FleetUsageError(
      'This fleet gives every node a GitHub token of its own (github.credential "per-node"); --github-token stores the shared one.'
    );
  requireWritable(definition.secrets, 'github-token');
  if (!services.ask)
    throw new FleetUsageError(
      '--github-token asks for the token on the terminal and never takes it from an argument. Run it in a terminal, without --json or --non-interactive.'
    );
  services.say(
    `Create a token as ${definition.worker.githubLogin}:\n  ${tokenLink(policy.scopes, services.now())}`
  );
  const token = (
    await services.ask('Fleet GitHub token (input is hidden)')
  ).trim();
  if (!TOKEN.test(token))
    return manager([
      check(
        'fail',
        'GITHUB_TOKEN_MALFORMED',
        `What was entered is not a GitHub token. ${NOTHING_STORED} Repeat the command and paste the token GitHub shows once.`
      ),
    ]);
  const refusal = await unsuitable(token, definition, services.run);
  if (refusal) return manager([refusal]);
  if (definition.secrets.provider === 'vault')
    services.say(`Log in to Vault as ${definition.worker.vaultUser}.`);
  const store = await openSecretStore(
    definition.secrets,
    definition.worker.vaultUser,
    services
  );
  if (!store)
    return manager([
      check(
        'fail',
        'VAULT_LOGIN_REQUIRED',
        `Vault did not accept the login. ${NOTHING_STORED} Repeat the command with the password of worker.vaultUser.`
      ),
    ]);
  const kept = await keep(store, token);
  if (kept[0]!.status === 'fail') return manager(kept);
  const developers = services.nodes.filter((node) =>
    allowsWorkload(definition, node.id, 'development')
  );
  const workers = await mapBounded(developers, async (node) => ({
    node: node.id,
    checks: [await signInWorker(node, services.run)],
  }));
  return [...manager(kept), ...workers];
}
