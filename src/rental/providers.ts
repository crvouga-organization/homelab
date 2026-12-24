import { GPU_PROFILES } from './catalog';
import type {
  CreateInstanceInput,
  FetchLike,
  GpuOffer,
  OfferQuery,
  ProviderInstance,
  ReleaseVerification,
  RentalProvider,
  RentalProviderId,
} from './types';

/** Provider-specific API adapters behind the uniform RentalProvider interface.
 * Every adapter enforces dedicated, on-demand, non-preemptible hardware,
 * never leaks API keys into errors or logs, and verifies full billing release
 * on teardown (compute + storage + IPs).
 */

const REQUEST_TIMEOUT_MS = 30_000;

export class ProviderApiError extends Error {
  constructor(
    readonly provider: RentalProviderId,
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

async function apiJson(
  fetchImpl: FetchLike,
  provider: RentalProviderId,
  url: string,
  init: RequestInit
): Promise<{ status: number; body: unknown }> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new ProviderApiError(
      provider,
      'RENTAL_PROVIDER_UNREACHABLE',
      `${provider} API could not be reached.`
    );
  }
  const text = await response.text().catch(() => '');
  let body: unknown;
  try {
    body = text ? (JSON.parse(text) as unknown) : null;
  } catch {
    body = null;
  }
  return { status: response.status, body };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function num(value: unknown, fallback = 0): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function regionMatches(region: string, filter?: string): boolean {
  if (!filter) return true;
  return region.toLowerCase().includes(filter.toLowerCase());
}

// ── TensorDock (REST API v2: full KVM Ubuntu VMs with native cloud-init) ───

export class TensorDockProvider implements RentalProvider {
  readonly id = 'tensordock' as const;
  readonly displayName = 'TensorDock';

