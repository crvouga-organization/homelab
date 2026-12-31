import { z } from 'zod';
import { workloadsFor, type Workload } from '../bootstrap/worker-workloads';
import { workloadFields } from './workload-policy';
import {
  parseWorkerPolicy,
  policyFault,
  toolProfiles,
  type WorkerPolicy,
} from './worker-policy';
import type { ToolProfile } from '../bootstrap/worker-tools';
import {
  featuresFault,
  workerFeatures,
  type WorkerFeatures,
} from '../bootstrap/worker-features';
import { readFileSync } from 'node:fs';
import { FleetUsageError } from './errors';
import { record } from './config';
import { parseSecretsConfig, type SecretsConfig } from './secrets';
import { parseLocation, type BucketLocation } from './state/bucket';
import {
  BACKGROUND_PROFILES,
  parseIdes,
  parseT3,
  type BackgroundProfile,
  type IdeId,
  type T3Definition,
} from './ide/definition';
import { chatModels } from './chat-models';
import { parseInference, type Inference } from './inference';
import { parseNotify, type NotifyConfig } from './notify';
import { UBUNTU_RELEASES, ubuntuRelease } from './platform/ubuntu-release';
import { parseGithubPolicy, type GithubPolicy } from './github/policy';
import {
  EXPOSURE_EXPECTED,
  effectiveExposure,
  parseExposure,
  portInBothLists,
  type ExposureDeclaration,
} from './exposure';
import {
  SESSION_LIMIT_EXPECTED,
  validSessionLimit,
} from './agent-session-limit';
import { parseTailnetConfig, type TailnetConfig } from './tailnet-control';
import {
  CUDA_ENGINES,
  GPU_PROFILE_IDS,
  isEphemeralGpuWorker,
  RENTAL_PROVIDERS,
  type ProviderSelection,
  type RentalDefaults,
} from './rental/types';

export interface MachineDefinition {
  id: string;
  /** The id this worker had before `homelab rename`. A worker calls itself by
   * it until its pull has rewritten its unit (bootstrap/worker-renames.ts). */
  renamedFrom?: string;
  /** A Host alias in the operator's own SSH configuration: an optional
   * override. Without one the worker is reached from `network` alone, with
   * its host key pinned in the fleet state (src/ssh-connection.ts).
   */
  ssh?: string;
  os: 'linux';
  workloads?: Workload[];
  draining?: boolean;
  /** Tool profiles this worker adds to the fleet-wide ones. */
  toolProfiles?: ToolProfile[];
  /** This worker's exposure, over the fleet-wide one (src/exposure.ts). */
  exposure?: ExposureDeclaration;
  /** Existing managed T3 Connect origin, for a read-only manager probe. */
  t3ConnectOrigin?: string;
  features?: FeaturesDefinition;
  /** This worker's limit on agent sessions, over the fleet-wide
   * `worker.agentSessionLimit` (src/agent-session-limit.ts). */
  agentSessionLimit?: number;
  /** This worker's T3 background activity profile, over
   * `t3.backgroundActivity.workers`. */
  backgroundActivity?: BackgroundProfile;
  /** Who restarts this machine after a power loss when it is a virtual
   * machine, such as "provider restarts instances"; shown with
   * worker:power-loss-recovery, which does not apply to one. */
  powerRecoveryNote?: string;
  /** The last time somebody cut this machine's power and it came back by
   * itself: worker:power-loss-recovery passes on it where Linux cannot read
   * the firmware's setting. */
  powerLossTest?: PowerLossTest;
  /** The worker the UPS of this machine is plugged into by USB, which is this
   * one itself when it names its own id (src/ups.ts). */
  ups?: string;
  network?: {
    tailscaleName: string;
    user: string;
    sshPort: number;
    t3Port: number;
    /** The SSH host public key, `TYPE BASE64`, given as data (a worker
     * record): the pinned key, ahead of one pinned in the fleet state.
     */
    hostKey?: string;
  };
  /** Free-form labels from a worker record; only displayed. */
  labels?: Record<string, string>;
  /** Hourly cost for usage, inference estimates and rental preference. */
  billing?: WorkerBilling;
  /** `records`: read from a file or command `workerRecords` names, so it is
   * retired by itself when its record disappears.
   */
  origin?: 'records';
}
export interface PowerLossTest {
  /** The day, `YYYY-MM-DD`. */
  date: string;
  /** The firmware version it was made with, as the check prints it: an update
   * can reset the setting. Absent where Linux reads none. */
  firmware?: string;
}
/** What fleet.json says about a worker's power. */
export type WorkerPower = Pick<
  MachineDefinition,
  'powerRecoveryNote' | 'powerLossTest' | 'ups'
>;
export const FIRMWARE_VERSION = /^[\w.()+ -]{1,64}$/;
export interface WorkerBilling {
  /** The declared cost of one hour of running. No pricing API is asked. */
  hourlyRate: number;
  /** ISO 4217 code, such as USD. */
  currency?: string;
  note?: string;
}
/** Workers that are stopped on purpose, and when an idle one is reported. */
export interface ParkingPolicy {
  /** A worker with no agent activity for this long is `worker:idle`. */
  idleAfterHours?: number;
  /** notify parks a worker idle longer than idleAfterHours. Off unless
   * true.
   */
  autoPark?: boolean;
  /** Run with the worker ID as the last argument when a worker is parked
   * (stop) or resumed (start): an infrastructure tool, never a provider API
   * homelab calls itself.
   */
  stop?: string[];
  start?: string[];
}

/** The name SSH connects to: the alias, or the declared tailnet name. */
export function sshTarget(worker: MachineDefinition): string {
  return worker.ssh ?? worker.network!.tailscaleName;
}

/** A tailnet origin uses the private route, even if listed as a Connect origin. */
export function managedConnectOrigin(
  worker: MachineDefinition
): string | undefined {
  const origin = worker.t3ConnectOrigin;
  return origin?.endsWith('.ts.net') ? undefined : origin;
}

/** Explicit feature overrides at fleet or worker scope. */
export type FeaturesDefinition = Partial<WorkerFeatures>;
/** The singleton manager: the human's machine. It runs converge, and hosts
 * the singleton services of a fleet without an anchor; it is never converged
 * over SSH. */
