import { z } from 'zod';
import { FleetUsageError } from '../errors';
import {
  CUDA_ENGINES,
  GPU_PROFILE_IDS,
  RENTAL_PROVIDERS,
  type RentalLease,
} from '../rental/types';
import { databasePath, stateRoot } from './paths';
import { readDocument, writeDocument } from './store';
import { mutateState, type StateContext } from './sync';

/** Bucket-backed state of ephemeral cloud GPU rentals. Keeps active and
 * historical leases in the fleet state SQLite database (`rentals` document)
 * replicated to the S3 bucket — never in ad-hoc home files.
 */
export interface RentalState {
  version: 1;
  leases: Record<string, RentalLease>;
}

const LeaseSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
  provider: z.enum(RENTAL_PROVIDERS),
  providerInstanceId: z.string().min(1).max(256),
  offerId: z.string().min(1).max(256),
  gpu: z.enum(GPU_PROFILE_IDS),
  hardwareName: z.string().min(1).max(128),
  region: z.string().min(1).max(128),
  virtualization: z.enum(['vm', 'container']),
  tailnetName: z.string().min(1).max(253),
  sshUser: z.string().min(1).max(32),
  sshPort: z.number().int().min(1).max(65535),
  hostKey: z.string().min(1).max(1024),
  diskGiB: z.number().int().min(20).max(16384),
  hourlyRateUsd: z.number().nonnegative(),
  storageHourlyUsd: z.number().nonnegative(),
  maxBudgetUsd: z.number().positive(),
  createdAt: z.string().min(1),
  expiresAt: z.string().min(1),
  terminatedAt: z.string().optional(),
  billingVerifiedReleasedAt: z.string().optional(),
  actualSpendUsd: z.number().nonnegative(),
  projectedTotalUsd: z.number().nonnegative(),
  status: z.enum([
    'provisioning',
    'active',
    'expiring',
    'terminating',
    'terminated',
    'failed',
  ]),
  model: z.string().min(1).max(128),
  engine: z.enum(CUDA_ENGINES),
  volumeIds: z.array(z.string()),
  ipIds: z.array(z.string()),
  supportsProviderAutoTerminate: z.boolean(),
  recordFile: z.string().optional(),
  telemetrySavedAt: z.string().optional(),
  reportPath: z.string().optional(),
  terminationReason: z.string().optional(),
});

const RentalStateSchema = z.strictObject({
  version: z.literal(1),
  leases: z.record(z.string(), LeaseSchema),
});

const EMPTY: RentalState = { version: 1, leases: {} };

export function parseRentalState(text: string): RentalState {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new FleetUsageError('The fleet state rentals document is not JSON.');
  }
  const parsed = RentalStateSchema.safeParse(raw);
  if (!parsed.success)
    throw new FleetUsageError(
      'The fleet state rentals document does not match its schema.'
    );
  return parsed.data as RentalState;
}

export function readRentalState(file = databasePath(stateRoot())): RentalState {
  const stored = readDocument(file, 'rentals');
  return stored === null ? EMPTY : parseRentalState(stored);
}

export function writeRentalState(
  state: RentalState,
  file = databasePath(stateRoot())
): void {
  const validated = RentalStateSchema.parse(state);
  writeDocument(file, 'rentals', `${JSON.stringify(validated, null, 2)}\n`);
}

export async function changeRentals(
  context: StateContext,
  mutate: (current: Record<string, RentalLease>) => Record<string, RentalLease>
): Promise<RentalState> {
  const result = await mutateState(context, () => {
    const current = readRentalState();
    const next: RentalState = {
      version: 1,
      leases: mutate(current.leases),
    };
    writeRentalState(next);
    return next;
  });
  return result.value;
}