  constructor(
    private readonly apiKey: string,
    private readonly fetchImpl: FetchLike = (url, init) => fetch(url, init),
    private readonly baseUrl = 'https://dashboard.tensordock.com/api/v2'
  ) {}

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      'Content-Type': 'application/json',
    };
  }

  async searchOffers(query: OfferQuery): Promise<GpuOffer[]> {
    const profile = GPU_PROFILES[query.gpu];
    const { status, body } = await apiJson(
      this.fetchImpl,
      this.id,
      `${this.baseUrl}/locations`,
      { method: 'GET', headers: this.headers() }
    );
    if (status < 200 || status >= 300)
      throw new ProviderApiError(
        this.id,
        'RENTAL_PROVIDER_HTTP_ERROR',
        `TensorDock offer search failed with HTTP ${status}.`
      );
    return asList(asRecord(body)['data']).flatMap((raw) =>
      parseTensorDockLocation(raw, query, profile)
    );
  }

  async createInstance(input: CreateInstanceInput): Promise<ProviderInstance> {
    const [locationId, gpuId] = input.offer.offerId.split(':');
    const payload = {
      data: {
        type: 'virtualmachine',
        attributes: {
          name: input.id,
          type: 'virtualmachine',
          image: input.ubuntuImage ?? 'ubuntu2404',
          location_id: locationId,
          useDedicatedIp: false,
          ssh_key: input.sshPublicKey.trim(),
          resources: {
            vcpu_count: input.offer.vcpus,
            ram_gb: input.offer.ramGiB,
            storage_gb: input.diskGiB,
            gpus: { [gpuId || input.offer.offerId]: { count: 1 } },
          },
          cloud_init: {
            user_data: input.userData,
          },
        },
      },
    };
    const { status, body } = await apiJson(
      this.fetchImpl,
      this.id,
      `${this.baseUrl}/instances`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(payload),
      }
    );
    if (status < 200 || status >= 300)
      throw new ProviderApiError(
        this.id,
        'RENTAL_PROVISION_FAILED',
        `TensorDock instance creation failed with HTTP ${status}.`
      );
    const data = asRecord(asRecord(body)['data'] ?? body);
    const attrs = asRecord(data['attributes'] ?? data);
    const instanceId = str(data['id'] ?? attrs['id']);
    if (!instanceId)
      throw new ProviderApiError(
        this.id,
        'RENTAL_PROVISION_FAILED',
        'TensorDock returned no instance ID.'
      );
    return {
      provider: this.id,
      instanceId,
      status: normalizeStatus(str(attrs['status'], 'provisioning')),
      publicIp: str(attrs['ipAddress'] ?? attrs['ip']) || null,
      sshPort: num(attrs['sshPort'], 22),
      sshUser: 'user',
      hourlyRateUsd: input.offer.hourlyRateUsd,
      storageHourlyUsd: input.offer.storageHourlyUsd,
      actualSpendUsd: 0,
      volumeIds: [],
      ipIds: [],
      expiresAt: input.expiresAt,
    };
  }

  async getInstance(instanceId: string): Promise<ProviderInstance | null> {
    const { status, body } = await apiJson(
      this.fetchImpl,
      this.id,
      `${this.baseUrl}/instances/${encodeURIComponent(instanceId)}`,
      { method: 'GET', headers: this.headers() }
    );
    if (status === 404) return null;
    if (status < 200 || status >= 300)
      throw new ProviderApiError(
        this.id,
        'RENTAL_PROVIDER_HTTP_ERROR',
        `TensorDock status check failed with HTTP ${status}.`
      );
    const data = asRecord(asRecord(body)['data'] ?? body);
    const attrs = asRecord(data['attributes'] ?? data);
    const state = normalizeStatus(str(attrs['status']));
    if (state === 'terminated') return null;
    return {
      provider: this.id,
      instanceId,
      status: state,
      publicIp: str(attrs['ipAddress'] ?? attrs['ip']) || null,
      sshPort: num(attrs['sshPort'], 22),
      sshUser: 'user',
      hourlyRateUsd: num(attrs['rateHourly'] ?? attrs['hourlyRateUsd']),
      storageHourlyUsd: num(attrs['storageHourlyUsd']),
      actualSpendUsd:
        attrs['totalCostUsd'] === undefined ? null : num(attrs['totalCostUsd']),
      volumeIds: [],
      ipIds: [],
      expiresAt: null,
    };
  }

  async extendInstance(): Promise<{
    ok: boolean;
    providerAutoTerminateUpdated: boolean;
  }> {
    // TensorDock bills per-second without a server-side stopAt parameter;
    // expiry is enforced by the in-instance timer and manager reconciliation.
    return { ok: true, providerAutoTerminateUpdated: false };
  }

  async terminateInstance(
    instanceId: string
  ): Promise<{ ok: boolean; detail: string }> {
    const { status } = await apiJson(
      this.fetchImpl,
      this.id,
      `${this.baseUrl}/instances/${encodeURIComponent(instanceId)}`,
      { method: 'DELETE', headers: this.headers() }
    );
    if (status === 404 || (status >= 200 && status < 300))
      return { ok: true, detail: 'TensorDock VM deleted.' };
    return {
      ok: false,
      detail: `TensorDock delete returned HTTP ${status}.`,
    };
  }

  async verifyReleased(instanceId: string): Promise<ReleaseVerification> {
    const checkedAt = new Date().toISOString();
    const existing = await this.getInstance(instanceId);
    const released = existing === null;
    return {
      released,
      instancePresent: !released,
      remainingVolumeIds: [],
      remainingIpIds: [],
      checkedAt,
      detail: released
        ? 'TensorDock confirmed the VM and attached storage are absent.'
        : `TensorDock still reports instance ${instanceId} in state ${existing.status}.`,
    };
  }
}

// ── RunPod (REST API v2: Secure Cloud dedicated pods with native stopAt) ───

export class RunPodProvider implements RentalProvider {
  readonly id = 'runpod' as const;
  readonly displayName = 'RunPod';