export interface ManagerDefinition {
  id: string;
  os: 'macOS';
  network: { tailscaleName: string; user: string };
  neverSleepOnPower: true;
  placement?: {
    worker: string;
    architecture: 'aarch64' | 'x86_64';
    memoryGiB?: number;
    diskGiB?: number;
    hotC?: number;
    pressurePercent?: number;
  };
  /** How often its scheduled jobs run, when not the policy's default. The
   * anchor runs them, as often, in a fleet that has one.
   */
  schedule?: { syncMinutes?: number; watchMinutes?: number };
}
export interface FleetDefinition {
  version: 3;
  /** The Git repository machines take homelab's code from. */
  source: { repository: string };
  /** Where this fleet keeps its secrets. */
  secrets: SecretsConfig;
  /** The bucket that holds the fleet state. Its credentials are never part
   * of the configuration: they come from the environment of the command.
   */
  state?: BucketLocation;
  manager: ManagerDefinition;
  /** Stateless, replaceable Linux boxes; clients of the manager's services. */
  workers: MachineDefinition[];
  /** The worker that proves a revision new to the fleet before the others
   * receive it, when it is reachable. Without one, the first reachable
   * worker in the order above.
   */
  canary?: string;
  /** The one worker that hosts every singleton service: what must run exactly
   * once and always. Without one, the manager hosts them (src/topology.ts).
   */
  anchor?: string;
  services: {
    inference?: Inference;
    /** The private chat, on the worker `node` beside its models. It reads
     * the fleet's metrics and is reachable on the tailnet only. */
    chat?: Chat;
    monitoring: {
      enabled?: boolean;
      /** `false`: Grafana alone monitors the fleet. Converge retires the
       * Beszel hub and its agents, keeping the hub's data. */
      beszel?: boolean;
      hubPort: 8443;
      /** Public dashboard origin. */
      publicUrl: string;
      /** Public Grafana origin, when the observability hub is published
       * through a Cloudflare tunnel; omitted, only the tailnet route. */
      observabilityPublicUrl?: string;
      /** Beszel account the manager enrolls nodes with. */
      managerAccount: string;
      /** Read-only Beszel account visitors are signed in as. */
      viewerAccount: string;
      /** Scheduled off-machine backups converge sets on the hub. */
      backups?: HubBackups;
    };
  };
  worker?: WorkerPolicy;
  /** The IDEs the fleet runs; `["t3"]` when not named (idesOf). */
  ides?: IdeId[];
  super?: { projects: string[] };
  /** What every machine's T3 holds beyond its provider instances. */
  t3?: T3Definition;
  /** The Git identity and GitHub credential helper every node, manager
   * included, commits and pushes with.
   */
  git?: GitIdentity;
  /** Where notify sends notifications; absent, nobody is notified. */
  notify?: NotifyConfig;
  /** An Ubuntu release ansible/ubuntu/policy.json accepts, with exactly the
   * architectures the policy names for it. */
  ubuntu: { release: string; architectures: string[] };
  /** How every node signs in to GitHub; defaults when absent. */
  github?: GithubPolicy;
  /** The tailnet control plane new workers are enrolled with, unattended.
   * Absent, a worker joins the tailnet through its own login.
   */
  nativeSsh?: boolean;
  tailnet?: TailnetConfig;
  /** Parking and idle reporting (docs/topology.md). */
  parking?: ParkingPolicy;
  /** Default parameters for ephemeral cloud GPU rentals (`homelab rent`). */
  rentals?: RentalDefaults;
  /** How the disk GC of every node treats what is on its disk. */
  storage?: StoragePolicy;
  updates?: UpdatesPolicy;
}
/** rebootWhileBusy: a worker whose reboot for updates has waited longer than
 * `updates.idleReboot.deadlineDays` (ansible/ubuntu/policy.json) reboots even
 * while it runs an agent turn. Absent or false, it waits until it is idle. */
export interface Chat {
  node: string;
  /** Another OpenAI-compatible API on the worker's loopback, for a worker
   * whose own origin does not take the chat's credential. `keyFile` is
   * relative to the worker's home; its content never enters the fleet. */
  api?: { port: number; keyFile: string };
}

export interface UpdatesPolicy {
  rebootWhileBusy?: boolean;
}
/** Whether an overdue reboot for updates may end agent turns. */
export const rebootsWhileBusy = (
  definition: Pick<FleetDefinition, 'updates'>
): boolean => definition.updates?.rebootWhileBusy === true;
/** disposable: every node disk is a cache (work lives on remotes and in the
 * WIP guard's recovery refs), so the disk GC keeps far less, far sooner
 * (docs/ubuntu-sync.md). Absent or false, the default policy. */
export interface StoragePolicy {
  disposable?: boolean;
  targetUsedPercent?: number;
}
/** Whether the fleet treats every node disk as a cache. */
export const disposableStorage = (
  definition: Pick<FleetDefinition, 'storage'>
): boolean => definition.storage?.disposable === true;
export interface HubBackups {
  /** Cron expression of the hub's backup schedule. */
  schedule: string;
  /** How many scheduled backups the hub keeps. */
  keep: number;
  /** S3-compatible storage off the manager; its keys are secrets. */
  storage: {
    bucket: string;
    endpoint: string;
    region: string;
    forcePathStyle?: boolean;
  };
}
export interface GitIdentity {
  /** `user.name` of every commit. */
  name: string;
  /** `user.email` of every commit. */
  email: string;
  /** A repository each node must reach through git with its own
   * credentials, proving it can push (`worker:git-push-auth`).
   */
  verifyRepository?: string;
  /** Sign every commit and tag. `ssh`: each node signs with a key of its own,
   * made on the node by `ansible/github/git.yml`; the private key never
   * leaves it (`worker:git-signing`).
   */
  signing?: 'ssh';
}
const ID = /^[a-z][a-z0-9-]{0,62}$/;
const HOST = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,252}$/;
const USER = /^[a-z_][a-z0-9_-]{0,31}$/;
const MANAGER_USER = /^[a-z_][a-z0-9_.-]{0,31}$/;

/** What is wrong with a fleet definition: the first rule it breaks, where. */
export interface DefinitionProblem {
  /** Stable: DEFINITION_INVALID, DEFINITION_MISSING, DEFINITION_UNKNOWN,
   * DEFINITION_RETIRED, DEFINITION_DUPLICATE or DEFINITION_UNREADABLE. */
  code: string;
  /** A JSONPath into fleet.json, such as `$.workers[1].network.sshPort`. */
  path: string;
  expected: string;
  /** The kind of value found, never more than a short excerpt of it. */
  actual: string;
}

export class DefinitionError extends FleetUsageError {
  constructor(readonly problem: DefinitionProblem) {
    super(
      `Invalid fleet definition at ${problem.path}: expected ${problem.expected}, found ${problem.actual}.`
    );
  }
}

/** A short description of a value, for a person to recognise it. */
function describe(value: unknown): string {
  if (value === undefined) return 'nothing';
  if (value === null) return 'null';
  if (Array.isArray(value)) return `an array of ${value.length}`;
  if (typeof value === 'object') return 'an object';
  const text = JSON.stringify(value);
  return text.length > 64 ? `${text.slice(0, 61)}...` : text;
}

function fail(
  path: string,
  expected: string,
  actual: unknown,
  code = actual === undefined ? 'DEFINITION_MISSING' : 'DEFINITION_INVALID'
): never {
  throw new DefinitionError({
    code,
    path,
    expected,
    actual: describe(actual),
  });
}

