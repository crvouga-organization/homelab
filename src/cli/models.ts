import type { Command } from 'commander';
import { hostname } from 'node:os';
import { z } from 'zod';
import type { FleetDefinition } from '../definition';
import { FleetUsageError } from '../errors';
import { fleet } from '../fleet-config';
import { runCommand } from '../runner';
import { sshArgs, sshFailure } from '../ssh';
import { hostId } from '../topology';
import type { Runner } from '../types';
import type { CommandOutcome } from './contracts';
import { commandNames } from './names';

/** What a running inference origin serves, and changes to it that need no
 * converge. The origin (ansible/inference/control.py) judges and carries out
 * each one; this only reaches it and says what it answered.
 */
export interface ModelsOptions {
  node?: string[];
  /** Each names its model or file; `true` when the flag came without one. */
  load?: string | true;
  unload?: string | true;
  add?: string | true;
  remove?: string | true;
  name?: string;
  device?: string;
  engine?: string;
  /** `false` for --no-draft. */
  draft?: boolean;
  context?: string;
  memory?: string;
  threads?: string;
  batch?: string;
  idle?: string;
}

export interface ModelsServices {
  run: Runner;
  definition: Pick<FleetDefinition, 'workers' | 'services'>;
  /** The fleet id of this machine. */
  local: string;
}

const CONTROL = '.local/share/homelab/inference-edge/control.py';
// Loading reads the whole model from disk; the origin gives up after 150 s.
const CHANGE_TIMEOUT_MS = 240_000;
const LIST_TIMEOUT_MS = 30_000;

const model = z.object({
  model: z.string(),
  declared: z.boolean(),
  state: z.string(),
  device: z.string(),
  context: z.number(),
  slots: z.number(),
  memoryMiB: z.number(),
  idleSeconds: z.number(),
  cached: z.boolean(),
  loaded: z.boolean(),
  active: z.number(),
  failed: z.boolean(),
  building: z.boolean().default(false),
  bytes: z.number(),
  downloadedBytes: z.number(),
  tokensPerSecond: z.number().nonnegative().nullable(),
  placement: z.record(z.string(), z.unknown()).optional(),
  artifact: z.record(z.string(), z.unknown()).optional(),
});
const reply = z.union([
  z.object({
    ok: z.literal(true),
    node: z.string(),
    budgetMiB: z.number(),
    availableMiB: z.number(),
    devices: z.array(z.string()),
    models: z.array(model),
    note: z.string().optional(),
  }),
  z.object({ ok: z.literal(false), code: z.string() }),
]);
type Model = z.infer<typeof model>;
type Reply = z.infer<typeof reply>;
type Answer = Reply & { node: string; action?: string };

/** What to do about each refusal of the origin. */
const REMEDIES: Record<string, string> = {
  ORIGIN_UNAVAILABLE:
    'The inference origin does not answer. It has to be installed by a homelab release that has this command (converge) and running: systemctl --user status homelab-inference-origin on the worker.',
  MODEL_UNKNOWN:
    'The worker has no model of that name. List them: homelab models.',
  MODEL_DOWNLOADING:
    'The file is still downloading. homelab models shows how far it is.',
  ENGINE_BUILDING:
    'The worker is building the engine of this model, once, at low priority. It takes about ten minutes.',
  MODEL_DOWNLOAD_FAILED:
    'The download failed and is tried again after 1, 5 and 30 minutes. Check the free disk and the network of the worker.',
  MODEL_START_FAILED:
    'The engine did not start. It most likely ran out of the memory it was given: remove the model and add it with a larger --memory or a smaller --context.',
  MODEL_BUSY: 'The model is answering a request. Try again when it is done.',
  NO_ROOM:
    'The worker has not enough free memory now, or other models are answering. Unload one, or wait.',
  MODEL_EXISTS:
    'The worker has a model of that name. Choose another with --name.',
  MODEL_DECLARED:
    'fleet.json declares this model. Set its state to absent there and converge.',
  MODEL_TOO_LARGE:
    'The model needs more than the memory budget fleet.json gives inference on this worker. Choose a smaller file, or a smaller --context with a smaller --memory.',
  DISK_FULL:
    'The download would leave less than 20 GiB of free disk. Remove another model first.',
  INVALID_SOURCE:
    '--add takes one GGUF file of a public Hugging Face repository: OWNER/REPOSITORY/FILE.gguf.',
  SOURCE_NOT_FOUND:
    'Hugging Face has no such public GGUF file. Copy its path from the Files tab of the repository.',
  SOURCE_UNREACHABLE: 'The worker could not reach huggingface.co. Try again.',
  INVALID_PLACEMENT:
    'A value is outside what a placement allows. docs/inference.md lists the limits.',
  NO_DEVICE:
    'The worker reports no GPU now. Name one with --device, or use --device cpu.',
};