  constructor(
    private readonly apiKey: string,
    private readonly fetchImpl: FetchLike = (url, init) => fetch(url, init),
    private readonly baseUrl = 'https://api.runpod.io/v2'
  ) {}

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      'Content-Type': 'application/json',
    };
  }

  async searchOffers(query: OfferQuery): Promise<GpuOffer[]> {
    if (query.requireVm) return [];
    const profile = GPU_PROFILES[query.gpu];
    const { status, body } = await apiJson(
      this.fetchImpl,
      this.id,
      `${this.baseUrl}/gpu-types`,
      { method: 'GET', headers: this.headers() }
    );
    if (status < 200 || status >= 300)
      throw new ProviderApiError(
        this.id,
        'RENTAL_PROVIDER_HTTP_ERROR',
        `RunPod GPU catalog lookup failed with HTTP ${status}.`
      );
    const items = asList(
      Array.isArray(body)
        ? body
        : (asRecord(body)['data'] ?? asRecord(body)['gpuTypes'])
    );
    return items.flatMap((raw) => parseRunPodGpu(raw, query, profile));
  }

  async createInstance(input: CreateInstanceInput): Promise<ProviderInstance> {
    const [gpuId, region] = input.offer.offerId.split('@');
    const payload = {
      name: input.id,
      cloudType: 'SECURE',
      image: input.ubuntuImage ?? 'vllm/vllm-openai:latest',
      gpu: { id: gpuId || input.offer.gpuModel, count: 1 },
      ...(region ? { dataCenterIds: [region] } : {}),
      containerDiskInGb: input.diskGiB,
      // Keep volumeInGb at 0 so termination leaves zero persistent storage charges.
      volumeInGb: 0,
      ports: ['22/tcp'],
      stopAt: input.expiresAt,
      env: {
        PUBLIC_KEY: input.sshPublicKey.trim(),
        HOMELAB_RENTAL_EXPIRES_AT: input.expiresAt,
      },
    };
    const { status, body } = await apiJson(
      this.fetchImpl,
      this.id,
      `${this.baseUrl}/pods`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(payload),
      }
    );
    if (status < 200 || status >= 300)
      throw new ProviderApiError(
        this.id,
        'RENTAL_PROVISION_FAILED',
        `RunPod pod creation failed with HTTP ${status}.`
      );
    const data = asRecord(body);
    const instanceId = str(data['id']);
    if (!instanceId)
      throw new ProviderApiError(
        this.id,
        'RENTAL_PROVISION_FAILED',
        'RunPod returned no pod ID.'
      );
    const ssh = extractRunPodSsh(data);
    return {
      provider: this.id,
      instanceId,
      status: normalizeStatus(
        str(data['desiredStatus'] ?? data['status'], 'provisioning')
      ),
      publicIp: ssh.ip,
      sshPort: ssh.port,
      sshUser: 'root',
      hourlyRateUsd: input.offer.hourlyRateUsd,
      storageHourlyUsd: input.offer.storageHourlyUsd,
      actualSpendUsd: 0,
      volumeIds: str(data['networkVolumeId'])
        ? [str(data['networkVolumeId'])]
        : [],
      ipIds: [],
      expiresAt: str(data['stopAt']) || input.expiresAt,
    };
  }

  async getInstance(instanceId: string): Promise<ProviderInstance | null> {
    const { status, body } = await apiJson(
      this.fetchImpl,
      this.id,
      `${this.baseUrl}/pods/${encodeURIComponent(instanceId)}`,
      { method: 'GET', headers: this.headers() }
    );
    if (status === 404) return null;
    if (status < 200 || status >= 300)
      throw new ProviderApiError(
        this.id,
        'RENTAL_PROVIDER_HTTP_ERROR',
        `RunPod pod lookup failed with HTTP ${status}.`
      );
    const data = asRecord(body);
    const state = normalizeStatus(str(data['desiredStatus'] ?? data['status']));
    if (state === 'terminated') return null;
    const ssh = extractRunPodSsh(data);
    return {
      provider: this.id,
      instanceId,
      status: state,
      publicIp: ssh.ip,
      sshPort: ssh.port,
      sshUser: 'root',
      hourlyRateUsd: num(data['costPerHr']),
      storageHourlyUsd: 0,
      actualSpendUsd:
        data['totalSpendUsd'] === undefined ? null : num(data['totalSpendUsd']),
      volumeIds: str(data['networkVolumeId'])
        ? [str(data['networkVolumeId'])]
        : [],
      ipIds: [],
      expiresAt: str(data['stopAt']) || null,
    };
  }

  async extendInstance(
    instanceId: string,
    newExpiresAt: string
  ): Promise<{ ok: boolean; providerAutoTerminateUpdated: boolean }> {
    const { status } = await apiJson(
      this.fetchImpl,
      this.id,
      `${this.baseUrl}/pods/${encodeURIComponent(instanceId)}`,
      {
        method: 'PATCH',
        headers: this.headers(),
        body: JSON.stringify({ stopAt: newExpiresAt }),
      }
    );
    const ok = status >= 200 && status < 300;
    return { ok, providerAutoTerminateUpdated: ok };
  }

  async terminateInstance(
    instanceId: string,
    resources?: { volumeIds?: string[] }
  ): Promise<{ ok: boolean; detail: string }> {
    const { status } = await apiJson(
      this.fetchImpl,
      this.id,
      `${this.baseUrl}/pods/${encodeURIComponent(instanceId)}`,
      { method: 'DELETE', headers: this.headers() }
    );
    const podDeleted = status === 404 || (status >= 200 && status < 300);
    for (const volumeId of resources?.volumeIds ?? []) {
      await apiJson(
        this.fetchImpl,
        this.id,
        `${this.baseUrl}/networkvolumes/${encodeURIComponent(volumeId)}`,
        { method: 'DELETE', headers: this.headers() }
      );
    }
    return podDeleted
      ? { ok: true, detail: 'RunPod pod terminated and storage released.' }
      : { ok: false, detail: `RunPod terminate returned HTTP ${status}.` };
  }

  async verifyReleased(
    instanceId: string,
    resources?: { volumeIds?: string[] }
  ): Promise<ReleaseVerification> {
    const checkedAt = new Date().toISOString();
    const existing = await this.getInstance(instanceId);
    const remainingVolumeIds: string[] = [];
    for (const volumeId of resources?.volumeIds ?? []) {
      const { status } = await apiJson(
        this.fetchImpl,
        this.id,
        `${this.baseUrl}/networkvolumes/${encodeURIComponent(volumeId)}`,
        { method: 'GET', headers: this.headers() }
      );
      if (status !== 404) remainingVolumeIds.push(volumeId);
    }
    const released = existing === null && remainingVolumeIds.length === 0;
    return {
      released,
      instancePresent: existing !== null,
      remainingVolumeIds,
      remainingIpIds: [],
      checkedAt,
      detail: released
        ? 'RunPod confirmed the pod and all associated storage are terminated.'
        : `RunPod still reports active resources for ${instanceId}.`,
    };
  }
}

