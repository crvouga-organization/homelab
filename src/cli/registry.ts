import type { CommandSpec } from './contracts';
import { searchCommands } from './search';

type Entry = [
  id: string,
  title: string,
  description: string,
  keywords: string[],
  mutation?: boolean,
];

function group(name: string, entries: Entry[]): CommandSpec[] {
  return entries.map(([id, title, description, keywords, mutation]) => ({
    id,
    title,
    description,
    group: name,
    keywords,
    args: id.split(' '),
    examples: [`homelab ${id} --json`],
    mutation: mutation === true,
  }));
}

/** One flat command surface shared by help, the palette and agents. */
export const COMMANDS: CommandSpec[] = [
  ...group('Fleet', [
    [
      'check',
      'Check this computer and registered nodes',
      'Read-only SSH, authentication, T3, VS Code and dependency checks for this manager and every roster node. --tailnet covers every visible Tailscale computer; --workers audits the canonical worker fleet.',
      ['health', 'doctor', 'ssh', 'auth', 'github', 'vscode', 't3', 'diagnose'],
    ],
    [
      'check --local',
      'Check this computer only',
      'Diagnose this process context without a roster or remote connections.',
      ['local', 'manager', 'health'],
    ],
    [
      'check --tailnet',
      'Check all Tailscale computers',
      'Discover every visible non-mobile Tailscale computer, then test reachability, pinned tools, configuration and service logins. Offline, unregistered and unverified computers fail coverage.',
      ['tailscale', 'tailnet', 'all', 'versions', 'login'],
    ],
    [
      'check --workers',
      'Check the canonical worker fleet',
      'Read-only canonical worker readiness, dependencies, services and authentication; lists every remaining gap.',
      ['workers', 'readiness', 'health', 'canonical'],
    ],
    [
      'notify',
      'Notify when a worker becomes unhealthy or recovers',
      'Runs check --workers, compares it with the previous run kept in the bucket and notifies the targets fleet.json names under "notify" on a change only. Stores a heartbeat for an off-machine check. --test sends one test notification.',
      ['notify', 'alert', 'webhook', 'ntfy', 'heartbeat', 'watch', 'monitor'],
      true,
    ],
    [
      'tailnet',
      'Discover Tailscale computers',
      'List all computers visible to this Tailscale account, including offline devices. Excludes iOS, Android and tvOS; never writes a roster.',
      ['tailscale', 'tailnet', 'computers', 'machines'],
    ],
    [
      'converge',
      'Synchronize the enrolled Ubuntu fleet',
      'Manager push to all enrolled Ubuntu nodes at one approved revision over verified SSH: the commit the homelab package was published from, with the fleet.json of the project it is run from. Interactive confirmation or --apply --yes. Readiness is verified separately.',
      ['ubuntu', 'enrollment', 'converge', 'sync'],
      true,
    ],
    [
      'state',
      'Check the fleet state and its bucket',
      'Read-only: where the fleet configuration, the roster and the approved revision are kept on this manager, and whether the bucket holds the same version. --example prints a fleet.json to start a project from; --export prints the configuration converge last applied; --import PATH stores one.',
      ['state', 'bucket', 's3', 'backup', 'litestream', 'configuration'],
    ],
    [
      'state --init',
      'Connect the bucket and restore or seed the fleet state',
      'Restore the fleet state from the bucket fleet.json names under "state" (or the one given with --bucket/--endpoint or --directory), or seed an empty bucket from this machine, and save the bucket and its credentials on this machine for runs it starts by itself. Credentials come from the environment or a terminal prompt.',
      ['state', 'bucket', 's3', 'setup', 'restore', 'new manager'],
      true,
    ],
    [
      'state --push',
      'Upload fleet state changes to the bucket',
      'Upload changes this manager made while the bucket was unreachable. Refuses when the bucket has changed since.',
      ['state', 'bucket', 'upload', 'replicate'],
      true,
    ],
    [
      'state --restore',
      'Replace the local fleet state with the bucket’s',
      'Discard this manager’s copy of the fleet state and download the bucket’s version. Needs --yes when this machine has changes the bucket does not hold. --timestamp TIME --yes restores the version the bucket held then and uploads it again: the remedy for a corrupt replica.',
      ['state', 'bucket', 'restore', 'recover', 'disposable'],
      true,
    ],
    [
      'state --github-token',
      'Store the fleet’s shared GitHub token',
      'In a terminal on the manager: prints a prefilled link for a new token, takes the token with hidden input, verifies its login (worker.githubLogin) and scopes (github.scopes), stores it through the secrets provider, reads it back, then signs every enrolled worker in with it.',
      ['github', 'token', 'secret', 'vault', 'rotate', 'sign in'],
      true,
    ],
    [
      'history',
      'Report how reliably converge runs',
      'Read-only: success rate, mean duration, the most frequent failing check IDs and how long each machine was not ready, from the history of converge runs kept in the fleet state. --since 30d (default), 12h or 90m.',
      ['history', 'reliability', 'report', 'failures', 'sync'],
    ],
    [
      'recover --dry-run',
      'Check that a replacement manager can be restored',
      'Read-only: verifies every prerequisite of a manager restore (fleet.json, the bucket and the state in it, the local host name, Git, Tailscale, the container engine) and lists what would be restored, in order. docs/manager-recovery.md is the runbook.',
      ['manager', 'restore', 'replace', 'lost', 'recovery', 'runbook'],
    ],
    [
      'recover',
      'Restore a replacement manager from the bucket',
      'Runs the same checks, then takes the fleet state from the bucket. converge rebuilds the rest.',
      ['manager', 'restore', 'replace', 'lost', 'recovery'],
      true,
    ],
    [
      'check-config',
      'Validate the fleet configuration',
      'Read-only: judge fleet.json without contacting anything. An invalid file names the first rule it breaks as {code, path, expected, actual}. --ansible also renders the Ansible inventory and syntax-checks every playbook with the pinned Ansible.',
      ['validate', 'lint', 'schema', 'fleet.json', 'configuration', 'ansible'],
    ],
    [
      'measure',
      'Measure a worker and compare it with a fresh build',
      'Read-only over verified SSH: every installed package, the active mise tools and the state of each always-on service, with a digest that is the same for two workers built from the same revision. The check worker:manifest reports every difference from the declared pins and, with --reference, from a fresh build.',
      ['manifest', 'drift', 'reproducible', 'rebuild', 'packages', 'audit'],
    ],
    [
      'repair',
      'Repair tools and configuration',
      'Inspect visible Tailscale computers and preview owner-managed repairs. --apply --yes executes eligible tools/config repairs and reruns diagnostics. Logins and host trust remain explicit operator steps.',
      ['fix', 'repair', 'sync', 'setup', 'versions', 'config', 'login'],
      true,
    ],
    [
      'repair --list',
      'Explore repairs and login commands',
      'List existing tool owners, automated repairs, native per-machine login commands and shared Vault access guidance. No roster or credentials required.',
      ['fix', 'repair', 'login', 'credentials', 'vault', 'catalog'],
    ],
    [
      'workers',
      'Explore fleet nodes',
      'List and validate registered developer computers without contacting them. --onboard adds per-node setup instructions; --schema prints the roster JSON schema.',
      ['roster', 'list', 'machines', 'validate', 'schema'],
    ],
    [
      'workers --onboard',
      'Explore onboarding instructions',
      'Get per-node SSH templates, VS Code guidance, authentication steps and safe verification commands.',
      ['setup', 'guide', 'instructions', 'vscode', 'connect'],
    ],
    [
      'workers --schema',
      'Explore the fleet JSON schema',
      'Read the versioned roster schema for editors and agents.',
      ['agent', 'config', 'json', 'schema'],
    ],
    [
      'enroll',
      'Register a developer computer',
      'Preview or explicitly save an existing SSH alias, checkout path and per-machine capabilities. No SSH or cloud setup.',
      ['onboarding', 'register', 'new', 'setup', 'add'],
      true,
    ],
    [
      'check-github',
      'Verify the GitHub workflow from this machine',
      'Against the sandbox repository fleet.json declares (github.sandbox): clone, push a uniquely named branch, open a draft pull request, read its checks and comment, then close it and delete the branch whatever failed. Fails at the named step.',
      ['github', 'verify', 'pull request', 'push', 'permissions', 'workflow'],
      true,
    ],
    [
      'runners',
      'Run self-hosted Actions runners',
      'Register a fixed number of GitHub Actions runners on each worker. The count and the name parts come from github.runners. --dry-run lists the names and mints nothing.',
      ['runners', 'github', 'actions', 'self-hosted'],
      true,
    ],
    [
      'cache',
      'Share signed Turborepo artifacts',
      'Preview a temporary loopback cache for --project. --apply --yes starts it in the foreground.',
      ['turbo', 'build', 'artifacts'],
      true,
    ],
    [
      'models',
      'List the models of the inference workers',
      'Read-only: what each inference worker serves, whether it is loaded, downloading or loads on demand, and where it was declared. --node selects workers.',
      ['inference', 'llm', 'models', 'gguf', 'local ai', 'memory'],
    ],
    [
      'models --load',
      'Load a model now',
      'Load one model on one worker (--node, default this machine) before its first request. Idle models make room for it; one that is answering is never stopped.',
      ['inference', 'llm', 'warm', 'start', 'load'],
      true,
    ],
    [
      'models --unload',
      'Unload a model now',
      'Free the memory of one idle model on one worker. A later request loads it again.',
      ['inference', 'llm', 'stop', 'free', 'memory', 'unload'],
      true,
    ],
    [
      'models --add',
      'Serve another model without a converge',
      'Download OWNER/REPOSITORY/FILE.gguf from Hugging Face to one worker, pinned to its current commit and digest, and serve it on demand. The memory budget in fleet.json holds.',
      ['inference', 'llm', 'download', 'hugging face', 'gguf', 'try'],
      true,
    ],
    [
      'models --remove',
      'Remove a model added with --add',
      'Stop serving it on one worker and delete its file. A model fleet.json declares is refused.',
      ['inference', 'llm', 'delete', 'disk', 'remove'],
      true,
    ],
    [
      'workload',
      'Report what the coding agents did and what serving them locally takes',
      'Read-only, and calls no model: concurrency, tokens, contexts, tools, tasks, machine load, list-price cost and GPU capacity over --window 24h, 7d, 30d, 90d or lifetime. Writes Markdown, JSON, CSV and load tests to --out. Needs workload --ingest first.',
      ['agents', 'tokens', 'usage', 'capacity', 'gpu', 'concurrency', 'cost'],
    ],
    [
      'workload --discover',
      'List the agent histories of each machine',
      'Read-only: which sources each machine has, in which format and how large, without reading them. --node selects machines.',
      ['agents', 'history', 'sources', 'transcripts', 'workload'],
    ],
    [
      'workload --ingest',
      'Take in what the agents did since the last time',
      'Reads the histories of every machine over SSH, the Beszel hub and GitHub, and keeps counts and instants in a store on this machine: no prompt, code, path or command. Changes nothing on any machine. Running it again changes nothing.',
      ['agents', 'history', 'collect', 'incremental', 'workload'],
    ],
    [
      'workload --capacity',
      'Print what local inference would take',
      'Read-only: demand at 1, 2, 5 and 10 times today’s, which models fit in one GPU with their KV cache, replicas and queueing. --assumptions adds prices, hardware, models and measured benchmarks.',
      ['gpu', 'capacity', 'kv cache', 'hardware', 'local ai', 'workload'],
    ],
    [
      'workload --doctor',
      'Check the workload profiler',
      'Read-only: the store, the last ingestion of each machine and sources that are missing or in an unknown format.',
      ['workload', 'health', 'coverage', 'sources'],
    ],
    [
      'workload --export',
      'Export the workload as JSON, CSV or load tests',
      'Writes json, csv or benchmark for --window to --out. Load tests hold sizes and timing only. --anonymous numbers machines and projects.',
      ['export', 'csv', 'json', 'benchmark', 'workload'],
    ],
    [
      'workload --benchmark',
      'Send a load test to an inference endpoint',
      'Replays an exported load test with made-up prompts against an OpenAI-compatible API, within --concurrency and --rate. Refuses an endpoint outside this network unless --allow-external.',
      ['benchmark', 'load test', 'inference', 'vllm', 'llama.cpp', 'workload'],
      true,
    ],
    [
      'workload --schedule',
      'Ingest and report every day on this machine',
      'enable, disable or status. A change needs --apply --yes. The job installs this published release beside the store and runs once a day.',
      ['schedule', 'daily', 'timer', 'workload'],
      true,
    ],
    [
      'replace',
      'Replace a worker with a fresh machine',
      'Preview, or with --apply --yes carry out, putting a fresh machine in place of a declared worker under the same id: verify the new device on the tailnet, pin its host key (--host-key), bind the roster entry to it and issue it a Vault token of its own, revoking the old one. Then converge --node ID converges it. Running it again changes nothing.',
      ['replace', 'rebuild', 'reinstall', 'host key', 'token', 'device'],
      true,
    ],
    [
      'rename',
      'Give a machine another id',
      'Preview, or with --apply --yes carry out, giving a worker (--from OLD --to NEW) another id: the configuration, roster and enrollment change as one change of the fleet state, a deployment the worker still takes under its old id rewrites it to the new one, it gets a Vault token under the new id, and the old token is revoked only once the worker is seen to use the new one. A project’s fleet.json declares the rename first (id and renamedFrom). Run it again to finish, or after an interruption. The manager is renamed the same way once its host name is the new id.',
      ['rename', 'id', 'hostname', 'name', 'move'],
      true,
    ],
    [
      'provision',
      'Seed a new worker that joins by itself',
      'Write cloud-init user data (or an Ubuntu autoinstall file with --autoinstall) for a declared worker to a private file: its account with the manager key, the privilege rule, a host key generated for it, the pinned Tailscale and a short-lived single-use auth key from the secrets provider (tailnet-auth-key). --apply --yes also pins that host key on the manager, so there is no trust on first use.',
      ['seed', 'cloud-init', 'autoinstall', 'new', 'bootstrap', 'provision'],
      true,
    ],
    [
      'park',
      'Park a worker that is off on purpose',
      'Record in the fleet state that a declared worker is stopped or destroyed on purpose (a rented machine nobody uses): converge and check list it as parked with the time since, never contact it or make it the canary, and it does not change the exit code. Refuses while agent turns run on it, unless --force. Runs the stop command fleet.json declares under parking.stop with the worker ID. --dry-run previews.',
      ['park', 'stop', 'pause', 'idle', 'cost', 'rented', 'shutdown'],
      true,
    ],
    [
      'resume',
      'Resume a parked worker',
      'Run the start command fleet.json declares under parking.start with the worker ID, mark the worker active in the fleet state, then run converge --node ID, which converges and verifies it. The exit code is the sync’s. --dry-run previews.',
      ['resume', 'start', 'unpark', 'wake', 'rented'],
      true,
    ],
    [
      'retire',
      'Retire a worker',
      'Preview, or with --apply --yes carry out, taking a worker out of the fleet: revoke its Vault token, forget its pinned host key, remove its roster entry and record a tombstone in the fleet state. Then remove it from fleet.json.',
      ['retire', 'remove', 'decommission', 'revoke', 'delete'],
      true,
    ],
  ]),
  ...group('Reference', [
    [
      'commands',
      'Explore the command catalog and agent contract',
      'Search the command index; the JSON document also carries the agent usage/safety contract, release metadata and exit codes.',
      ['search', 'help', 'llm', 'agent', 'api', 'index'],
    ],
  ]),
];

export function commandCatalog(search = '', group?: string): CommandSpec[] {
  return searchCommands(COMMANDS, search).filter(
    (command) => !group || command.group.toLowerCase() === group.toLowerCase()
  );
}