function object(value: unknown, path: string): Record<string, unknown> {
  if (!record(value)) return fail(path, 'an object', value);
  return value;
}

function keys(value: Record<string, unknown>, allowed: string[], path: string) {
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown !== undefined)
    fail(
      `${path}.${unknown}`,
      `one of ${allowed.filter((key) => key !== '$schema').join(', ')}`,
      value[unknown],
      'DEFINITION_UNKNOWN'
    );
}

function text(
  value: unknown,
  pattern: RegExp,
  path: string,
  expected: string
): string {
  if (typeof value !== 'string' || !pattern.test(value))
    return fail(path, expected, value);
  return value;
}

function constant<T>(value: unknown, wanted: T, path: string): T {
  if (JSON.stringify(value) !== JSON.stringify(wanted))
    return fail(path, JSON.stringify(wanted), value);
  return wanted;
}

function network(
  value: unknown,
  path: string
): NonNullable<MachineDefinition['network']> {
  const fields = object(value, path);
  keys(fields, ['tailscaleName', 'user', 'sshPort', 't3Port', 'hostKey'], path);
  return {
    tailscaleName: text(
      fields['tailscaleName'],
      HOST,
      `${path}.tailscaleName`,
      'a host name'
    ),
    user: text(fields['user'], USER, `${path}.user`, 'a login name'),
    sshPort: port(fields['sshPort'], `${path}.sshPort`),
    t3Port: port(fields['t3Port'], `${path}.t3Port`),
    ...(fields['hostKey'] === undefined
      ? {}
      : {
          hostKey: text(
            fields['hostKey'],
            HOST_KEY,
            `${path}.hostKey`,
            'one SSH public key, "TYPE BASE64"'
          ),
        }),
  };
}
/** One OpenSSH host public key without a comment. */
export const HOST_KEY =
  /^(ssh-ed25519|ecdsa-sha2-nistp256|ssh-rsa) [A-Za-z0-9+/=]{16,}$/;
const LABEL = /^[a-z][a-z0-9_.-]{0,31}$/;
function labels(value: unknown, path: string): Record<string, string> {
  const fields = object(value, path);
  const entries = Object.entries(fields);
  if (entries.length > 32) fail(path, 'at most 32 labels', value);
  for (const [name, label] of entries) {
    if (!LABEL.test(name))
      fail(`${path}.${name}`, 'a lowercase label name', name);
    text(label, /^[^\x00-\x1f\x7f]{0,128}$/, `${path}.${name}`, 'a short text');
  }
  return fields as Record<string, string>;
}
function billing(value: unknown, path: string): WorkerBilling {
  const fields = object(value, path);
  keys(fields, ['hourlyRate', 'currency', 'note'], path);
  const rate = fields['hourlyRate'];
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0)
    fail(`${path}.hourlyRate`, 'a number of at least 0', rate);
  return {
    hourlyRate: rate as number,
    ...(fields['currency'] === undefined
      ? {}
      : {
          currency: text(
            fields['currency'],
            /^[A-Z]{3}$/,
            `${path}.currency`,
            'a three-letter currency code'
          ),
        }),
    ...(fields['note'] === undefined
      ? {}
      : {
          note: text(
            fields['note'],
            /^[^\x00-\x1f\x7f]{1,200}$/,
            `${path}.note`,
            'a short text'
          ),
        }),
  };
}
function argv(value: unknown, path: string): string[] {
  if (
    !Array.isArray(value) ||
    value.length < 1 ||
    value.length > 64 ||
    !value.every(
      (entry) =>
        typeof entry === 'string' && /^[^\x00-\x1f\x7f]{1,1024}$/.test(entry)
    )
  )
    return fail(path, 'a command as a list of arguments', value);
  return value as string[];
}
function idleHours(
  fields: Record<string, unknown>,
  path: string
): number | undefined {
  const hours = fields['idleAfterHours'];
  if (
    hours !== undefined &&
    (typeof hours !== 'number' || !(hours >= 1) || hours > 8760)
  )
    fail(`${path}.idleAfterHours`, 'a number of hours from 1 to 8760', hours);
  const autoPark = fields['autoPark'];
  if (autoPark !== undefined && typeof autoPark !== 'boolean')
    fail(`${path}.autoPark`, 'true or false', autoPark);
  if (autoPark === true && hours === undefined)
    fail(
      `${path}.idleAfterHours`,
      'a number of hours, since autoPark is on',
      hours
    );
  return hours as number | undefined;
}
function storage(value: unknown): StoragePolicy {
  const path = '$.storage';
  const fields = object(value, path);
  keys(fields, ['disposable', 'targetUsedPercent'], path);
  const target = fields['targetUsedPercent'];
  if (
    target !== undefined &&
    (fields['disposable'] !== true ||
      typeof target !== 'number' ||
      !Number.isInteger(target) ||
      target < 1 ||
      target > 99)
  )
    fail(
      `${path}.targetUsedPercent`,
      'an integer from 1 to 99 with disposable storage enabled',
      target
    );
  const disposable = fields['disposable'];
  if (disposable === undefined) return {};
  if (typeof disposable !== 'boolean')
    fail(`${path}.disposable`, 'true or false', disposable);
  return {
    disposable: disposable as boolean,
    ...(target === undefined ? {} : { targetUsedPercent: target as number }),
  };
}
function updates(value: unknown): UpdatesPolicy {
  const path = '$.updates';
  const fields = object(value, path);
  keys(fields, ['rebootWhileBusy'], path);
  const rebootWhileBusy = fields['rebootWhileBusy'];
  if (rebootWhileBusy === undefined) return {};
  if (typeof rebootWhileBusy !== 'boolean')
    fail(`${path}.rebootWhileBusy`, 'true or false', rebootWhileBusy);
  return { rebootWhileBusy: rebootWhileBusy as boolean };
}
function parking(value: unknown): ParkingPolicy {
  const path = '$.parking';
  const fields = object(value, path);
  keys(fields, ['idleAfterHours', 'autoPark', 'stop', 'start'], path);
  const hours = idleHours(fields, path);
  return {
    ...(hours === undefined ? {} : { idleAfterHours: hours }),
    ...(fields['autoPark'] === undefined
      ? {}
      : { autoPark: fields['autoPark'] as boolean }),
    ...(fields['stop'] === undefined
      ? {}
      : { stop: argv(fields['stop'], `${path}.stop`) }),
    ...(fields['start'] === undefined
      ? {}
      : { start: argv(fields['start'], `${path}.start`) }),
  };
}
function port(value: unknown, path: string): number {
  if (!Number.isInteger(value) || Number(value) < 1 || Number(value) > 65535)
    return fail(path, 'a port from 1 to 65535', value);
  return value as number;
}
function workloadPolicy(fields: Record<string, unknown>, path: string) {
  const parsed = z.object(workloadFields).safeParse(fields);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    return fail(
      path + '.' + issue.path.join('.'),
      issue.message,
      'invalid workload policy'
    );
  }
  const { workloads, draining } = parsed.data;
  return {
    ...(workloads && { workloads }),
    ...(draining !== undefined && { draining }),
  };
}