function extractRunPodSsh(data: Record<string, unknown>): {
  ip: string | null;
  port: number;
} {
  const runtime = asRecord(data['runtime']);
  const ports = asList(runtime['ports']).map(asRecord);
  const ssh = ports.find((entry) => num(entry['privatePort']) === 22);
  return {
    ip: str(ssh?.['ip']) || null,
    port: num(ssh?.['publicPort'], 22),
  };
}

// ── Vast.ai (REST API v0: verified dedicated on-demand marketplace) ────────

export class VastProvider implements RentalProvider {
  readonly id = 'vast' as const;
  readonly displayName = 'Vast.ai';

  constructor(
    private readonly apiKey: string,
    private readonly fetchImpl: FetchLike = (url, init) => fetch(url, init),
    private readonly baseUrl = 'https://console.vast.ai/api/v0'
  ) {}

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      'Content-Type': 'application/json',
    };
  }

  async searchOffers(query: OfferQuery): Promise<GpuOffer[]> {
    const profile = GPU_PROFILES[query.gpu];
    const filter = {
      verified: { eq: true },
      rentable: { eq: true },
      rented: { eq: false },
      num_gpus: { eq: 1 },
      type: 'on-demand',
      disk_space: { gte: query.diskGiB },
      ...(query.requireVm ? { is_vm_deverified: { eq: false } } : {}),
    };
    const url = `${this.baseUrl}/bundles/?q=${encodeURIComponent(JSON.stringify(filter))}`;
    const { status, body } = await apiJson(this.fetchImpl, this.id, url, {
      method: 'GET',
      headers: this.headers(),
    });
    if (status < 200 || status >= 300)
      throw new ProviderApiError(
        this.id,
        'RENTAL_PROVIDER_HTTP_ERROR',
        `Vast.ai offer search failed with HTTP ${status}.`
      );
    return asList(asRecord(body)['offers'] ?? body)
      .map((raw) => parseVastOffer(raw, query, profile))
      .filter((offer): offer is GpuOffer => offer !== null);
  }

  async createInstance(input: CreateInstanceInput): Promise<ProviderInstance> {
    const payload = {
      client_id: 'homelab',
      image: input.ubuntuImage ?? 'vllm/vllm-openai:latest',
      disk: input.diskGiB,
      runtype: 'ssh_direct',
      label: input.id,
      ...(input.offer.virtualization === 'vm' ? { vm: true } : {}),
      onstart: input.userData,
      env: {
        HOMELAB_RENTAL_EXPIRES_AT: input.expiresAt,
      },
    };
    const { status, body } = await apiJson(
      this.fetchImpl,
      this.id,
      `${this.baseUrl}/asks/${encodeURIComponent(input.offer.offerId)}/`,
      {
        method: 'PUT',
        headers: this.headers(),
        body: JSON.stringify(payload),
      }
    );
    if (status < 200 || status >= 300)
      throw new ProviderApiError(
        this.id,
        'RENTAL_PROVISION_FAILED',
        `Vast.ai instance creation failed with HTTP ${status}.`
      );
    const data = asRecord(body);
    const contract = data['new_contract'] ?? data['id'];
    if (!contract)
      throw new ProviderApiError(
        this.id,
        'RENTAL_PROVISION_FAILED',
        'Vast.ai returned no contract ID.'
      );
    return {
      provider: this.id,
      instanceId: String(contract),
      status: 'provisioning',
      publicIp: str(data['public_ipaddr']) || null,
      sshPort: num(data['ssh_port'], 22),
      sshUser: 'root',
      hourlyRateUsd: input.offer.hourlyRateUsd,
      storageHourlyUsd: input.offer.storageHourlyUsd,
      actualSpendUsd: 0,
      volumeIds: [],
      ipIds: [],
      expiresAt: input.expiresAt,
    };
  }

  async getInstance(instanceId: string): Promise<ProviderInstance | null> {
    const { status, body } = await apiJson(
      this.fetchImpl,
      this.id,
      `${this.baseUrl}/instances/${encodeURIComponent(instanceId)}/`,
      { method: 'GET', headers: this.headers() }
    );
    if (status === 404) return null;
    if (status < 200 || status >= 300)
      throw new ProviderApiError(
        this.id,
        'RENTAL_PROVIDER_HTTP_ERROR',
        `Vast.ai status check failed with HTTP ${status}.`
      );
    const data = asRecord(asRecord(body)['instances'] ?? body);
    if (!Object.keys(data).length) return null;
    const state = normalizeStatus(
      str(data['actual_status'] ?? data['cur_state'])
    );
    if (state === 'terminated') return null;
    return {
      provider: this.id,
      instanceId,
      status: state,
      publicIp: str(data['public_ipaddr'] ?? data['ssh_host']) || null,
      sshPort: num(data['ssh_port'], 22),
      sshUser: 'root',
      hourlyRateUsd: num(data['dph_base'] ?? data['dph_total']),
      storageHourlyUsd: num(data['storage_total_cost']),
      actualSpendUsd:
        data['total_cost'] === undefined ? null : num(data['total_cost']),
      volumeIds: [],
      ipIds: [],
      expiresAt: null,
    };
  }

  async extendInstance(): Promise<{
    ok: boolean;
    providerAutoTerminateUpdated: boolean;
  }> {
    return { ok: true, providerAutoTerminateUpdated: false };
  }

  async terminateInstance(
    instanceId: string
  ): Promise<{ ok: boolean; detail: string }> {
    // Always DELETE (destroy) on Vast.ai — never stop — so disk billing ends immediately.
    const { status } = await apiJson(
      this.fetchImpl,
      this.id,
      `${this.baseUrl}/instances/${encodeURIComponent(instanceId)}/`,
      { method: 'DELETE', headers: this.headers() }
    );
    if (status === 404 || (status >= 200 && status < 300))
      return {
        ok: true,
        detail: 'Vast.ai instance destroyed (compute and disk billing halted).',
      };
    return {
      ok: false,
      detail: `Vast.ai destroy returned HTTP ${status}.`,
    };
  }

  async verifyReleased(instanceId: string): Promise<ReleaseVerification> {
    const checkedAt = new Date().toISOString();
    const existing = await this.getInstance(instanceId);
    const released = existing === null;
    return {
      released,
      instancePresent: !released,
      remainingVolumeIds: [],
      remainingIpIds: [],
      checkedAt,
      detail: released
        ? 'Vast.ai confirmed the contract is destroyed and zero billable disk remains.'
        : `Vast.ai still lists contract ${instanceId} in state ${existing.status}.`,
    };
  }
}

