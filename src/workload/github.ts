import type { Runner } from '../types';
import { checksOf } from './collect/t3';
import { known, list, row, text, time } from './collect/names';
import type { FactOf } from './schema';

/** What became of the pull requests agents worked on, from GitHub's own API
 * through the signed-in `gh`. Titles, bodies and authors are never asked for.
 */
const URL =
  /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)$/;
const BATCH = 40;
const PARALLEL = 3;

const FIELDS =
  'state createdAt mergedAt closedAt additions deletions changedFiles commits(last:1){nodes{commit{statusCheckRollup{state}}}}';

function query(urls: string[]): string {
  const parts = urls.map((url, index) => {
    const [, owner, repository, number] = URL.exec(url)!;
    return `p${index}:repository(owner:"${owner}",name:"${repository}"){pullRequest(number:${number}){${FIELDS}}}`;
  });
  return `query{${parts.join(' ')}}`;
}

function pullFact(
  url: string,
  value: unknown,
  synced: number
): FactOf<'pull'> | null {
  const pull = row(row(value)['pullRequest']);
  const state = text(pull['state'])?.toLowerCase();
  if (state !== 'open' && state !== 'merged' && state !== 'closed') return null;
  const commit = row(row(list(row(pull['commits'])['nodes'])[0])['commit']);
  const rollup = row(commit['statusCheckRollup'])['state'];
  return {
    kind: 'pull',
    key: url,
    synced,
    state,
    created: time(pull['createdAt']),
    merged: time(pull['mergedAt']),
    closed: time(pull['closedAt']),
    added: known(pull['additions']),
    removed: known(pull['deletions']),
    files: known(pull['changedFiles']),
    checks: rollup ? checksOf(rollup) : 'none',
  };
}

export async function pullStates(
  urls: string[],
  run: Runner,
  now: number
): Promise<{ pulls: FactOf<'pull'>[]; asked: number; failed: number }> {
  const known = urls.filter((url) => URL.test(url)).sort();
  const batches: string[][] = [];
  for (let from = 0; from < known.length; from += BATCH)
    batches.push(known.slice(from, from + BATCH));
  const pulls: FactOf<'pull'>[] = [];
  const ask = async () => {
    for (let batch = batches.shift(); batch; batch = batches.shift()) {
      const result = await run(
        ['gh', 'api', 'graphql', '-f', `query=${query(batch)}`],
        { timeoutMs: 30_000 }
      );
      // One repository that is gone fails the command but not the others.
      let data: Record<string, unknown> = {};
      try {
        data = row(row(JSON.parse(result.stdout))['data']);
      } catch {}
      batch.forEach((url, index) => {
        const pull = pullFact(url, data[`p${index}`], now);
        if (pull) pulls.push(pull);
      });
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, ask));
  return {
    pulls: pulls.sort((a, b) => (a.key < b.key ? -1 : 1)),
    asked: known.length,
    failed: known.length - pulls.length,
  };
}