function worker(value: unknown, path: string): MachineDefinition {
  const fields = object(value, path);
  keys(
    fields,
    [
      'id',
      'ssh',
      'os',
      'network',
      'workloads',
      'draining',
      'toolProfiles',
      't3ConnectOrigin',
      'exposure',
      'features',
      'agentSessionLimit',
      'backgroundActivity',
      'powerRecoveryNote',
      'powerLossTest',
      'ups',
      'renamedFrom',
      'labels',
      'billing',
      'origin',
    ],
    path
  );
  const id = text(fields['id'], ID, `${path}.id`, 'a lowercase id');
  // Without an alias the worker is reached from its network block.
  const ssh =
    fields['ssh'] === undefined && fields['network'] !== undefined
      ? undefined
      : text(
          fields['ssh'],
          HOST,
          `${path}.ssh`,
          'an SSH host alias, or a network block to connect from'
        );
  // Workers are the Linux boxes; any other platform is not a worker.
  constant(fields['os'], 'linux', `${path}.os`);
  return {
    id,
    ...renamed(fields, path),
    ...(ssh === undefined ? {} : { ssh }),
    os: 'linux',
    ...(fields['network']
      ? { network: network(fields['network'], `${path}.network`) }
      : {}),
    ...workloadPolicy(fields, path),
    ...described(fields, path),
    ...parseT3ConnectOrigin(fields['t3ConnectOrigin'], path),
    ...(fields['toolProfiles'] === undefined
      ? {}
      : {
          toolProfiles:
            toolProfiles(fields['toolProfiles']) ??
            fail(
              `${path}.toolProfiles`,
              'a list of known tool profiles, each once',
              fields['toolProfiles']
            ),
        }),
    ...(fields['exposure'] === undefined
      ? {}
      : {
          exposure:
            parseExposure(fields['exposure']) ??
            fail(`${path}.exposure`, EXPOSURE_EXPECTED, fields['exposure']),
        }),
    ...(fields['features'] === undefined
      ? {}
      : { features: features(fields['features'], `${path}.features`) }),
    ...sessionLimit(fields, path),
    ...backgroundActivity(fields, path),
    ...power(fields, path),
  };
}
/** What brings a worker back after a power loss, where no check can tell, and
 * what carries it through a short one. */
function power(fields: Record<string, unknown>, path: string): WorkerPower {
  const note = fields['powerRecoveryNote'];
  const test = fields['powerLossTest'];
  const ups = fields['ups'];
  return {
    ...(note === undefined
      ? {}
      : {
          powerRecoveryNote: text(
            note,
            /^[^\n\r]{1,120}$/,
            `${path}.powerRecoveryNote`,
            'one line of at most 120 characters'
          ),
        }),
    ...(test === undefined
      ? {}
      : { powerLossTest: powerLossTest(test, `${path}.powerLossTest`) }),
    ...(ups === undefined
      ? {}
      : { ups: text(ups, ID, `${path}.ups`, UPS_EXPECTED) }),
  };
}
const UPS_EXPECTED =
  'the id of the worker the UPS is plugged into, which names itself in its own ups and has a network block';
/** The worker with the USB cable reads the UPS, and the others ask it over the
 * tailnet. */
function validateUps(workers: MachineDefinition[]) {
  workers.forEach(({ id, ups }, index) => {
    if (ups === undefined || ups === id) return;
    const plugged = workers.find((entry) => entry.id === ups);
    if (plugged?.ups !== ups || !plugged.network)
      fail(`$.workers[${index}].ups`, UPS_EXPECTED, ups);
  });
}
function powerLossTest(value: unknown, path: string): PowerLossTest {
  const fields = object(value, path);
  keys(fields, ['date', 'firmware'], path);
  return {
    date: text(
      fields['date'],
      /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/,
      `${path}.date`,
      'the day of the test, YYYY-MM-DD'
    ),
    ...(fields['firmware'] === undefined
      ? {}
      : {
          firmware: text(
            fields['firmware'],
            FIRMWARE_VERSION,
            `${path}.firmware`,
            'the firmware version worker:power-loss-recovery prints'
          ),
        }),
  };
}
function renamed(
  fields: Record<string, unknown>,
  path: string
): Pick<MachineDefinition, 'renamedFrom'> {
  const value = fields['renamedFrom'];
  if (value === undefined) return {};
  return {
    renamedFrom: text(value, ID, `${path}.renamedFrom`, 'a lowercase id'),
  };
}
/** A worker's own T3 background activity profile. */
function backgroundActivity(
  fields: Record<string, unknown>,
  path: string
): Pick<MachineDefinition, 'backgroundActivity'> {
  const value = fields['backgroundActivity'];
  if (value === undefined) return {};
  return {
    backgroundActivity: text(
      value,
      new RegExp(`^(?:${BACKGROUND_PROFILES.join('|')})$`),
      `${path}.backgroundActivity`,
      `one of ${BACKGROUND_PROFILES.join(', ')}`
    ) as BackgroundProfile,
  };
}
/** A worker's own limit on agent sessions (src/agent-session-limit.ts). */
function sessionLimit(
  fields: Record<string, unknown>,
  path: string
): Pick<MachineDefinition, 'agentSessionLimit'> {
  const value = fields['agentSessionLimit'];
  if (value === undefined) return {};
  return {
    agentSessionLimit: validSessionLimit(value)
      ? value
      : fail(`${path}.agentSessionLimit`, SESSION_LIMIT_EXPECTED, value),
  };
}
/** What a worker record says about a worker beside how to reach it: its
 * labels, what it costs and that it came from a record.
 */