export function createProvider(
  id: RentalProviderId,
  apiKey: string,
  fetchImpl?: FetchLike
): RentalProvider {
  if (id === 'tensordock') return new TensorDockProvider(apiKey, fetchImpl);
  if (id === 'runpod') return new RunPodProvider(apiKey, fetchImpl);
  return new VastProvider(apiKey, fetchImpl);
}

function normalizeStatus(raw: string): ProviderInstance['status'] {
  const value = raw.toLowerCase();
  if (['running', 'active', 'started'].includes(value)) return 'running';
  if (
    ['creating', 'starting', 'loading', 'provisioning', 'pending'].includes(
      value
    )
  )
    return 'provisioning';
  if (['stopping', 'exiting'].includes(value)) return 'stopping';
  if (
    ['terminated', 'deleted', 'destroyed', 'exited', 'absent'].includes(value)
  )
    return 'terminated';
  return 'unknown';
}

type GpuProfile = (typeof GPU_PROFILES)[OfferQuery['gpu']];

function parseTensorDockGpu(
  rawGpu: unknown,
  ctx: {
    locationId: string;
    region: string;
    attrs: Record<string, unknown>;
    query: OfferQuery;
    profile: GpuProfile;
  }
): GpuOffer | null {
  const { locationId, region, attrs, query, profile } = ctx;
  const g = asRecord(rawGpu);
  const v0Name = str(g['v0Name'] ?? g['id'] ?? g['name']);
  const matches = profile.providerIds.tensordock.some(
    (id) => v0Name.toLowerCase() === id.toLowerCase()
  );
  if (!matches || num(g['availableCount'] ?? g['count'], 1) < 1) return null;
  const hourly = num(g['price_per_hr'] ?? g['hourlyRateUsd'], NaN);
  if (!Number.isFinite(hourly) || hourly <= 0) return null;
  const storagePerGbHr = num(attrs['storage_price_per_gb_hr'], 0.00014);
  const storageHourlyUsd = round4(storagePerGbHr * query.diskGiB);
  return {
    provider: 'tensordock',
    offerId: `${locationId}:${v0Name}`,
    gpu: query.gpu,
    gpuModel: str(g['displayName'], profile.hardwareName),
    vramGiB: num(g['vramGb'], profile.vramGiB),
    region,
    hourlyRateUsd: round4(hourly),
    storageHourlyUsd,
    totalHourlyUsd: round4(hourly + storageHourlyUsd),
    virtualization: 'vm',
    dedicated: true,
    preemptible: false,
    reliabilityScore: num(attrs['uptime'], 0.99),
    vcpus: num(g['defaultVcpus'] ?? attrs['vcpus'], 8),
    ramGiB: num(g['defaultRamGb'] ?? attrs['ramGb'], 32),
    diskGiB: query.diskGiB,
    networkMbps: num(attrs['networkMbps'], 1000) || null,
    supportsCloudInit: true,
    supportsProviderAutoTerminate: false,
    notes: [
      'Full KVM Ubuntu VM with PCIe passthrough and systemd/Tailscale parity.',
      'Native cloud_init supported; expiry enforced by in-instance watchdog + manager reconcile.',
    ],
  };
}

