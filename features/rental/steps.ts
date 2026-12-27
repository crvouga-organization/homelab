import { expect } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rent } from '../../src/cli/rent';
import { fleet } from '../../src/fleet-config';
import { secretsProvider } from '../../src/secrets';
import { Commands } from '../support/commands';
import { parseRentalState } from '../../src/state/rentals';
import { parseDefinition } from '../../src/definition';
import { parseInference } from '../../src/inference';
import {
  compareOffers,
  createRental,
  extendRental,
  reconcileRentals,
  teardownRental,
  type CompareResult,
  type CreateResult,
  type ExtendResult,
  type ReconcileItem,
  type RentalLifecycleServices,
  type TeardownResult,
} from '../../src/rental/lifecycle';
import {
  buildExperimentDecisionReport,
  renderExperimentMarkdown,
  type ExperimentDecisionReport,
  type ExperimentEvidence,
} from '../../src/rental/report';
import {
  RunPodProvider,
  TensorDockProvider,
  VastProvider,
} from '../../src/rental/providers';
import { rentalCloudInit } from '../../src/rental/seed';
import type {
  CreateInstanceInput,
  GpuOffer,
  GpuProfileId,
  OfferQuery,
  ProviderInstance,
  ReleaseVerification,
  RentalLease,
  RentalProvider,
  RentalProviderId,
} from '../../src/rental/types';
import { workerVaultPolicy } from '../../src/worker-credentials';
import { loadAssumptions } from '../../src/workload/assumptions';
import { steps, World, type DataTable } from '../support/gherkin';

class FakeProvider implements RentalProvider {
  readonly instances = new Map<string, ProviderInstance>();
  readonly created: CreateInstanceInput[] = [];
  verifyCalls = 0;
  private counter = 0;

  constructor(
    readonly id: RentalProviderId,
    readonly displayName: string,
    private readonly offers: GpuOffer[]
  ) {}

  async searchOffers(query: OfferQuery): Promise<GpuOffer[]> {
    return this.offers.filter(
      (o) =>
        o.gpu === query.gpu &&
        (!query.requireVm || o.virtualization === 'vm') &&
        (!query.region ||
          o.region.toLowerCase().includes(query.region.toLowerCase()))
    );
  }

  async createInstance(input: CreateInstanceInput): Promise<ProviderInstance> {
    this.created.push(input);
    const instanceId = `${this.id}-inst-${++this.counter}`;
    const instance: ProviderInstance = {
      provider: this.id,
      instanceId,
      status: 'running',
      publicIp: '198.51.100.10',
      sshPort: 22,
      sshUser: 'dev',
      hourlyRateUsd: input.offer.hourlyRateUsd,
      storageHourlyUsd: input.offer.storageHourlyUsd,
      actualSpendUsd: 0,
      volumeIds: [],
      ipIds: [],
      expiresAt: input.expiresAt,
    };
    this.instances.set(instanceId, instance);
    return instance;
  }

  async getInstance(instanceId: string): Promise<ProviderInstance | null> {
    return this.instances.get(instanceId) ?? null;
  }

  async extendInstance(
    instanceId: string,
    newExpiresAt: string
  ): Promise<{ ok: boolean; providerAutoTerminateUpdated: boolean }> {
    const inst = this.instances.get(instanceId);
    if (!inst) return { ok: false, providerAutoTerminateUpdated: false };
    inst.expiresAt = newExpiresAt;
    return {
      ok: true,
      providerAutoTerminateUpdated: this.id === 'runpod',
    };
  }

  async terminateInstance(
    instanceId: string
  ): Promise<{ ok: boolean; detail: string }> {
    this.instances.delete(instanceId);
    return { ok: true, detail: 'terminated' };
  }

  async verifyReleased(instanceId: string): Promise<ReleaseVerification> {
    this.verifyCalls++;
    const present = this.instances.has(instanceId);
    return {
      released: !present,
      instancePresent: present,
      remainingVolumeIds: [],
      remainingIpIds: [],
      checkedAt: new Date().toISOString(),
      detail: present ? 'still active' : 'released',
    };
  }
}

export class RentalWorld extends World {
  readonly offersByProvider = new Map<RentalProviderId, GpuOffer[]>();
  readonly providers = new Map<RentalProviderId, FakeProvider>();
  leases: Record<string, RentalLease> = {};
  pinnedKeys = new Map<string, string>();
  failPin = false;
  telemetrySaved = false;
  clockMs = Date.parse('2026-12-24T12:00:00.000Z');
  tempDir?: string;
  recordFile?: string;

  compareResult?: CompareResult;
  createResult?: CreateResult;
  extendResult?: ExtendResult;
  teardownResult?: TeardownResult;
  reconcileResults?: ReconcileItem[];
  recorded?: RentalLease;
  status?: Awaited<ReturnType<typeof rent>>;
  lastError: string | undefined;
  vaultPolicyText?: string;
  seedText?: string;
  evidence?: ExperimentEvidence;
  decisionReport?: ExperimentDecisionReport;
  decisionMarkdown?: string;
  adapterResult?: Record<string, unknown>;

