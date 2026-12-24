import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { Runner } from '../types';
import type { EvaluationResult } from './assumptions';
import { list, row, text } from './collect/names';
import { local, type RunnerServices } from './runner';
import { summarize } from './statistics';
import type { WorkloadStore } from './store';

/** Whether a model does the work, apart from how fast. The tasks are pull
 * requests the agents once merged that came with tests: the model gets the
 * code as it was before and the description, and the tests of the pull
 * request decide. The set holds private descriptions, so it stays in the
 * profiler's directory and goes to no endpoint outside this network. */
const relative = z
  .string()
  .max(400)
  .regex(/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^\0\n]+$/);
const commit = z.string().regex(/^[0-9a-f]{40}$/);

const CHECKS = [
  'valid',
  'the tests pass without the change',
  'the tests fail with the change',
  'the setup fails',
  'the repository could not be read',
] as const;
export type GoldCheck = (typeof CHECKS)[number];

const task = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]{1,40}$/),
  repository: z.string().regex(/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/),
  /** The merged commit; the task begins at its first parent. */
  merged: commit,
  description: z.string().min(1).max(40_000),
  tests: z.array(relative).min(1),
  /** Run in the task's directory; `{tests}` becomes the test files. */
  setup: z.string().max(2000),
  test: z.string().min(1).max(2000),
  checked: z.enum(CHECKS).nullable(),
});
export type Task = z.infer<typeof task>;
const taskSet = z.strictObject({
  version: z.literal(1),
  tasks: z.array(task).min(1).max(500),
});
export type TaskSet = z.infer<typeof taskSet>;