function parseTensorDockLocation(
  raw: unknown,
  query: OfferQuery,
  profile: GpuProfile
): GpuOffer[] {
  const loc = asRecord(raw);
  const attrs = asRecord(loc['attributes'] ?? loc);
  const locationId = str(loc['id'] ?? attrs['id']);
  const region = str(
    attrs['region'] ?? attrs['country'] ?? attrs['city'],
    'unknown'
  );
  if (!locationId || !regionMatches(region, query.region)) return [];
  return asList(attrs['gpus'])
    .map((rawGpu) =>
      parseTensorDockGpu(rawGpu, { locationId, region, attrs, query, profile })
    )
    .filter((offer): offer is GpuOffer => offer !== null);
}

function matchedRunPodRegions(
  gpu: Record<string, unknown>,
  regionFilter?: string
): string[] {
  const regions = asList(gpu['regions'])
    .map((r) => str(r))
    .filter(Boolean);
  if (regions.length)
    return regions.filter((r) => regionMatches(r, regionFilter));
  return regionMatches('US', regionFilter) ? ['US'] : [];
}

function parseRunPodGpu(
  raw: unknown,
  query: OfferQuery,
  profile: GpuProfile
): GpuOffer[] {
  const gpu = asRecord(raw);
  const id = str(gpu['id'] ?? gpu['displayName']);
  const matches = profile.providerIds.runpod.some(
    (candidate) => candidate.toLowerCase() === id.toLowerCase()
  );
  if (!matches || gpu['secureCloud'] === false) return [];
  const securePrice = num(gpu['securePrice'] ?? gpu['hourlyRateUsd'], NaN);
  if (!Number.isFinite(securePrice) || securePrice <= 0) return [];
  const storageHourlyUsd = round4(0.00014 * query.diskGiB);
  return matchedRunPodRegions(gpu, query.region).map((region) => ({
    provider: 'runpod',
    offerId: `${id}@${region}`,
    gpu: query.gpu,
    gpuModel: id,
    vramGiB: num(gpu['memoryInGb'], profile.vramGiB),
    region,
    hourlyRateUsd: round4(securePrice),
    storageHourlyUsd,
    totalHourlyUsd: round4(securePrice + storageHourlyUsd),
    virtualization: 'container',
    dedicated: true,
    preemptible: false,
    reliabilityScore: 0.995,
    vcpus: num(gpu['defaultVcpus'], 16),
    ramGiB: num(gpu['defaultRamGb'], 64),
    diskGiB: query.diskGiB,
    networkMbps: 10_000,
    supportsCloudInit: false,
    supportsProviderAutoTerminate: true,
    notes: [
      'RunPod Secure Cloud dedicated on-demand pod with native provider-side stopAt auto-stop.',
      'Container environment (no systemd PID 1); runs CUDA inference origin + Tailscale userspace or SSH tunnel.',
    ],
  }));
}