function described(
  fields: Record<string, unknown>,
  path: string
): Pick<MachineDefinition, 'labels' | 'billing' | 'origin'> {
  return {
    ...(fields['labels'] === undefined
      ? {}
      : { labels: labels(fields['labels'], `${path}.labels`) }),
    ...(fields['billing'] === undefined
      ? {}
      : { billing: billing(fields['billing'], `${path}.billing`) }),
    ...(fields['origin'] === undefined
      ? {}
      : { origin: constant(fields['origin'], 'records', `${path}.origin`) }),
  };
}
/** A `features` block: fleet-wide under `worker`, or one worker's own. */
export function features(value: unknown, path: string): FeaturesDefinition {
  const fields = object(value, path);
  keys(fields, ['containers'], path);
  const fault = featuresFault(fields);
  if (fault !== null)
    fail(`${path}.${fault.field}`, fault.expected, fields[fault.field]);
  return fields as FeaturesDefinition;
}
function manager(value: unknown): ManagerDefinition {
  const path = '$.manager';
  const fields = object(value, path);
  keys(
    fields,
    ['id', 'os', 'network', 'neverSleepOnPower', 'schedule', 'placement'],
    path
  );
  const id = text(fields['id'], ID, `${path}.id`, 'a lowercase id');
  // The manager must be the Mac: a Linux machine is a worker.
  constant(fields['os'], 'macOS', `${path}.os`);
  const net = object(fields['network'], `${path}.network`);
  keys(net, ['tailscaleName', 'user'], `${path}.network`);
  const tailscaleName = text(
    net['tailscaleName'],
    HOST,
    `${path}.network.tailscaleName`,
    'a host name'
  );
  const user = text(
    net['user'],
    MANAGER_USER,
    `${path}.network.user`,
    'a login name'
  );
  constant(fields['neverSleepOnPower'], true, `${path}.neverSleepOnPower`);
  return {
    id,
    os: 'macOS',
    network: { tailscaleName, user },
    neverSleepOnPower: true,
    ...(fields['placement'] === undefined
      ? {}
      : { placement: placement(fields['placement']) }),
    ...(fields['schedule'] === undefined
      ? {}
      : { schedule: schedule(fields['schedule'], `${path}.schedule`) }),
  };
}

function placement(
  value: unknown
): NonNullable<ManagerDefinition['placement']> {
  const path = '$.manager.placement';
  const fields = object(value, path);
  const thresholds = [
    'memoryGiB',
    'diskGiB',
    'hotC',
    'pressurePercent',
  ] as const;
  keys(fields, ['worker', 'architecture', ...thresholds], path);
  const worker = text(fields['worker'], ID, `${path}.worker`, 'a worker id');
  const architecture = fields['architecture'];
  if (architecture !== 'aarch64' && architecture !== 'x86_64')
    return fail(`${path}.architecture`, 'aarch64 or x86_64', architecture);
  const result: NonNullable<ManagerDefinition['placement']> = {
    worker,
    architecture,
  };
  for (const key of thresholds) {
    const threshold = fields[key];
    if (threshold === undefined) continue;
    const maximum = key === 'pressurePercent' || key === 'hotC' ? 100 : 1048576;
    if (
      typeof threshold !== 'number' ||
      !Number.isInteger(threshold) ||
      threshold < 1 ||
      threshold > maximum
    )
      return fail(
        `${path}.${key}`,
        `whole number from 1 to ${maximum}`,
        threshold
      );
    result[key] = threshold;
  }
  return result;
}

function schedule(
  value: unknown,
  path: string
): NonNullable<ManagerDefinition['schedule']> {
  const fields = object(value, path);
  keys(fields, ['syncMinutes', 'watchMinutes'], path);
  const result: NonNullable<ManagerDefinition['schedule']> = {};
  for (const key of ['syncMinutes', 'watchMinutes'] as const) {
    const minutes = fields[key];
    if (minutes === undefined) continue;
    if (
      !Number.isInteger(minutes) ||
      Number(minutes) < 5 ||
      Number(minutes) > 1440
    )
      fail(`${path}.${key}`, 'whole minutes from 5 to 1440', minutes);
    result[key] = minutes as number;
  }
  return result;
}
function validateWorkloads(definition: FleetDefinition) {
  const { workers, services, manager } = definition;
  workers.forEach((worker, index) => {
    const allowed = workloadsFor(worker);
    const requireWorkload = (name: Workload, reason: string) => {
      if (!allowed.includes(name))
        fail(`$.workers[${index}].workloads`, `${name} for ${reason}`, allowed);
    };
    if (manager.placement?.worker === worker.id)
      requireWorkload('development', 'manager placement');
    if (Object.hasOwn(services.inference?.nodes ?? {}, worker.id))
      requireWorkload('inference', 'an inference node');
    if (
      isEphemeralGpuWorker(worker) &&
      allowed.some((name) => name !== 'inference')
    )
      fail(
        `$.workers[${index}].workloads`,
        'only inference on an ephemeral GPU worker',
        allowed
      );
  });
}

function validatePlacement(
  lead: ManagerDefinition,
  workers: MachineDefinition[]
) {
  const preferred = lead.placement?.worker;
  if (preferred && !workers.some((entry) => entry.id === preferred))
    fail('$.manager.placement.worker', 'a declared worker', preferred);
}

/** Settings an earlier release read and this one does not: each is named
 * with what to do, instead of as an unknown key. */
const RETIRED: [string[], string][] = [
  [['services', 'proxy'], 'the CLI proxy is no longer part of homelab'],
  ...['proxy-client-key', 'proxy-tunnel-token'].map(
    (name): [string[], string] => [
      ['secrets', 'locations', name],
      'homelab no longer reads this secret',
    ]
  ),
];

function retired(value: Record<string, unknown>): void {
  for (const [path, reason] of RETIRED) {
    let at: unknown = value;
    for (const key of path) at = record(at) ? at[key] : undefined;
    if (at !== undefined)
      fail(
        `$.${path.join('.')}`,
        `nothing (${reason}): delete it`,
        at,
        'DEFINITION_RETIRED'
      );
  }
  const secrets = value['secrets'];
  if (
    record(secrets) &&
    secrets['provider'] === 'vault' &&
    secrets['document'] === undefined
  )
    fail(
      '$.secrets.document',
      'the Vault document every machine reads, such as fleet/prd (the path proxy-client-key had)',
      undefined
    );
}

/** The workers fleet.json gives a part of their own. */
function chosenWorkers(
  fields: Record<string, unknown>,
  workers: Parameters<typeof anchor>[1]
): Pick<FleetDefinition, 'canary' | 'anchor'> {
  return {
    ...(fields['canary'] === undefined
      ? {}
      : { canary: canary(fields['canary'], workers) }),
    ...(fields['anchor'] === undefined
      ? {}
      : { anchor: anchor(fields['anchor'], workers, fields) }),
  };
}

/** Every machine's id, none declared twice. An id a worker gave up is not
 * another machine's: the worker may still use it. */
function machineIds(
  lead: { id: string },
  workers: readonly { id: string; renamedFrom?: string }[]
): Set<string> {
  const seen = new Set([lead.id]);
  workers.forEach((entry, index) => {
    if (seen.has(entry.id))
      fail(
        `$.workers[${index}].id`,
        'an id no other machine has',
        entry.id,
        'DEFINITION_DUPLICATE'
      );
    seen.add(entry.id);
  });
  const former = new Set<string>();
  workers.forEach(({ renamedFrom }, index) => {
    if (renamedFrom === undefined) return;
    if (seen.has(renamedFrom) || former.has(renamedFrom))
      fail(
        `$.workers[${index}].renamedFrom`,
        'an id no machine has now, given up by one worker only',
        renamedFrom,
        'DEFINITION_DUPLICATE'
      );
    former.add(renamedFrom);
  });
  return seen;
}