const NUMBERS = {
  context: 'context',
  memory: 'memoryMiB',
  threads: 'threads',
  batch: 'batch',
  idle: 'idleSeconds',
} as const;

/** What the flags say about a model to add, in the words of a placement. */
function placement(options: ModelsOptions): Record<string, unknown> {
  const settings: Record<string, unknown> = {};
  for (const [flag, field] of Object.entries(NUMBERS)) {
    const value = options[flag as keyof typeof NUMBERS];
    if (value === undefined) continue;
    if (!/^\d{1,9}$/.test(value))
      throw new FleetUsageError(`--${flag} takes a whole number.`);
    settings[field] = Number(value);
  }
  if (options.name !== undefined) settings['name'] = options.name;
  if (options.device !== undefined) settings['device'] = options.device;
  if (options.engine !== undefined) settings['engine'] = options.engine;
  if (options.draft === false) settings['draft'] = false;
  return settings;
}

/** The one change the flags ask for, or a listing. */
function request(options: ModelsOptions): Record<string, unknown> {
  const actions = (['load', 'unload', 'add', 'remove'] as const).filter(
    (name) => options[name] !== undefined
  );
  if (actions.length > 1)
    throw new FleetUsageError(
      'Choose one of --load, --unload, --add and --remove.'
    );
  const settings = placement(options);
  const [action] = actions;
  if (action !== 'add' && Object.keys(settings).length)
    throw new FleetUsageError(
      '--name, --device, --engine, --context, --memory, --threads, --batch, --idle and --no-draft describe a model to --add.'
    );
  if (!action) return { action: 'list' };
  if (options[action] === true)
    throw new FleetUsageError(
      `--${action} takes ${action === 'add' ? 'OWNER/REPOSITORY/FILE.gguf' : 'the name of a model'}.`
    );
  return action === 'add'
    ? { action, source: options.add, ...settings }
    : { action, model: options[action] };
}

/** The workers whose origin a listing or a change may address. */
function origins({ services }: ModelsServices['definition']): string[] {
  const { inference } = services;
  const placed = Object.keys(inference?.nodes ?? {});
  if (inference?.gateway === 'cloudflare-worker' && placed.length)
    return placed;
  throw new FleetUsageError(
    'No worker runs an inference origin. Declare services.inference with the cloudflare-worker gateway in fleet.json (docs/inference.md).'
  );
}

function targets(
  named: string[],
  { definition, local }: ModelsServices,
  change: boolean
): string[] {
  const placed = origins(definition);
  if (named.some((id) => !placed.includes(id)))
    throw new FleetUsageError(
      `--node must name a worker with an inference placement: ${placed.join(', ')}.`
    );
  if (!change) return named.length ? [...new Set(named)] : placed;
  if (named.length === 1) return named;
  if (!named.length && placed.includes(local)) return [local];
  throw new FleetUsageError(
    `Name the one worker to change with --node: ${placed.join(', ')}.`
  );
}

/** The control program of the origin, here or over SSH. */
function program(id: string, { definition, local }: ModelsServices): string[] {
  const command = `exec /usr/bin/python3 -B "$HOME/${CONTROL}"`;
  if (id === local) return ['/bin/sh', '-c', command];
  const worker = definition.workers.find((entry) => entry.id === id);
  const ssh = worker?.ssh ?? worker?.network?.tailscaleName ?? id;
  return [...sshArgs({ id, ssh }), command];
}