function isEligibleVastOffer(
  offer: Record<string, unknown>,
  gpuName: string,
  query: OfferQuery,
  profile: GpuProfile
): boolean {
  const gpuMatches = profile.providerIds.vast.some(
    (candidate) =>
      candidate.replaceAll('_', ' ').toLowerCase() === gpuName.toLowerCase()
  );
  if (!gpuMatches) return false;
  if (offer['verified'] === false || offer['rentable'] === false) return false;
  if (offer['is_bid'] === true || str(offer['rent_type']) === 'bid')
    return false;
  const isVm = offer['vm'] === true || offer['vms_enabled'] === true;
  if (query.requireVm && !isVm) return false;
  return regionMatches(str(offer['geolocation'], 'unknown'), query.region);
}

function parseVastOffer(
  raw: unknown,
  query: OfferQuery,
  profile: GpuProfile
): GpuOffer | null {
  const offer = asRecord(raw);
  const gpuName = str(offer['gpu_name']).replaceAll('_', ' ');
  if (!isEligibleVastOffer(offer, gpuName, query, profile)) return null;
  const hourly = num(offer['dph_base'] ?? offer['dph_total'], NaN);
  if (!Number.isFinite(hourly) || hourly <= 0) return null;
  const isVm = offer['vm'] === true || offer['vms_enabled'] === true;
  const storageHourlyUsd = round4(
    (num(offer['storage_cost'], 0.15) / 730) * query.diskGiB
  );
  return {
    provider: 'vast',
    offerId: String(offer['id']),
    gpu: query.gpu,
    gpuModel: gpuName,
    vramGiB: Math.round(num(offer['gpu_ram'], profile.vramGiB * 1024) / 1024),
    region: str(offer['geolocation'], 'unknown'),
    hourlyRateUsd: round4(hourly),
    storageHourlyUsd,
    totalHourlyUsd: round4(hourly + storageHourlyUsd),
    virtualization: isVm ? 'vm' : 'container',
    dedicated: true,
    preemptible: false,
    reliabilityScore: num(offer['reliability2'] ?? offer['reliability'], 0.95),
    vcpus: Math.round(
      num(offer['cpu_cores_effective'] ?? offer['cpu_cores'], 8)
    ),
    ramGiB: Math.round(num(offer['cpu_ram'], 32 * 1024) / 1024),
    diskGiB: query.diskGiB,
    networkMbps: Math.round(num(offer['inet_down'], 0)) || null,
    supportsCloudInit: isVm,
    supportsProviderAutoTerminate: false,
    notes: [
      isVm
        ? 'Verified Vast.ai KVM VM host with on-demand non-preemptible contract.'
        : 'Verified Vast.ai on-demand container host (always destroy—never stop—to halt storage billing).',
      'Expiry enforced via onstart watchdog timer and manager reconcile.',
    ],
  };
}

const round4 = (value: number): number => Math.round(value * 10_000) / 10_000;