export function parseDefinition(value: unknown): FleetDefinition {
  const fields = object(value, '$');
  retired(fields);
  keys(
    fields,
    [
      '$schema',
      'version',
      'source',
      'secrets',
      'state',
      'manager',
      'workers',
      'canary',
      'anchor',
      'services',
      'ubuntu',
      'worker',
      'ides',
      'super',
      't3',
      'git',
      'notify',
      'github',
      'nativeSsh',
      'tailnet',
      'parking',
      'rentals',
      'storage',
      'updates',
    ],
    '$'
  );
  constant(fields['version'], 3, '$.version');
  const list = fields['workers'];
  if (!Array.isArray(list) || list.length > 64)
    return fail('$.workers', 'an array of at most 64 workers', list);
  const lead = manager(fields['manager']);
  const workers = list.map((entry, index) =>
    worker(entry, `$.workers[${index}]`)
  );
  const seen = machineIds(lead, workers);
  validatePlacement(lead, workers);
  validateUps(workers);
  const definition: FleetDefinition = {
    version: 3,
    source: source(fields['source']),
    secrets: secrets(fields['secrets']),
    ...(fields['state'] === undefined ? {} : { state: state(fields['state']) }),
    manager: lead,
    workers,
    ...chosenWorkers(fields, workers),
    services: services(
      fields['services'],
      seen,
      lead.id,
      fields['anchor'] !== undefined
    ),
    ubuntu: baseline(fields['ubuntu']),
    ...(fields['worker'] === undefined
      ? {}
      : { worker: policy(fields['worker']) }),
    // Kept only when named: an earlier revision must still read the copy.
    ...(fields['super'] === undefined
      ? {}
      : { super: superProjects(fields['super']) }),
    ...(fields['ides'] === undefined
      ? {}
      : { ides: block('$.ides', () => parseIdes(fields['ides'])) }),
    ...(fields['t3'] === undefined
      ? {}
      : { t3: block('$.t3', () => parseT3(fields['t3'])) }),
    ...(fields['git'] === undefined ? {} : { git: gitIdentity(fields['git']) }),
    ...(fields['notify'] === undefined
      ? {}
      : {
          notify:
            parseNotify(fields['notify']) ??
            fail(
              '$.notify',
              'targets (webhook, ntfy) and repeatHours from 0 to 720',
              fields['notify']
            ),
        }),
    ...operations(fields),
  };
  validateWorkloads(definition);
  // A worker's list replaces the fleet-wide one of the same name only: its
  // other list still comes from worker.exposure.
  workers.forEach((entry, index) => {
    if (
      entry.exposure &&
      portInBothLists(
        effectiveExposure(definition.worker?.exposure, entry.exposure)
      )
    )
      fail(
        `$.workers[${index}].exposure`,
        'no port both in publicPorts and in tailnetOnlyPorts, counting the list of worker.exposure this worker does not replace',
        entry.exposure
      );
  });
  return definition;
}
/** How every node signs in to GitHub, how workers are parked, and the
 * tailnet control plane they are enrolled with. */
function superProjects(value: unknown): { projects: string[] } {
  const data = object(value, '$.super');
  keys(data, ['projects'], '$.super');
  const projects = data['projects'];
  if (!Array.isArray(projects))
    return fail(
      '$.super.projects',
      'worker project directories relative to home',
      projects
    );
  const paths = projects.map((path: unknown, i) => {
    if (
      typeof path !== 'string' ||
      /[\x00-\x1f\x7f]/u.test(path) ||
      path.split('/').some((part) => ['', '.', '..'].includes(part))
    )
      return fail(
        `$.super.projects[${i}]`,
        'a directory relative to the worker home',
        path
      );
    return path;
  });
  return { projects: [...new Set(paths)] };
}

function operations(
  fields: Record<string, unknown>
): Pick<
  FleetDefinition,
  | 'github'
  | 'parking'
  | 'rentals'
  | 'tailnet'
  | 'storage'
  | 'updates'
  | 'nativeSsh'
> {
  return {
    ...(fields['nativeSsh'] === undefined
      ? {}
      : {
          nativeSsh:
            typeof fields['nativeSsh'] === 'boolean'
              ? fields['nativeSsh']
              : fail('$.nativeSsh', 'a boolean', fields['nativeSsh']),
        }),

    ...(fields['github'] === undefined
      ? {}
      : {
          github: block('$.github', () => parseGithubPolicy(fields['github'])),
        }),
    ...(fields['parking'] === undefined
      ? {}
      : { parking: parking(fields['parking']) }),
    ...(fields['rentals'] === undefined
      ? {}
      : { rentals: parseRentals(fields['rentals']) }),
    ...(fields['storage'] === undefined
      ? {}
      : { storage: storage(fields['storage']) }),
    ...(fields['updates'] === undefined
      ? {}
      : { updates: updates(fields['updates']) }),
    ...tailnet(fields['tailnet']),
  };
}
function optionalRentalEnum<T extends string>(
  fields: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
  path: string
): T | undefined {
  const value = fields[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !allowed.includes(value as T))
    fail(`${path}.${key}`, `one of ${allowed.join(', ')}`, value);
  return value as T;
}

function optionalRentalInt(
  fields: Record<string, unknown>,
  key: string,
  bounds: readonly [number, number],
  path: string
): number | undefined {
  const value = fields[key];
  if (value === undefined) return undefined;
  const [min, max] = bounds;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  )
    fail(`${path}.${key}`, `an integer from ${min} to ${max}`, value);
  return value;
}

function optionalRentalBudget(
  value: unknown,
  path: string
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
    fail(`${path}.maxBudgetUsd`, 'a positive USD number', value);
  return value;
}

function optionalRentalText(
  value: unknown,
  pattern: RegExp,
  path: string,
  expected: string
): string | undefined {
  return value === undefined ? undefined : text(value, pattern, path, expected);
}

