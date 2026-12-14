/** One open issue per tier and job. A failure or a cancellation updates it,
 * a success closes it, and a skip leaves it: a skipped job did not pass.
 * CI and Nightly pass the tier they planned. Release passes `publish`,
 * the weekly machine tests pass `vm` and `tailnet`, and catch-up passes
 * `catch-up`. */
export function issueTitle(tier: string, job: string): string {
  return `CI failure: ${tier} / ${job}`;
}

export function queueAction(result: string): 'upsert' | 'close' | 'leave' {
  if (result === 'failure' || result === 'cancelled') return 'upsert';
  if (result === 'success') return 'close';
  return 'leave';
}

export function issueBody(input: {
  tier: string;
  job: string;
  result: string;
  sha: string;
  url: string;
}): string {
  return [
    `Tier: ${input.tier}`,
    `Job: ${input.job}`,
    `Result: ${input.result}`,
    `Commit: ${input.sha}`,
    `Run: ${input.url}`,
  ].join('\n');
}

interface Listed {
  number: number;
  title: string;
}

export function readResults(raw: string): Record<string, string> {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error('RESULTS is not a job map.');
  const results: Record<string, string> = {};
  for (const [job, value] of Object.entries(parsed))
    results[job] = resultOf(job, value);
  if (Object.keys(results).length === 0)
    throw new Error('RESULTS names no job.');
  return results;
}

function resultOf(job: string, value: unknown): string {
  if (!value || typeof value !== 'object' || !('result' in value))
    throw new Error(`RESULTS has no result for ${job}.`);
  const result = value.result;
  if (typeof result !== 'string')
    throw new Error(`RESULTS has no result for ${job}.`);
  return result;
}

function gh(args: string[]): { ok: boolean; stdout: string } {
  try {
    const result = Bun.spawnSync(['gh', ...args], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    return {
      ok: result.exitCode === 0,
      stdout: new TextDecoder().decode(result.stdout),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'gh failed';
    process.stderr.write(`${message}\n`);
    return { ok: false, stdout: '' };
  }
}

type Github = typeof gh;

// The required check sits on the path to every merge. Read the tier once,
// including unlabelled issues left by a run without permission to label.
function openIssues(tier: string, run: Github): Map<string, number> | null {
  const listed = run([
    'issue',
    'list',
    '--state',
    'open',
    '--limit',
    '100',
    '--json',
    'number,title',
    '--search',
    `"CI failure: ${tier} /" in:title`,
  ]);
  if (!listed.ok) return null;
  try {
    const issues = JSON.parse(listed.stdout) as Listed[];
    // Never infer that an issue is absent from an incomplete response.
    if (!Array.isArray(issues) || issues.length >= 100) return null;
    const open = new Map<string, number>();
    for (const { title, number } of issues) {
      if (typeof title !== 'string' || !Number.isSafeInteger(number))
        return null;
      if (!open.has(title)) open.set(title, number);
    }
    return open;
  } catch {
    return null;
  }
}

function upsertIssue(
  run: Github,
  number: number | undefined,
  title: string,
  body: string
): boolean {
  if (number !== undefined)
    return run(['issue', 'comment', String(number), '--body', body]).ok;
  const labelled = run([
    'label',
    'create',
    'ci-failure',
    '--color',
    'B60205',
    '--force',
  ]).ok;
  // A lost response does not mean the write failed. Never submit it twice.
  return run([
    'issue',
    'create',
    '--title',
    title,
    '--body',
    body,
    ...(labelled ? ['--label', 'ci-failure'] : []),
  ]).ok;
}

function closeIssue(
  run: Github,
  number: number | undefined,
  body: string
): boolean {
  if (number === undefined) return true;
  return run([
    'issue',
    'close',
    String(number),
    '--reason',
    'completed',
    '--comment',
    body,
  ]).ok;
}

export function updateQueue(
  tier: string,
  results: Record<string, string>,
  run: Github
): boolean {
  const jobs = Object.entries(results).filter(
    ([, result]) => queueAction(result) !== 'leave'
  );
  if (!jobs.length) return true;
  const open = openIssues(tier, run);
  if (!open) return false;
  let ok = true;
  for (const [job, result] of jobs) {
    const title = issueTitle(tier, job);
    const number = open.get(title);
    const body = issueBody({
      tier,
      job,
      result,
      sha: process.env['HEAD_SHA'] ?? '',
      url: process.env['RUN_URL'] ?? '',
    });
    const updated =
      queueAction(result) === 'close'
        ? closeIssue(run, number, body)
        : upsertIssue(run, number, title, body);
    if (!updated) ok = false;
  }
  return ok;
}

function main(): number {
  const tier = process.env['TIER'];
  const raw = process.env['RESULTS'];
  if (!tier || !raw) {
    process.stderr.write('TIER and RESULTS are required.\n');
    return 1;
  }
  let results: Record<string, string>;
  try {
    results = readResults(raw);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'RESULTS is malformed.';
    process.stderr.write(`${message}\n`);
    return 1;
  }
  if (!updateQueue(tier, results, gh))
    process.stderr.write(
      'The failure queue could not be updated. A fork token cannot open issues.\n'
    );
  return 0;
}

if (import.meta.main) process.exit(main());