  dir(): string {
    if (!this.tempDir) {
      this.tempDir = mkdtempSync(join(tmpdir(), 'homelab-rental-test-'));
      this.recordFile = join(this.tempDir, 'worker-records.json');
      this.defer(() => rmSync(this.tempDir!, { recursive: true, force: true }));
    }
    return this.tempDir;
  }

  lifecycle(): RentalLifecycleServices {
    this.dir();
    const map: Partial<Record<RentalProviderId, RentalProvider>> = {};
    for (const [id, offers] of this.offersByProvider) {
      if (!this.providers.has(id)) {
        this.providers.set(id, new FakeProvider(id, id, offers));
      }
      map[id] = this.providers.get(id)!;
    }
    return {
      providers: map,
      readLeases: () => this.leases,
      saveLeases: async (mutate) => {
        this.leases = parseRentalState(
          JSON.stringify({ version: 1, leases: mutate(this.leases) })
        ).leases;
        return this.leases;
      },
      now: () => new Date(this.clockMs),
      buildSeed: async ({ id }) => ({
        userData: `#cloud-config\nhostname: ${id}\n`,
        hostKey: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItestkey${id.replaceAll('-', '')}`,
      }),
      pinHostKey: async (id, key) => {
        if (this.failPin) throw new Error('simulated pin failure');
        if (key === null) this.pinnedKeys.delete(id);
        else this.pinnedKeys.set(id, key);
      },
      preserveTelemetry: async () => {
        this.telemetrySaved = true;
        return {
          savedAt: new Date(this.clockMs).toISOString(),
          reportPath: join(this.dir(), 'report.md'),
        };
      },
      tailnetDomain: 'example.ts.net',
      workerUser: 'dev',
    };
  }
}

export const rental = steps<RentalWorld>();
const { Given, When, Then } = rental;

Given(
  'these live provider offers for {string}:',
  (world, gpu: string, table: DataTable) => {
    for (const row of table.hashes()) {
      const provider = row['provider'] as RentalProviderId;
      const hourly = Number(row['hourlyRate']);
      const storage = Number(row['storageHourly']);
      const offer: GpuOffer = {
        provider,
        offerId: row['offerId']!,
        gpu: gpu as GpuProfileId,
        gpuModel:
          gpu === 'rtx-5090'
            ? 'RTX 5090'
            : 'RTX PRO 6000 Blackwell Workstation',
        vramGiB: gpu === 'rtx-5090' ? 32 : 96,
        region: row['region']!,
        hourlyRateUsd: hourly,
        storageHourlyUsd: storage,
        totalHourlyUsd: Math.round((hourly + storage) * 10_000) / 10_000,
        virtualization: row['virtualization'] as 'vm' | 'container',
        dedicated: true,
        preemptible: false,
        reliabilityScore: Number(row['reliability']),
        vcpus: 16,
        ramGiB: 64,
        diskGiB: 100,
        networkMbps: 1000,
        supportsCloudInit: row['virtualization'] === 'vm',
        supportsProviderAutoTerminate: row['autoStop'] === 'true',
        notes: [],
      };
      const list = world.offersByProvider.get(provider) ?? [];
      list.push(offer);
      world.offersByProvider.set(provider, list);
    }
  }
);

Given(
  'an active rental {string} on {string} for {int} hours with budget {float}',
  async (
    world,
    id: string,
    provider: string,
    hours: number,
    budget: number
  ) => {
    const services = world.lifecycle();
    const created = await createRental(
      {
        id,
        provider: provider as RentalProviderId,
        gpu: 'rtx-5090',
        hours,
        maxBudgetUsd: budget,
        diskGiB: 100,
        model: 'Muse-Glimmer-1.5-30B-NVFP4',
        engine: 'auto',
        sshPublicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAImanagerkeytest',
        recordFile:
          world.recordFile ?? join(world.dir(), 'worker-records.json'),
        apply: true,
        yes: true,
      },
      services
    );
    expect(created.applied).toBe(true);
  }
);

Given(
  'the rental ledger also records {string} with provider {string} and deadline {string}',
  (world, id: string, provider: string, expiresAt: string) => {
    world.recorded = {
      ...Object.values(world.leases)[0]!,
      id,
      provider,
      expiresAt,
    };
    world.leases = parseRentalState(
      JSON.stringify({
        version: 1,
        leases: { [id]: world.recorded, ...world.leases },
      })
    ).leases;
  }
);

When(
  'the operator checks rental status for {string}',
  async (world, id: string) => {
    world.status = await rent(
      { status: true, id },
      {
        lifecycle: world.lifecycle(),
        definition: () => fleet,
        now: () => new Date(world.clockMs),
        run: new Commands().run,
        secret: secretsProvider({ provider: 'env' }, { env: {} }),
        home: world.dir(),
        workloadDir: world.dir(),
      }
    );
  }
);

Then(
  'the recorded deadline is {string} with no verified provider status or deadline',
  (world, expiresAt: string) => {
    expect(world.status?.data).toMatchObject({
      lease: { expiresAt },
      liveStatus: 'unknown',
      providerSupported: false,
      providerChecked: false,
      providerExpiresAt: null,
    });
  }
);

Then(
  'the status directs the operator to the provider without offering teardown',
  (world) => {
    expect(world.status?.text).toContain('directly with the provider');
    expect(world.status?.text).not.toContain('--teardown');
  }
);

Then(
  'the provider reports {string} with deadline {string}',
  (world, liveStatus: string, providerExpiresAt: string) => {
    expect(world.status?.data).toMatchObject({
      liveStatus,
      providerChecked: true,
      providerExpiresAt,
    });
  }
);

Then('the ledger retains the original {string} lease', (world, id: string) => {
  expect(world.leases[id]).toEqual(world.recorded);
});

Then(
  'reconcile reports {string} for {string} with deadline {string}',
  (world, reason: string, id: string, deadline: string) => {
    const item = world.reconcileResults?.find((entry) => entry.id === id);
    expect(String(item?.reason)).toBe(reason);
    expect(item?.detail).toContain(deadline);
  }
);

Given('time has advanced by {int} hours', (world, hours: number) => {
  world.clockMs += hours * 3_600_000;
});

Given('pinning a host key fails', (world) => {
  world.failPin = true;
});

When(
  'the operator compares offers for {string} over {int} hours',
  async (world, gpu: string, hours: number) => {
    world.lastError = undefined;
    world.compareResult = await compareOffers(
      { provider: 'auto', gpu: gpu as GpuProfileId, hours },
      world.lifecycle()
    );
  }
);

Then(
  'the recommended offer is {string} on {string}',
  (world, offerId: string, provider: string) => {
    expect(world.compareResult?.recommended?.offer.offerId).toBe(offerId);
    expect(String(world.compareResult?.recommended?.offer.provider)).toBe(
      provider
    );
  }
);

Then(
  'the recommended 48-hour estimate is {float} USD',
  (world, usd: number) => {
    expect(world.compareResult?.recommended?.cost.estimated48hUsd).toBe(usd);
  }
);

Then(
  'the recommended 72-hour estimate is {float} USD',
  (world, usd: number) => {
    expect(world.compareResult?.recommended?.cost.estimated72hUsd).toBe(usd);
  }
);

Then('{int} offers are listed', (world, count: number) => {
  expect(world.compareResult?.offers.length).toBe(count);
});

When(
  'the operator previews renting {string} with GPU {string}, model {string}, {int} hours and budget {float}',
  async (
    world,
    id: string,
    gpu: string,
    model: string,
    hours: number,
    budget: number
  ) => {
    world.lastError = undefined;
    try {
      world.createResult = await createRental(
        {
          id,
          provider: 'auto',
          gpu: gpu as GpuProfileId,
          hours,
          maxBudgetUsd: budget,
          diskGiB: 100,
          model,
          engine: 'auto',
          sshPublicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIpreviewkeyonly',
          recordFile:
            world.recordFile ?? join(world.dir(), 'worker-records.json'),
          apply: false,
          yes: false,
        },
        world.lifecycle()
      );
    } catch (error) {
      world.lastError = error instanceof Error ? error.message : String(error);
    }
  }
);

When(
  'the operator approves renting {string} on {string} for {int} hours with budget {float}',
  async (
    world,
    id: string,
    provider: string,
    hours: number,
    budget: number
  ) => {
    world.lastError = undefined;
    try {
      const services = world.lifecycle();
      world.createResult = await createRental(
        {
          id,
          provider: provider as RentalProviderId,
          gpu: 'rtx-5090',
          hours,
          maxBudgetUsd: budget,
          diskGiB: 100,
          model: 'Muse-Glimmer-1.5-30B-NVFP4',
          engine: 'auto',
          sshPublicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAImanagerkeytest',
          recordFile:
            world.recordFile ?? join(world.dir(), 'worker-records.json'),
          apply: true,
          yes: true,
        },
        services
      );
    } catch (error) {
      world.lastError = error instanceof Error ? error.message : String(error);
    }
  }
);

Then('the rental command succeeds', (world) => {
  expect(world.lastError).toBeUndefined();
});

Then('the rental command fails with {string}', (world, fragment: string) => {
  expect(world.lastError ?? '').toContain(fragment);
});

Then('the create result is not applied', (world) => {
  expect(world.createResult?.applied).toBe(false);
});

Then('the create result is applied', (world) => {
  expect(world.createResult?.applied).toBe(true);
});

Then('the create result is idempotent', (world) => {
  expect(world.createResult?.idempotent).toBe(true);
});

Then('the approval hash is recorded', (world) => {
  expect(world.createResult?.plan.approvalHash).toMatch(/^[0-9a-f]{16}$/);
});

Then('no provider instance was created', (world) => {
  for (const provider of world.providers.values()) {
    expect(provider.created.length).toBe(0);
  }
});

Then(
  'the provider {string} has {int} active instance(s)',
  (world, provider: string, count: number) => {
    const fake = world.providers.get(provider as RentalProviderId);
    expect(fake?.instances.size ?? 0).toBe(count);
  }
);

Then(
  'the worker record file lists {string} with role {string} and only the {string} workload',
  (world, id: string, role: string, workload: string) => {
    const parsed = JSON.parse(readFileSync(world.recordFile!, 'utf8')) as {
      workers: {
        id: string;
        labels?: Record<string, string>;
        workloads?: string[];
      }[];
    };
    const found = parsed.workers.find((w) => w.id === id);
    expect(found).toBeDefined();
    expect(found?.labels?.['role']).toBe(role);
    expect(found?.workloads).toEqual([workload]);
  }
);

Then('the worker record file does not list {string}', (world, id: string) => {
  const parsed = JSON.parse(readFileSync(world.recordFile!, 'utf8')) as {
    workers: { id: string }[];
  };
  expect(parsed.workers.some((w) => w.id === id)).toBe(false);
});

Then('the host key for {string} is pinned', (world, id: string) => {
  expect(world.pinnedKeys.has(id)).toBe(true);
});

Then('the host key for {string} is unpinned', (world, id: string) => {
  expect(world.pinnedKeys.has(id)).toBe(false);
});

Then(
  'release verification was called on {string}',
  (world, provider: string) => {
    const fake = world.providers.get(provider as RentalProviderId);
    expect(fake?.verifyCalls ?? 0).toBeGreaterThan(0);
  }
);

When(
  'the operator extends {string} by {int} hours with apply',
  async (world, id: string, hours: number) => {
    world.lastError = undefined;
    try {
      world.extendResult = await extendRental(
        { id, additionalHours: hours, apply: true, yes: true },
        world.lifecycle()
      );
    } catch (error) {
      world.lastError = error instanceof Error ? error.message : String(error);
    }
  }
);

Then('the extension updated provider auto-termination', (world) => {
  expect(world.extendResult?.providerAutoTerminateUpdated).toBe(true);
});

When(
  'the operator tears down {string} with apply',
  async (world, id: string) => {
    world.lastError = undefined;
    try {
      world.teardownResult = await teardownRental(
        { id, apply: true, yes: true },
        world.lifecycle()
      );
    } catch (error) {
      world.lastError = error instanceof Error ? error.message : String(error);
    }
  }
);

Then('telemetry was preserved before teardown', (world) => {
  expect(world.telemetrySaved).toBe(true);
  expect(world.teardownResult?.telemetrySavedAt).toBeDefined();
});

Then('release verification succeeded for {string}', (world, id: string) => {
  expect(world.teardownResult?.lease.id).toBe(id);
  expect(world.teardownResult?.verification?.released).toBe(true);
  expect(world.teardownResult?.lease.billingVerifiedReleasedAt).toBeDefined();
});

When('the operator reconciles rentals with apply', async (world) => {
  world.lastError = undefined;
  world.reconcileResults = await reconcileRentals(
    { apply: true, yes: true },
    world.lifecycle()
  );
});

Then(
  'reconcile terminated {string} for reason {string}',
  (world, id: string, reason: string) => {
    const item = world.reconcileResults?.find((entry) => entry.id === id);
    expect(String(item?.reason)).toBe(reason);
    expect(item?.action).toBe('terminated');
    expect(item?.verification?.released).toBe(true);
  }
);

// ── Security & residency scenarios ─────────────────────────────────────────

When(
  'the Vault policy is rendered for an ephemeral GPU worker {string} with inference origin enabled',
  (world, id: string) => {
    world.vaultPolicyText = workerVaultPolicy(
      id,
      {
        addr: 'https://vault.example.org',
        mount: 'secret',
        project: 'fleet',
        config: 'shared',
      },
      'fleet/shared',
      {
        workers: [
          {
            id,
            os: 'linux',
            labels: { role: 'ephemeral-gpu' },
          },
        ],
        secrets: {
          provider: 'vault',
          address: 'https://vault.example.org',
          mount: 'secret',
          document: 'fleet/shared',
          locations: {
            'monitoring-account-password': {
              path: 'monitoring/acc',
              field: 'PW',
            },
            'monitoring-tunnel-token': {
              path: 'monitoring/tun',
              field: 'TOK',
            },
            'inference-origin-token': {
              path: 'inference/origins/{node}',
              field: 'ORIGIN_TOKEN',
            },
            'inference-tunnel-token': {
              path: 'inference/tunnels/{node}',
              field: 'TUNNEL_TOKEN',
            },
          },
        },
        services: {
          monitoring: {
            hubPort: 8443,
            publicUrl: 'https://status.example.org',
            managerAccount: 'admin@example.org',
            viewerAccount: 'viewer@example.org',
          },
          inference: {
            gateway: 'cloudflare-worker',
            catalog: {
              muse: {
                huggingface: {
                  repo: 'meta-models/Muse-Glimmer-1.5-30B-NVFP4',
                  revision: '10be8b0abc62ea899ac715f7d9ad29517b203604',
                  quantization: 'NVFP4',
                  weightsBytes: 17_401_429_896,
                },
              },
            },
            nodes: {
              [id]: {
                backend: 'cuda',
                reserveMiB: 2048,
                budgetMiB: 30000,
                models: [
                  {
                    model: 'muse',
                    engine: 'vllm',
                    device: 'CUDA0',
                    slots: 8,
                    context: 262144,
                    threads: 8,
                    memoryMiB: 28000,
                    tools: true,
                    state: 'serve',
                    idleSeconds: 600,
                  },
                ],
              },
            },
          },
        },
      }
    );
  }
);

Then('the Vault policy grants {string}', (world, path: string) => {
  expect(world.vaultPolicyText ?? '').toContain(`"secret/data/${path}"`);
});

Then('the Vault policy does not grant {string}', (world, path: string) => {
  expect(world.vaultPolicyText ?? '').not.toContain(`"secret/data/${path}"`);
});

When(
  'a fleet configuration names an ephemeral GPU worker as {string}',
  (world, field: string) => {
    world.lastError = undefined;
    const base = JSON.parse(
      readFileSync(join(process.cwd(), 'examples/fleet.json'), 'utf8')
    ) as Record<string, unknown>;
    const workers = [
      ...((base['workers'] as Record<string, unknown>[]) ?? []),
      {
        id: 'gpu-ephemeral-1',
        os: 'linux',
        network: {
          tailscaleName: 'gpu-ephemeral-1.example.ts.net',
          user: 'dev',
          sshPort: 22,
          t3Port: 3773,
        },
        labels: { role: 'ephemeral-gpu' },
      },
    ];
    try {
      parseDefinition({ ...base, workers, [field]: 'gpu-ephemeral-1' });
    } catch (error) {
      world.lastError = error instanceof Error ? error.message : String(error);
    }
  }
);

Then('the configuration is rejected with {string}', (world, text: string) => {
  expect(world.lastError ?? '').toContain(text);
});

When(
  'a CUDA inference placement is parsed for Muse Glimmer 1.5 NVFP4 with engine {string}, device {string} and memory {int} MiB',
  (world, engine: string, device: string, memoryMiB: number) => {
    world.lastError = undefined;
    try {
      parseInference(
        {
          gateway: 'cloudflare-worker',
          catalog: {
            muse: {
              huggingface: {
                repo: 'meta-models/Muse-Glimmer-1.5-30B-NVFP4',
                revision: '10be8b0abc62ea899ac715f7d9ad29517b203604',
                quantization: 'NVFP4',
                license: 'Apache-2.0',
                weightsBytes: 17_401_429_896,
                assistant: {
                  repo: 'meta-models/Muse-Glimmer-1.5-30B-NVFP4-assistant',
                  revision: '29586efd3008f8df8f0c6fd573ec283e3cd85e43',
                  method: 'dflash',
                  weightsBytes: 1_870_223_840,
                  numSpeculativeTokens: 15,
                },
              },
            },
          },
          nodes: {
            'gpu-rtx5090-1': {
              backend: 'cuda',
              reserveMiB: 2048,
              budgetMiB: 30000,
              models: [
                {
                  model: 'muse',
                  engine,
                  device,
                  slots: 8,
                  context: 262144,
                  threads: 8,
                  memoryMiB,
                  tools: true,
                  state: 'serve',
                  idleSeconds: 600,
                  kvCacheDtype: 'nvfp4_swa_fp8',
                  prefixCaching: true,
                  reasoningParser: 'muse',
                  toolCallParser: 'muse',
                  strictGpuResidency: true,
                },
              ],
            },
          },
        },
        new Set(['manager', 'gpu-rtx5090-1']),
        'manager'
      );
    } catch (error) {
      world.lastError = error instanceof Error ? error.message : String(error);
    }
  }
);

Then('the inference configuration is accepted', (world) => {
  expect(world.lastError).toBeUndefined();
});

Then(
  'the inference configuration fails with {string}',
  (world, text: string) => {
    expect(world.lastError ?? '').toContain(text);
  }
);

When(
  'a rental cloud-init seed is rendered for {string} expiring at {string}',
  async (world, id: string, expiresAt: string) => {
    world.seedText = await rentalCloudInit({
      worker: {
        id,
        os: 'linux',
        network: {
          tailscaleName: `${id}.example.ts.net`,
          user: 'dev',
          sshPort: 22,
          t3Port: 3773,
        },
      },
      managerKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAImanagerkeyfixture',
      authKey: 'tskey-auth-fixture1234567890',
      hostKey: {
        private:
          '-----BEGIN OPENSSH PRIVATE KEY-----\ntest\n-----END OPENSSH PRIVATE KEY-----\n',
        public: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIhostkeyfixture',
      },
      tailscale: {
        version: '1.82.0',
        keySha256: 'a'.repeat(64),
      },
      codename: 'noble',
      expiresAt,
    });
  }
);

Then('the seed contains {string}', (world, snippet: string) => {
  expect(world.seedText ?? '').toContain(snippet);
});

// ── Experiment report scenarios ────────────────────────────────────────────

Given(
  'a rental lease {string} on {string} running {string} with {int} GPU-hours and {float} USD spent',
  (
    world,
    id: string,
    hardware: string,
    model: string,
    hours: number,
    spend: number
  ) => {
    const lease: RentalLease = {
      id,
      provider: 'tensordock',
      providerInstanceId: 'td-1',
      offerId: 'td-us-1:5090',
      gpu: hardware === 'RTX 5090' ? 'rtx-5090' : 'rtx-pro-6000-workstation',
      hardwareName: hardware,
      region: 'US-East',
      virtualization: 'vm',
      tailnetName: `${id}.example.ts.net`,
      sshUser: 'dev',
      sshPort: 22,
      hostKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIhostkeyfixture',
      diskGiB: 100,
      hourlyRateUsd: 0.72,
      storageHourlyUsd: 0.014,
      maxBudgetUsd: 60,
      createdAt: '2026-12-22T00:00:00Z',
      expiresAt: '2026-12-24T00:00:00Z',
      actualSpendUsd: spend,
      projectedTotalUsd: spend,
      status: 'active',
      model,
      engine: 'vllm',
      volumeIds: [],
      ipIds: [],
      supportsProviderAutoTerminate: false,
    };
    world.evidence = {
      lease,
      generatedAt: '2026-12-24T12:00:00Z',
      gpuHoursElapsed: hours,
      production: {
        inputTokensPerSecond: 4500,
        outputTokensPerSecond: 190,
        aggregateThroughputTokensPerSecond: 620,
        perAgentThroughputTokensPerSecond: 155,
        ttftMedianSeconds: 0.8,
        ttftP95Seconds: 3.1,
        interTokenMedianMs: 5.2,
        interTokenP95Ms: 8.4,
        endToEndLatencyP95Seconds: 18.5,
        queueDepthMax: 2,
        queueWaitP95Seconds: 0.9,
        maxConcurrentRequests: 6,
        maxConcurrentSessions: 4,
        promptProcessingTokensPerSecond: 9200,
        prefixCacheHitRate: 0.82,
        kvCacheUtilizationMax: 0.58,
        kvCacheEvictions: 0,
        contextLengths: { p50: 42000, p95: 128000, max: 210000 },
        gpuTelemetry: {
          utilizationPercent: 86,
          vramTotalGiB: 31.8,
          vramUsedGiB: 28.4,
          vramWeightsGiB: 17.95,
          vramKvCacheGiB: 8.2,
          powerWatts: 485,
          temperatureC: 72,
          hostSwapMiB: 0,
          strictGpuResidentVerified: true,
        },
        requestFailures: 0,
        oomErrors: 0,
        totalRequests: 420,
      },
      engineering: {
        tasksAttempted: 0,
        completedIndependently: 0,
        completedAfterRetries: 0,
        requiredCloudAssistance: 0,
        incorrectOrIncomplete: 0,
        introducedRegressions: 0,
        failedSpecifications: 0,
        ciPassRate: 0.9,
        toolCallSuccessRate: 0.96,
        totalRetries: 3,
        cloudEscalationRate: 0.1,
        cloudComparisonBaselineSuccessRate: 0.92,
      },
      benchmarks: [],
      evaluations: [],
    };
  }
);

Given(
  'measured benchmark sweeps achieving {float} tok\\/s at concurrency {int} and {float} tok\\/s cold prefill at {int} context',
  (
    world,
    decode: number,
    concurrency: number,
    prefill: number,
    context: number
  ) => {
    world.evidence!.benchmarks.push({
      hardware: world.evidence!.lease.hardwareName,
      model: 'Muse-Glimmer-1.5-30B',
      precision: 'NVFP4',
      cache: 'NVFP4',
      concurrency,
      promptTokens: context,
      outputTokensPerSecond: decode,
      decodeTokensPerSecond: decode,
      promptTokensPerSecond: prefill,
      rules: 'verified',
      source: 'homelab workload, sweep',
    });
  }
);

Given(
  'production inference telemetry reporting {int} OOM errors and {int}% max KV-cache utilization',
  (world, ooms: number, kvPct: number) => {
    world.evidence!.production.oomErrors = ooms;
    world.evidence!.production.kvCacheUtilizationMax = kvPct / 100;
    world.evidence!.production.kvCacheEvictions = 24;
  }
);

Given(
  'engineering evaluation outcomes of {int} independent, {int} after retries, {int} escalated, {int} incomplete, {int} regression(s) out of {int} tasks',
  (
    world,
    independent: number,
    retries: number,
    escalated: number,
    incomplete: number,
    regressions: number,
    total: number
  ) => {
    world.evidence!.engineering = {
      ...world.evidence!.engineering,
      tasksAttempted: total,
      completedIndependently: independent,
      completedAfterRetries: retries,
      requiredCloudAssistance: escalated,
      incorrectOrIncomplete: incomplete,
      introducedRegressions: regressions,
      cloudEscalationRate: escalated / total,
    };
  }
);

When('the hardware purchasing decision report is generated', (world) => {
  world.decisionReport = buildExperimentDecisionReport(
    world.evidence!,
    loadAssumptions([])
  );
  world.decisionMarkdown = renderExperimentMarkdown(world.decisionReport);
});

Then(
  'the overall published achievement band is {string}',
  (world, band: string) => {
    expect(String(world.decisionReport?.overallPublishedAchievementBand)).toBe(
      band
    );
  }
);

Then(
  'all {int} purchasing decision questions are answered',
  (world, count: number) => {
    expect(world.decisionReport?.questions.length).toBe(count);
    for (const q of world.decisionReport!.questions) {
      expect(q.answer.length).toBeGreaterThan(10);
      expect(q.basis.length).toBeGreaterThan(0);
    }
  }
);

Then('the recommendation option is {string}', (world, option: string) => {
  expect(String(world.decisionReport?.recommendation.option)).toBe(option);
});

Then(
  'the primary bottleneck category is {string}',
  (world, category: string) => {
    expect(String(world.decisionReport?.primaryBottleneck.category)).toBe(
      category
    );
  }
);

Then(
  'the markdown report distinguishes inference performance from engineering effectiveness',
  (world) => {
    expect(world.decisionMarkdown ?? '').toContain('### Inference Performance');
    expect(world.decisionMarkdown ?? '').toContain(
      '### Engineering Effectiveness'
    );
  }
);

Then(
  'the markdown report warns against linear multi-GPU extrapolation',
  (world) => {
    expect(world.decisionMarkdown ?? '').toContain(
      'Multi-GPU scaling is NOT extrapolated linearly'
    );
  }
);

// ── Provider HTTP adapter scenarios ────────────────────────────────────────

When(
  'the RunPod adapter creates, extends and terminates an RTX 5090 pod expiring at {string}',
  async (world, expiresAt: string) => {
    let podAlive = false;
    let createStopAt: string | undefined;
    let extendStopAt: string | undefined;
    const provider = new RunPodProvider('test-key', async (url, init) => {
      const method = init?.method ?? 'GET';
      if (url.endsWith('/gpu-types') && method === 'GET')
        return Response.json([
          {
            id: 'NVIDIA GeForce RTX 5090',
            memoryInGb: 32,
            secureCloud: true,
            securePrice: 1.39,
            regions: ['US-TX-1'],
          },
        ]);
      if (url.endsWith('/pods') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { stopAt?: string };
        createStopAt = body.stopAt;
        podAlive = true;
        return Response.json({
          id: 'rp-pod-1',
          desiredStatus: 'RUNNING',
          stopAt: body.stopAt,
        });
      }
      if (url.endsWith('/pods/rp-pod-1') && method === 'PATCH') {
        const body = JSON.parse(String(init?.body)) as { stopAt?: string };
        extendStopAt = body.stopAt;
        return Response.json({ id: 'rp-pod-1', stopAt: body.stopAt });
      }
      if (url.endsWith('/pods/rp-pod-1') && method === 'DELETE') {
        podAlive = false;
        return new Response(null, { status: 204 });
      }
      if (url.endsWith('/pods/rp-pod-1') && method === 'GET') {
        return podAlive
          ? Response.json({ id: 'rp-pod-1', desiredStatus: 'RUNNING' })
          : new Response(null, { status: 404 });
      }
      return new Response(null, { status: 404 });
    });
    const offers = await provider.searchOffers({
      gpu: 'rtx-5090',
      diskGiB: 100,
    });
    const created = await provider.createInstance({
      id: 'gpu-rp-test',
      offer: offers[0]!,
      diskGiB: 100,
      expiresAt,
      userData: '#cloud-config',
      sshPublicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItest',
    });
    const ext = await provider.extendInstance(
      created.instanceId,
      '2026-12-27T12:00:00.000Z'
    );
    await provider.terminateInstance(created.instanceId);
    const verified = await provider.verifyReleased(created.instanceId);
    world.adapterResult = {
      createStopAt,
      extendStopAt,
      extOk: ext.providerAutoTerminateUpdated,
      released: verified.released,
    };
  }
);

Then(
  'the RunPod adapter sent {string} on create and extend',
  (world, _field: string) => {
    expect(world.adapterResult?.['createStopAt']).toBe(
      '2026-12-26T12:00:00.000Z'
    );
    expect(world.adapterResult?.['extendStopAt']).toBe(
      '2026-12-27T12:00:00.000Z'
    );
    expect(world.adapterResult?.['extOk']).toBe(true);
  }
);

Then(
  'the RunPod adapter verified the pod and volumes were released',
  (world) => {
    expect(world.adapterResult?.['released']).toBe(true);
  }
);

When(
  'the Vast.ai adapter searches mixed on-demand and bid RTX 5090 offers and tears down a rented contract',
  async (world) => {
    let alive = true;
    let deleted = false;
    const provider = new VastProvider('test-key', async (url, init) => {
      const method = init?.method ?? 'GET';
      if (url.includes('/bundles/') && method === 'GET')
        return Response.json({
          offers: [
            {
              id: 101,
              gpu_name: 'RTX 5090',
              verified: true,
              rentable: true,
              is_bid: false,
              dph_base: 0.62,
              storage_cost: 0.15,
              geolocation: 'US',
              gpu_ram: 32768,
              reliability2: 0.99,
            },
            {
              id: 102,
              gpu_name: 'RTX 5090',
              verified: true,
              rentable: true,
              is_bid: true,
              dph_base: 0.35,
              geolocation: 'US',
            },
          ],
        });
      if (url.endsWith('/instances/999/') && method === 'DELETE') {
        alive = false;
        deleted = true;
        return Response.json({ success: true });
      }
      if (url.endsWith('/instances/999/') && method === 'GET')
        return alive
          ? Response.json({ instances: { actual_status: 'running' } })
          : new Response(null, { status: 404 });
      return new Response(null, { status: 404 });
    });
    const offers = await provider.searchOffers({
      gpu: 'rtx-5090',
      diskGiB: 100,
    });
    await provider.terminateInstance('999');
    const verified = await provider.verifyReleased('999');
    world.adapterResult = {
      count: offers.length,
      deleted,
      released: verified.released,
    };
  }
);

Then(
  'the Vast.ai adapter returned only {int} dedicated non-preemptible offer',
  (world, count: number) => {
    expect(world.adapterResult?.['count']).toBe(count);
  }
);

Then(
  'the Vast.ai adapter called DELETE on the contract and verified release',
  (world) => {
    expect(world.adapterResult?.['deleted']).toBe(true);
    expect(world.adapterResult?.['released']).toBe(true);
  }
);

When(
  'the TensorDock adapter searches RTX 5090 locations, provisions a KVM VM and tears it down',
  async (world) => {
    let alive = false;
    let hasCloudInit = false;
    const provider = new TensorDockProvider('test-key', async (url, init) => {
      const method = init?.method ?? 'GET';
      if (url.endsWith('/locations') && method === 'GET')
        return Response.json({
          data: [
            {
              id: 'loc-us-1',
              attributes: {
                region: 'US-East',
                uptime: 0.995,
                gpus: [
                  {
                    v0Name: 'geforcertx5090-pcie-32gb',
                    displayName: 'RTX 5090',
                    vramGb: 32,
                    availableCount: 2,
                    price_per_hr: 0.72,
                  },
                ],
              },
            },
          ],
        });
      if (url.endsWith('/instances') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as {
          data?: { attributes?: { cloud_init?: unknown } };
        };
        hasCloudInit = Boolean(body.data?.attributes?.cloud_init);
        alive = true;
        return Response.json({
          data: { id: 'td-vm-1', attributes: { status: 'running' } },
        });
      }
      if (url.endsWith('/instances/td-vm-1') && method === 'DELETE') {
        alive = false;
        return new Response(null, { status: 204 });
      }
      if (url.endsWith('/instances/td-vm-1') && method === 'GET')
        return alive
          ? Response.json({
              data: { id: 'td-vm-1', attributes: { status: 'running' } },
            })
          : new Response(null, { status: 404 });
      return new Response(null, { status: 404 });
    });
    const offers = await provider.searchOffers({
      gpu: 'rtx-5090',
      diskGiB: 100,
    });
    const created = await provider.createInstance({
      id: 'gpu-td-test',
      offer: offers[0]!,
      diskGiB: 100,
      expiresAt: '2026-12-26T12:00:00.000Z',
      userData: '#cloud-config',
      sshPublicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItest',
    });
    await provider.terminateInstance(created.instanceId);
    const verified = await provider.verifyReleased(created.instanceId);
    world.adapterResult = {
      count: offers.length,
      vm: offers[0]?.virtualization === 'vm',
      hasCloudInit,
      released: verified.released,
    };
  }
);

Then(
  'the TensorDock adapter returned {int} KVM VM offer',
  (world, count: number) => {
    expect(world.adapterResult?.['count']).toBe(count);
    expect(world.adapterResult?.['vm']).toBe(true);
  }
);

Then(
  'the TensorDock adapter sent {string} on create and verified release',
  (world, _field: string) => {
    expect(world.adapterResult?.['hasCloudInit']).toBe(true);
    expect(world.adapterResult?.['released']).toBe(true);
  }
);