function parseRentals(value: unknown): RentalDefaults {
  const path = '$.rentals';
  const fields = object(value, path);
  keys(
    fields,
    [
      'provider',
      'gpu',
      'region',
      'hours',
      'maxBudgetUsd',
      'diskGiB',
      'model',
      'engine',
      'recordFile',
    ],
    path
  );
  const candidates: Record<string, unknown> = {
    provider: optionalRentalEnum(
      fields,
      'provider',
      ['auto', ...RENTAL_PROVIDERS] as readonly ProviderSelection[],
      path
    ),
    gpu: optionalRentalEnum(fields, 'gpu', GPU_PROFILE_IDS, path),
    region: optionalRentalText(
      fields['region'],
      /^[A-Za-z0-9._ -]{1,64}$/,
      `${path}.region`,
      'a short region name'
    ),
    hours: optionalRentalInt(fields, 'hours', [1, 336], path),
    maxBudgetUsd: optionalRentalBudget(fields['maxBudgetUsd'], path),
    diskGiB: optionalRentalInt(fields, 'diskGiB', [20, 16384], path),
    model: optionalRentalText(
      fields['model'],
      /^[A-Za-z0-9._-]{1,128}$/,
      `${path}.model`,
      'a model recipe identifier'
    ),
    engine: optionalRentalEnum(fields, 'engine', CUDA_ENGINES, path),
    recordFile: optionalRentalText(
      fields['recordFile'],
      /^[^\x00-\x1f\x7f]{1,512}$/,
      `${path}.recordFile`,
      'a relative or absolute path to worker-records.json'
    ),
  };
  return Object.fromEntries(
    Object.entries(candidates).filter(([, v]) => v !== undefined)
  ) as RentalDefaults;
}
/** The tailnet control plane new workers are enrolled with, when declared. */
function tailnet(value: unknown): { tailnet?: TailnetConfig } {
  if (value === undefined) return {};
  return {
    tailnet:
      parseTailnetConfig(value) ??
      fail(
        '$.tailnet',
        'api (tailscale or headscale), an https url (required, with user, for headscale) and a tag:name',
        value
      ),
  };
}
/** The canary is one of the declared workers. */
function canary(value: unknown, workers: MachineDefinition[]): string {
  const found =
    typeof value === 'string'
      ? workers.find((entry) => entry.id === value)
      : undefined;
  if (!found) return fail('$.canary', 'the id of a declared worker', value);
  if (isEphemeralGpuWorker(found))
    return fail('$.canary', 'a non-ephemeral worker', value);
  return found.id;
}
/** The anchor is a declared worker that can host a service others reach: it
 * has a tailnet name, and containers to run the service in. */
function anchor(
  value: unknown,
  workers: MachineDefinition[],
  definition: unknown
): string {
  const found = workers.find((entry) => entry.id === value);
  if (!found) return fail('$.anchor', 'the id of a declared worker', value);
  if (isEphemeralGpuWorker(found))
    return fail('$.anchor', 'a non-ephemeral worker', value);
  if (!workloadsFor(found).includes('infrastructure'))
    return fail('$.anchor', 'a worker allowed to run infrastructure', value);
  if (!found.network)
    return fail('$.anchor', 'a worker with a network block', value);
  if (!workerFeatures(definition, found.id).containers)
    return fail('$.anchor', 'a worker with containers', value);
  return found.id;
}
function services(
  value: unknown,
  ids: ReadonlySet<string>,
  managerId: string,
  anchored: boolean
): FleetDefinition['services'] {
  const fields = object(value, '$.services');
  keys(fields, ['monitoring', 'inference', 'chat'], '$.services');
  const monitoring = monitoringService(fields['monitoring']);
  if (monitoring.beszel === false && !anchored)
    fail(
      '$.services.monitoring.beszel',
      'true or absent in a fleet without an anchor',
      false
    );
  const inference =
    fields['inference'] === undefined
      ? undefined
      : block('$.services.inference', () =>
          parseInference(fields['inference'], ids, managerId)
        );
  const parsed = { monitoring, ...(inference ? { inference } : {}) };
  return fields['chat'] === undefined
    ? parsed
    : { ...parsed, chat: chat(fields['chat'], parsed, managerId) };
}
/** The chat runs beside a worker's own inference origin, with at least one
 * model that can call its metrics tools, and Grafana has those metrics. */