export function readTasks(file: string): TaskSet {
  try {
    return taskSet.parse(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    throw new Error('WORKLOAD_TASKS_INVALID');
  }
}

/** Only results over the same tasks compare. */
export const digestOf = (tasks: Task[]): string =>
  createHash('sha256')
    .update(
      JSON.stringify(
        tasks.map(({ id, repository, merged, test }) => [
          id,
          repository,
          merged,
          test,
        ])
      )
    )
    .digest('hex')
    .slice(0, 16);

const PULL =
  /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/pull\/(\d+)$/;
const TEST =
  /(^|\/)(tests?|__tests__|spec|features)\/|[._-](test|spec)\.[a-z]+$|(^|\/)test_[^/]+$/;
/** Sizes a task can have, in lines changed: as many are drawn of each. */
const SIZES = [
  [10, 80],
  [80, 250],
  [250, 800],
] as const;

/** How to set up and test a repository, where its tests say so. */
function commandsFor(tests: string[]): Pick<Task, 'setup' | 'test'> {
  if (tests.every((path) => path.endsWith('.py')))
    return {
      setup: 'python3 -m venv .venv && .venv/bin/pip install pytest',
      test: '.venv/bin/python -m pytest {tests}',
    };
  return {
    setup: 'bun install --frozen-lockfile',
    test: 'bun test {tests}',
  };
}

async function drafted(
  url: string,
  id: string,
  run: Runner
): Promise<Task | null> {
  const [, repository, number] = PULL.exec(url)!;
  const ask = async (path: string): Promise<unknown> => {
    const { ok, stdout } = await run(
      ['gh', 'api', `repos/${repository}/pulls/${number}${path}`],
      { timeoutMs: 30_000 }
    );
    return ok ? JSON.parse(stdout) : null;
  };
  const [pull, files] = await Promise.all([
    ask(''),
    ask('/files?per_page=100'),
  ]);
  const paths = list(files).flatMap((entry) => {
    const { filename, status } = row(entry);
    return status === 'removed' ? [] : [String(filename)];
  });
  // Tests a runner can be given: not what they read.
  const tests = paths.filter((path) =>
    /[._-]test\.[jt]sx?$|_test\.py$|(^|\/)test_[^/]+\.py$/.test(path)
  );
  const sources = paths.filter((path) => !TEST.test(path));
  const merged = text(row(pull)['merge_commit_sha']);
  const title = text(row(pull)['title']);
  if (!tests.length || !sources.length || !merged || !title) return null;
  const parsed = task.safeParse({
    id,
    repository,
    merged,
    description: `${title}\n\n${text(row(pull)['body']) ?? ''}`
      .slice(0, 20_000)
      .trim(),
    tests,
    ...commandsFor(tests),
    checked: null,
  });
  return parsed.success ? parsed.data : null;
}

/** Draws merged pull requests of every size, the newest first, evenly from
 * the repositories they are of. */
export async function draftTasks(
  store: WorkloadStore,
  run: Runner,
  count: number,
  source?: string
): Promise<TaskSet | null> {
  // A pull request counts for an agent when one of its sessions worked on it.
  const by = source
    ? new Set(
        store
          .all<{ pull: string }>(
            'SELECT p.pull AS pull FROM pullLink p JOIN session s ON s.key=p.owner WHERE s.source=? UNION SELECT p.pull FROM pullLink p JOIN link l ON l.thread=p.owner JOIN session s ON s.key=l.session WHERE s.source=?',
            source,
            source
          )
          .map(({ pull }) => pull)
      )
    : null;
  const pulls = store
    .all<{ key: string; lines: number }>(
      "SELECT key, added+removed AS lines FROM pull WHERE state='merged' AND checks='passing' AND files BETWEEN 2 AND 25 ORDER BY merged DESC, key"
    )
    .filter(({ key }) => PULL.test(key) && (by?.has(key) ?? true));
  const found: Task[] = [];
  for (const [low, high] of SIZES) {
    const queues = new Map<string, string[]>();
    for (const { key, lines } of pulls)
      if (lines >= low && lines < high) {
        const [, repository = ''] = PULL.exec(key)!;
        queues.set(repository, [...(queues.get(repository) ?? []), key]);
      }
    const wanted = found.length + Math.ceil(count / SIZES.length);
    // Most pull requests have no test of their own: look at a few times more.
    let looks = count * 3;
    while (found.length < wanted && looks > 0) {
      const round = [...queues.values()].flatMap(
        (queue) => queue.shift() ?? []
      );
      if (!round.length) break;
      looks -= round.length;
      const made = await Promise.all(
        round.map((url) => {
          const [, repository = '', number] = PULL.exec(url)!;
          const id = `${repository
            .split('/')[1]!
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')}-${number}`;
          return drafted(url, id.slice(-40).replace(/^-/, ''), run);
        })
      );
      found.push(
        ...made.flatMap((entry) => entry ?? []).slice(0, wanted - found.length)
      );
    }
  }
  return found.length ? { version: 1, tasks: found } : null;
}

export interface EvaluationServices {
  /** Where repositories and working copies are kept. */
  root: string;
  run: Runner;
  /** Directories of tools the tasks may use, and what must be seen for them
   * to run. */
  tools: { path: string[]; mounts: string[] };
  benchmark: RunnerServices;
}

const MINUTE = 60_000;
const TEST_TIMEOUT_MS = 10 * MINUTE;
const COMMAND_TIMEOUT_MS = 3 * MINUTE;

/** A shell that sees the working copy, the system's programs and nothing of
 * this user: no home, no keys, and no network unless it is the setup. */
export function sandboxed(
  directory: string,
  command: string,
  {
    tools,
    network,
    answer,
  }: {
    tools: EvaluationServices['tools'];
    network: boolean;
    /** The finished change, to be read at /answer. */
    answer?: string;
  }
): string[] {
  const visible = ['/usr', '/etc/ssl', '/etc/passwd', '/etc/group'];
  return [
    'bwrap',
    '--die-with-parent',
    '--new-session',
    '--unshare-all',
    ...(network ? ['--share-net'] : []),
    '--clearenv',
    ...visible.flatMap((path) => ['--ro-bind-try', path, path]),
    ...(network
      ? ['/etc/resolv.conf', '/run/systemd/resolve'].flatMap((path) => [
          '--ro-bind-try',
          path,
          path,
        ])
      : []),
    ...['bin', 'sbin', 'lib', 'lib64'].flatMap((name) => [
      '--symlink',
      `usr/${name}`,
      `/${name}`,
    ]),
    ...tools.mounts.flatMap((path) => ['--ro-bind-try', path, path]),
    ...['--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp'],
    ...['--bind', directory, '/work', '--chdir', '/work'],
    ...(answer ? ['--ro-bind', answer, '/answer'] : []),
    ...['--setenv', 'HOME', '/work/.home'],
    ...['--setenv', 'PATH', [...tools.path, '/usr/bin', '/bin'].join(':')],
    ...['--setenv', 'CI', '1'],
    ...['bash', '-c', command],
  ];
}

const quoted = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;

/** One task's working copy, without the history that holds the answer. */
class Copy {
  private static readonly cloning = new Map<string, Promise<boolean>>();
  readonly directory: string;
  private readonly mirror: string;
  private readonly answer: string;

  constructor(
    private readonly task: Task,
    private readonly services: EvaluationServices
  ) {
    const { root } = services;
    this.directory = join(root, 'work', task.id);
    this.answer = join(root, 'answers', task.id);
    this.mirror = join(
      root,
      'repositories',
      `${task.repository.replace('/', '__')}.git`
    );
  }

  private git(...args: string[]) {
    return this.services.run(['git', '-C', this.mirror, ...args], {
      timeoutMs: 5 * MINUTE,
    });
  }

  private async export(revision: string, to: string): Promise<boolean> {
    const archive = `${to}.tar`;
    rmSync(to, { recursive: true, force: true });
    mkdirSync(to, { recursive: true, mode: 0o700 });
    const made =
      (await this.git('archive', '-o', archive, revision)).ok &&
      (await this.services.run(['tar', '-xf', archive, '-C', to])).ok;
    rmSync(archive, { force: true });
    return made;
  }

  /** The repository, whole: a clone that was cut off is not one. */
  private async cloned(): Promise<boolean> {
    const { run } = this.services;
    const { repository, merged } = this.task;
    if (!existsSync(this.mirror)) {
      const partial = `${this.mirror}.partial`;
      rmSync(partial, { recursive: true, force: true });
      mkdirSync(dirname(this.mirror), { recursive: true, mode: 0o700 });
      const { ok } = await run(
        ['gh', 'repo', 'clone', repository, partial, '--', '--bare'],
        { timeoutMs: 20 * MINUTE }
      );
      if (!ok) return false;
      renameSync(partial, this.mirror);
    }
    return (
      (await this.git('cat-file', '-e', merged)).ok ||
      (await this.git('fetch', '--quiet', 'origin', merged)).ok
    );
  }

  /** Lays out the code before the change, and the change beside it. */
  async prepare(): Promise<boolean> {
    const { merged } = this.task;
    // Tasks of one repository share its clone, one after another.
    const before = Copy.cloning.get(this.mirror) ?? Promise.resolve(true);
    const ready = before.then(() => this.cloned());
    Copy.cloning.set(this.mirror, ready);
    return (
      (await ready) &&
      (await this.export(`${merged}^1`, this.directory)) &&
      (await this.export(merged, this.answer))
    );
  }

  shell(command: string, timeoutMs: number) {
    return this.inside(command, { network: false, timeoutMs });
  }

  private inside(
    command: string,
    options: { network: boolean; timeoutMs: number; answer?: string }
  ) {
    const { run, tools } = this.services;
    return run(sandboxed(this.directory, command, { tools, ...options }), {
      timeoutMs: options.timeoutMs,
    });
  }

  async setup(): Promise<boolean> {
    mkdirSync(join(this.directory, '.home'), { recursive: true });
    const options = { network: true, timeoutMs: TEST_TIMEOUT_MS };
    return !this.task.setup || (await this.inside(this.task.setup, options)).ok;
  }

  /** Copies from the finished change, in the sandbox: a link a model left
   * behind leads nowhere out of it. */
  private copied(command: string) {
    return this.inside(command, {
      network: false,
      timeoutMs: TEST_TIMEOUT_MS,
      answer: this.answer,
    });
  }

  /** The pull request's tests, over whatever was made of them. */
  async test(): Promise<boolean> {
    const tests = this.task.tests.map(quoted);
    const placed = tests.map(
      (path) =>
        `rm -rf ${path} && mkdir -p "$(dirname ${path})" && cp -a /answer/${path} ${path}`
    );
    const command = this.task.test.replaceAll('{tests}', tests.join(' '));
    return (await this.copied([...placed, command].join(' && '))).ok;
  }

  /** Puts the whole change in place. */
  async solve(): Promise<void> {
    await this.copied('cp -a /answer/. .');
  }

  remove(): void {
    for (const path of [this.directory, this.answer])
      rmSync(path, { recursive: true, force: true });
  }
}

/** Whether a task tells a right answer from none: its tests must fail before
 * the change and pass after it. No model is asked. */
export async function checkTask(
  task: Task,
  services: EvaluationServices
): Promise<GoldCheck> {
  const copy = new Copy(task, services);
  try {
    if (!(await copy.prepare())) return 'the repository could not be read';
    if (!(await copy.setup())) return 'the setup fails';
    if (await copy.test()) return 'the tests pass without the change';
    await copy.solve();
    // The change may have changed what is installed.
    if (!(await copy.setup())) return 'the setup fails';
    return (await copy.test()) ? 'valid' : 'the tests fail with the change';
  } finally {
    copy.remove();
  }
}

export interface ModelOptions {
  endpoint: string;
  model: string;
  key?: string;
  /** Requests one task may take, and minutes. */
  turns: number;
  minutes: number;
}

export interface Attempt {
  id: string;
  resolved: boolean;
  /** The endpoint or the machine failed, not the model. */
  invalid: boolean;
  seconds: number;
  requests: number;
  outputTokens: number;
}

const SHELL = {
  type: 'function',
  function: {
    name: 'shell',
    description:
      'Run a bash command in the repository. There is no network. Output is cut to 20,000 characters.',
    parameters: {
      type: 'object',
      properties: { command: { type: 'string' } },
      required: ['command'],
    },
  },
};
const INSTRUCTIONS =
  'You are a software engineer. The repository is in the current directory, its dependencies are installed. Do the task the user describes: read the code, change it with shell commands and run the tests that matter. Tests you cannot see decide whether it is done. When it is, answer without calling a tool.';
const OUTPUT_LIMIT = 20_000;

function clipped(output: string): string {
  if (output.length <= OUTPUT_LIMIT) return output;
  const half = OUTPUT_LIMIT / 2;
  return `${output.slice(0, half)}\n[… cut …]\n${output.slice(-half)}`;
}

type Message = Record<string, unknown>;

async function ask(
  messages: Message[],
  options: ModelOptions,
  { fetch }: RunnerServices
): Promise<{ message: Message; output: number } | null> {
  try {
    const response = await fetch(
      `${options.endpoint.replace(/\/+$/, '')}/chat/completions`,
      {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(20 * MINUTE),
        headers: {
          'content-type': 'application/json',
          ...(options.key ? { authorization: `Bearer ${options.key}` } : {}),
        },
        body: JSON.stringify({
          model: options.model,
          messages,
          tools: [SHELL],
        }),
      }
    );
    if (!response.ok) return null;
    const body = row(await response.json());
    const message = row(row(list(body['choices'])[0])['message']);
    if (!message['role']) return null;
    return {
      message,
      output: Number(row(body['usage'])['completion_tokens'] ?? 0),
    };
  } catch {
    return null;
  }
}

/** Lets the model work until it says it is done or its time is over. Says
 * whether the endpoint answered throughout. */
async function converse(
  copy: Copy,
  task: Task,
  options: ModelOptions,
  services: EvaluationServices
): Promise<{ answered: boolean; requests: number; output: number }> {
  const { benchmark } = services;
  const until = benchmark.now() + options.minutes * MINUTE;
  const messages: Message[] = [
    { role: 'system', content: INSTRUCTIONS },
    { role: 'user', content: task.description },
  ];
  let [requests, output] = [0, 0];
  while (requests < options.turns && benchmark.now() < until) {
    const reply = await ask(messages, options, benchmark);
    requests++;
    if (!reply) return { answered: false, requests, output };
    output += reply.output;
    messages.push(reply.message);
    const calls = list(reply.message['tool_calls']).map(row);
    if (!calls.length) break;
    for (const call of calls) {
      let command = '';
      try {
        const given = row(
          JSON.parse(String(row(call['function'])['arguments']))
        );
        command = String(given['command'] ?? '');
      } catch {}
      const result = command
        ? await copy.shell(command, COMMAND_TIMEOUT_MS)
        : null;
      messages.push({
        role: 'tool',
        tool_call_id: call['id'],
        content: result
          ? clipped(
              `${result.stdout}${result.stderr}\n[${result.ok ? 'ok' : `failed: ${result.reason}`}]`
            )
          : 'The arguments were not {"command": "…"}.',
      });
    }
  }
  return { answered: true, requests, output };
}

export async function attemptTask(
  task: Task,
  options: ModelOptions,
  services: EvaluationServices
): Promise<Attempt> {
  const copy = new Copy(task, services);
  const { now } = services.benchmark;
  const failed = { id: task.id, resolved: false, invalid: true };
  try {
    if (!(await copy.prepare()) || !(await copy.setup()))
      return { ...failed, seconds: 0, requests: 0, outputTokens: 0 };
    const began = now();
    const { answered, requests, output } = await converse(
      copy,
      task,
      options,
      services
    );
    const about = {
      seconds: (now() - began) / 1000,
      requests,
      outputTokens: output,
    };
    if (!answered) return { ...failed, ...about };
    return {
      id: task.id,
      resolved: await copy.test(),
      invalid: false,
      ...about,
    };
  } finally {
    copy.remove();
  }
}

/** Private code goes to no endpoint outside this network, asked or not. */
export function checkedEndpoint(endpoint: string): void {
  try {
    if (/^https?:$/.test(new URL(endpoint).protocol) && local(endpoint)) return;
  } catch {
    throw new Error('WORKLOAD_ENDPOINT_INVALID');
  }
  throw new Error('WORKLOAD_EVALUATION_EXTERNAL');
}

export function evaluated(
  attempts: Attempt[],
  tasks: Task[],
  about: Pick<EvaluationResult, 'model' | 'precision' | 'cache'>
): EvaluationResult | null {
  const valid = attempts.filter(({ invalid }) => !invalid);
  if (!valid.length) return null;
  const median = (values: number[]) => summarize(values)?.median ?? null;
  return {
    ...about,
    tasks: valid.length,
    resolved: valid.filter(({ resolved }) => resolved).length,
    invalid: attempts.length - valid.length,
    medianSeconds: median(valid.map(({ seconds }) => seconds)),
    medianOutputTokens: median(valid.map(({ outputTokens }) => outputTokens)),
    set: digestOf(tasks),
    source: `homelab workload, ${valid.length} tasks`,
  };
}

export function writeTasks(file: string, set: TaskSet): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(set, null, 2)}\n`, { mode: 0o600 });
}