async function ask(
  id: string,
  body: Record<string, unknown>,
  services: ModelsServices
): Promise<Answer> {
  const result = await services.run(program(id, services), {
    input: JSON.stringify(body),
    timeoutMs:
      body['action'] === 'list'
        ? LIST_TIMEOUT_MS
        : body['action'] === 'load'
          ? 42 * 60_000
          : CHANGE_TIMEOUT_MS,
  });
  const answer = parse(result.stdout);
  if (result.ok && answer) return { ...answer, node: id };
  // The program is missing where an older release installed the origin.
  if (id === services.local || /can't open file/.test(result.stderr))
    return { ok: false, node: id, code: 'ORIGIN_UNAVAILABLE' };
  const failure = sshFailure(result);
  return {
    ok: false,
    node: id,
    code: 'WORKER_UNREACHABLE',
    action: failure.remedy?.action ?? failure.summary,
  };
}

function parse(text: string): Reply | null {
  try {
    const parsed = reply.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function standing(entry: Model): string {
  if (entry.state !== 'serve') return entry.state;
  if (entry.active) return `answering ${entry.active}`;
  if (entry.loaded) return 'loaded';
  if (entry.failed) return 'failed';
  if (entry.cached) return 'on demand';
  if (entry.building) return 'building its engine';
  const share = entry.bytes ? (entry.downloadedBytes / entry.bytes) * 100 : 0;
  return `downloading ${Math.floor(share)}%`;
}

function table(rows: string[][]): string[] {
  const widths = rows[0]!.map((_, column) =>
    Math.max(...rows.map((row) => row[column]!.length))
  );
  return rows.map((row) =>
    `  ${row.map((cell, column) => cell.padEnd(widths[column]!)).join('  ')}`.trimEnd()
  );
}

function render(answer: Answer): string {
  if (!answer.ok) return `${answer.node}: ${answer.code}\n  ${answer.action}`;
  const rows = answer.models.map((entry) => [
    entry.model,
    standing(entry),
    entry.device,
    `${entry.context} tokens`,
    `${entry.memoryMiB} MiB`,
    entry.declared ? 'fleet.json' : 'added here',
  ]);
  return [
    `${answer.node}: ${answer.availableMiB} MiB of memory free, ${answer.budgetMiB} MiB for models`,
    ...(rows.length ? table(rows) : ['  no models']),
    ...(answer.note ? [`  ${answer.note}`] : []),
  ].join('\n');
}

export async function models(
  options: ModelsOptions,
  services: ModelsServices
): Promise<CommandOutcome> {
  const body = request(options);
  const nodes = targets(
    options.node ?? [],
    services,
    body['action'] !== 'list'
  );
  const answers = (
    await Promise.all(nodes.map((id) => ask(id, body, services)))
  ).map((answer) =>
    answer.ok || answer.action
      ? answer
      : {
          ...answer,
          action: REMEDIES[answer.code] ?? 'Inspect the origin on the worker.',
        }
  );
  const ok = answers.every((answer) => answer.ok);
  return {
    exitCode: ok ? 0 : 1,
    data: { version: 1, command: 'models', ok, nodes: answers },
    text: answers.map(render).join('\n\n'),
  };
}

export function registerModels(
  program: Command,
  complete: (outcome: CommandOutcome) => void,
  services: () => ModelsServices = () => ({
    run: runCommand,
    definition: fleet,
    local: hostId(hostname()),
  })
): void {
  program
    .command(commandNames('models').name)
    .description(
      'List the models of the inference workers; flags load, unload, add and remove one without a converge'
    )
    .option(
      '--node <id>',
      'The worker; repeatable when listing. A change defaults to this machine',
      (value: string, previous: string[]) => [...previous, value],
      []
    )
    .option(
      '--load [model]',
      'Load a model now instead of on its first request'
    )
    .option('--unload [model]', 'Free its memory now; a request loads it again')
    .option(
      '--add [file]',
      'Download and serve OWNER/REPOSITORY/FILE.gguf from Hugging Face'
    )
    .option(
      '--remove [model]',
      'Stop serving a model added here; delete its file'
    )
    .option('--name <alias>', 'With --add: the name clients ask for')
    .option('--device <id>', 'With --add: cpu, or a GPU such as Vulkan0')
    .option(
      '--engine <name>',
      'With --add: llama.cpp, or ik_llama.cpp for a CPU (its default)'
    )
    .option(
      '--no-draft',
      'With --add: do not guess ahead with the model’s own extra layers'
    )
    .option('--context <tokens>', 'With --add: context size, 32768 by default')
    .option(
      '--memory <MiB>',
      'With --add: its memory limit; by default from the file and the context'
    )
    .option('--threads <count>', 'With --add: CPU threads')
    .option('--batch <tokens>', 'With --add: prompt tokens read at once')
    .option('--idle <seconds>', 'With --add: unload after this long unused')
    .addHelpText(
      'after',
      '\nA model loads on its first request and unloads when unused, whoever declared it. One added here stays until it is removed or the worker is replaced: put the placement and artifact that --json prints into fleet.json to keep it for good.'
    )
    .action(async (_options, command: Command) => {
      complete(
        await models(command.optsWithGlobals<ModelsOptions>(), services())
      );
    });
}