function chat(
  value: unknown,
  services: FleetDefinition['services'],
  managerId: string
): Chat {
  const path = '$.services.chat';
  const fields = object(value, path);
  keys(fields, ['node', 'api'], path);
  const node = fields['node'];
  if (services.monitoring.enabled === false)
    return fail(path, 'absent in a fleet without monitoring', value);
  if (
    typeof node !== 'string' ||
    node === managerId ||
    !services.inference?.gateway ||
    chatModels(services, node).length === 0
  )
    return fail(
      `${path}.node`,
      'a worker that serves a model with tools behind an inference gateway',
      node
    );
  if (fields['api'] === undefined) return { node };
  const api = object(fields['api'], `${path}.api`);
  keys(api, ['port', 'keyFile'], `${path}.api`);
  const { keyFile } = api;
  if (
    typeof keyFile !== 'string' ||
    !/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(keyFile) ||
    keyFile.split('/').some((part) => part === '.' || part === '..')
  )
    return fail(
      `${path}.api.keyFile`,
      "a file path relative to the worker's home directory",
      keyFile
    );
  return {
    node,
    api: { port: port(api['port'], `${path}.api.port`), keyFile },
  };
}
/** A block parsed elsewhere: its own message says what it expects. */
function block<T>(path: string, parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    if (error instanceof DefinitionError || !(error instanceof Error))
      throw error;
    return fail(path, error.message, 'something else');
  }
}
function monitoringService(
  value: unknown
): FleetDefinition['services']['monitoring'] {
  const path = '$.services.monitoring';
  const fields = object(value, path);
  keys(
    fields,
    [
      'enabled',
      'beszel',
      'hubPort',
      'publicUrl',
      'observabilityPublicUrl',
      'managerAccount',
      'viewerAccount',
      'backups',
    ],
    path
  );
  constant(fields['hubPort'], 8443, `${path}.hubPort`);
  const enabled = fields['enabled'];
  if (enabled !== undefined && typeof enabled !== 'boolean')
    return fail(`${path}.enabled`, 'a boolean', enabled);
  const beszel = fields['beszel'];
  if (beszel !== undefined && typeof beszel !== 'boolean')
    return fail(`${path}.beszel`, 'a boolean', beszel);
  return {
    ...(enabled === undefined ? {} : { enabled }),
    ...(beszel === undefined ? {} : { beszel }),
    hubPort: 8443,
    publicUrl: text(
      fields['publicUrl'],
      ORIGIN,
      `${path}.publicUrl`,
      'an https origin without a path'
    ),
    ...(fields['observabilityPublicUrl'] === undefined
      ? {}
      : {
          observabilityPublicUrl: text(
            fields['observabilityPublicUrl'],
            ORIGIN,
            `${path}.observabilityPublicUrl`,
            'an https origin without a path'
          ),
        }),
    managerAccount: text(
      fields['managerAccount'],
      ACCOUNT,
      `${path}.managerAccount`,
      'an email address'
    ),
    viewerAccount: text(
      fields['viewerAccount'],
      ACCOUNT,
      `${path}.viewerAccount`,
      'an email address'
    ),
    ...(fields['backups'] === undefined
      ? {}
      : { backups: hubBackups(fields['backups'], `${path}.backups`) }),
  };
}
export function parseT3ConnectOrigin(
  value: unknown,
  path: string
): { t3ConnectOrigin?: string } {
  if (value === undefined) return {};
  if (typeof value !== 'string' || !ORIGIN.test(value))
    return fail(
      `${path}.t3ConnectOrigin`,
      'an HTTPS origin without credentials or a path',
      'invalid origin'
    );
  return { t3ConnectOrigin: value.toLowerCase() };
}
const ORIGIN = /^https:\/\/[A-Za-z0-9.-]{1,253}$/;
const ACCOUNT = /^[^\s@]{1,64}@[A-Za-z0-9.-]{1,253}$/;
function hubBackups(value: unknown, path: string): HubBackups {
  const fields = object(value, path);
  keys(fields, ['schedule', 'keep', 'storage'], path);
  const { keep } = fields;
  if (!Number.isInteger(keep) || Number(keep) < 1 || Number(keep) > 365)
    fail(`${path}.keep`, 'an integer from 1 to 365', keep);
  return {
    schedule: text(
      fields['schedule'],
      /^[0-9*/,-]+( [0-9*/,-]+){4}$/,
      `${path}.schedule`,
      'a cron expression of five fields'
    ),
    keep: Number(keep),
    storage: backupStorage(fields['storage'], `${path}.storage`),
  };
}
function backupStorage(value: unknown, path: string): HubBackups['storage'] {
  const fields = object(value, path);
  keys(fields, ['bucket', 'endpoint', 'region', 'forcePathStyle'], path);
  const { forcePathStyle } = fields;
  if (forcePathStyle !== undefined && typeof forcePathStyle !== 'boolean')
    fail(`${path}.forcePathStyle`, 'true or false', forcePathStyle);
  return {
    bucket: text(
      fields['bucket'],
      /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/,
      `${path}.bucket`,
      'an S3 bucket name'
    ),
    endpoint: text(
      fields['endpoint'],
      /^https:\/\/[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?$/,
      `${path}.endpoint`,
      'an https origin, with a port if needed'
    ),
    region: text(
      fields['region'],
      /^[a-z0-9-]{1,32}$/,
      `${path}.region`,
      'a region name'
    ),
    ...(forcePathStyle === undefined
      ? {}
      : { forcePathStyle: forcePathStyle as boolean }),
  };
}
function gitIdentity(value: unknown): GitIdentity {
  const path = '$.git';
  const fields = object(value, path);
  keys(fields, ['name', 'email', 'verifyRepository', 'signing'], path);
  const { verifyRepository, signing } = fields;
  if (signing !== undefined && signing !== 'ssh')
    fail(`${path}.signing`, '"ssh"', signing);
  return {
    // Written into a quoted Git configuration value: no quote, backslash or
    // line break.
    name: text(
      fields['name'],
      /^[^"\\\n\r]{1,100}$/,
      `${path}.name`,
      'a name without quotes, backslashes or line breaks'
    ),
    email: text(fields['email'], ACCOUNT, `${path}.email`, 'an email address'),
    ...(verifyRepository === undefined
      ? {}
      : {
          verifyRepository: text(
            verifyRepository,
            /^https:\/\/github\.com\/[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/,
            `${path}.verifyRepository`,
            'an https URL of a GitHub repository'
          ),
        }),
    ...(signing === 'ssh' ? { signing } : {}),
  };
}
function secrets(value: unknown): SecretsConfig {
  return (
    parseSecretsConfig(value) ??
    fail(
      '$.secrets',
      'a provider block: env, file, sops or vault with its settings',
      value
    )
  );
}
const POLICY: Record<string, string> = {
  requiredCapabilities:
    'every capability: github, vault, t3, toolchain, workstation, worker',
  githubLogin: 'a GitHub login',
  vaultUser: 'a Vault user name',
  toolchain: '"mise.lock"',
  unattendedSudo: 'true',
  neverSleep: 'true',
  toolProfiles: 'a list of known tool profiles, each once',
  tools: 'a list of tool names from homelab’s mise.toml, each once',
  exposure: EXPOSURE_EXPECTED,
  features: 'a containers setting',
  agentSessionLimit: SESSION_LIMIT_EXPECTED,
};
function policy(value: unknown): WorkerPolicy {
  const fields = object(value, '$.worker');
  keys(fields, Object.keys(POLICY), '$.worker');
  if (fields['features'] !== undefined)
    features(fields['features'], '$.worker.features');
  const field = policyFault(fields);
  if (field !== null)
    fail(`$.worker.${field}`, POLICY[field] ?? 'a valid value', fields[field]);
  return parseWorkerPolicy(fields);
}
/** Says what is wrong with the block itself: a bucket has several settings. */
function state(value: unknown): BucketLocation {
  let bucket;
  try {
    bucket = parseLocation(value);
  } catch (error) {
    return fail(
      '$.state',
      error instanceof Error ? error.message : 'a bucket or a directory',
      value
    );
  }
  if (bucket.kind === 'directory') return { directory: bucket.path };
  const { bucket: name, endpoint, region } = bucket;
  return {
    bucket: name,
    ...(endpoint ? { endpoint } : {}),
    ...(region ? { region } : {}),
    prefix: bucket.prefix,
  };
}
function source(value: unknown): FleetDefinition['source'] {
  const fields = object(value, '$.source');
  keys(fields, ['repository'], '$.source');
  return {
    repository: text(
      fields['repository'],
      /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._/-]+\.git$/,
      '$.source.repository',
      'an https URL of a Git repository ending in .git'
    ),
  };
}
function baseline(ubuntu: unknown): FleetDefinition['ubuntu'] {
  const fields = object(ubuntu, '$.ubuntu');
  keys(fields, ['release', 'architectures'], '$.ubuntu');
  const accepted =
    typeof fields['release'] === 'string'
      ? ubuntuRelease(fields['release'])
      : undefined;
  if (!accepted)
    return fail(
      '$.ubuntu.release',
      `one of ${UBUNTU_RELEASES.map((entry) => entry.release).join(', ')}`,
      fields['release']
    );
  constant(
    fields['architectures'],
    accepted.architectures,
    '$.ubuntu.architectures'
  );
  return {
    release: accepted.release,
    architectures: [...accepted.architectures],
  };
}

/** The first rule a fleet.json breaks, or null when it is valid. */
export function definitionProblem(value: unknown): DefinitionProblem | null {
  try {
    parseDefinition(value);
    return null;
  } catch (error) {
    if (error instanceof DefinitionError) return error.problem;
    throw error;
  }
}

/** The configuration as every machine keeps it at
 * ~/.config/homelab/fleet.json: without the bucket. Only the homelab CLI
 * on the manager reaches the bucket, and a launcher that still runs the
 * revision from before the block existed must go on accepting the file while
 * a sync is under way.
 */
export function installedDefinition(definition: FleetDefinition): string {
  const { state: _bucket, ...machine } = definition;
  return JSON.stringify(machine, null, 2) + '\n';
}

export function loadDefinition(path: string): FleetDefinition {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fail(
      '$',
      'a readable JSON file',
      'unreadable',
      'DEFINITION_UNREADABLE'
    );
  }
  return parseDefinition(value);
}
