import type { ReleaseRecord } from './record';

/** How long after a dispatch for the same commit the anchor waits before
 * starting catch-up again: catch-up itself is idempotent, but a failing CI
 * run waits for a fix, not for another dispatch. */
export const CATCH_UP_RETRY_MS = 15 * 60_000;

export interface CatchUpServices {
  /** The repository `owner/name`, or null when the package names none. */
  repository: () => string | null;
  /** A token with `actions: write` on the repository, or null: the anchor
   * dispatches nothing without one. Read by purpose, never logged. */
  token: () => Promise<string | null>;
  fetch?: typeof fetch;
}

type Client = {
  api: string;
  headers: Record<string, string>;
  send: typeof fetch;
};

/** Start `catch-up.yml` when main's newest commit is past the newest release
 * the anchor dealt with, so a merge made with a workflow's own token still
 * gets CI and its release within one look instead of waiting for the next
 * pull request or the half-hour schedule. The dispatch itself only starts
 * catch-up; catch-up decides whether CI or the release is missing, and
 * records nothing but the commit and the time, once per dispatch.
 *
 * Returns the record to keep when a dispatch was started, else null: the
 * caller keeps the record it already has.
 */
export async function dispatchCatchUp(
  last: ReleaseRecord | undefined,
  services: CatchUpServices,
  now: Date
): Promise<ReleaseRecord | null> {
  const repository = services.repository();
  const token = repository && (await services.token().catch(() => null));
  if (!repository || !token || !last?.revision) return null;
  const client: Client = {
    api: `https://api.github.com/repos/${repository}`,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
    },
    send: services.fetch ?? fetch,
  };
  const head = await mainHead(client);
  if (
    !head ||
    head.sha === last.revision ||
    recentlyDispatched(last, head.sha, now)
  )
    return null;
  const response = await client.send(
    `${client.api}/actions/workflows/catch-up.yml/dispatches`,
    {
      method: 'POST',
      headers: { ...client.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ref: head.branch }),
    }
  );
  return response.ok
    ? { ...last, catchUpHead: head.sha, catchUpAt: now.toISOString() }
    : null;
}

/** Main's branch and newest commit, or null when GitHub does not say. */
async function mainHead(
  client: Client
): Promise<{ branch: string; sha: string } | null> {
  const getJson = async (path: string): Promise<Record<string, unknown>> => {
    const response = await client.send(`${client.api}${path}`, {
      headers: client.headers,
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
    return (await response.json()) as Record<string, unknown>;
  };
  const branch = (await getJson(''))['default_branch'];
  const sha =
    typeof branch === 'string'
      ? (await getJson(`/commits/${encodeURIComponent(branch)}`))['sha']
      : undefined;
  return typeof branch === 'string' && typeof sha === 'string'
    ? { branch, sha }
    : null;
}

/** Whether this commit was already dispatched within the retry wait. */
function recentlyDispatched(
  last: ReleaseRecord,
  head: string,
  now: Date
): boolean {
  return (
    last.catchUpHead === head &&
    now.getTime() - Date.parse(last.catchUpAt ?? '') < CATCH_UP_RETRY_MS
  );
}
