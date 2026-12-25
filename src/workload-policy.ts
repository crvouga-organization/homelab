import { z } from 'zod';
import { WORKLOADS, workloadsFor } from '../bootstrap/worker-workloads';
import { isEphemeralGpuWorker } from './rental/types';
import type { FleetDefinition, MachineDefinition } from './definition';
import { hasWorkerRunners } from './github/policy';

export const workloadFields = {
  workloads: z
    .array(z.enum(WORKLOADS))
    .refine(
      (values) => new Set(values).size === values.length,
      'each workload at most once'
    )
    .optional(),
  draining: z.boolean().optional(),
};

export function workerAdmission(worker: MachineDefinition) {
  return {
    workloads: workloadsFor(worker),
    draining: worker.draining ?? false,
    rented: isEphemeralGpuWorker(worker),
    ...(worker.billing && {
      hourlyRate: worker.billing.hourlyRate,
      ...(worker.billing.currency && { currency: worker.billing.currency }),
    }),
  };
}

/** Admission changes take effect without replacing a warm inference process. */
export function inferenceAdmission(worker?: MachineDefinition) {
  if (!worker) return {};
  const { draining, rented, hourlyRate, currency } = workerAdmission(worker);
  return {
    ...(draining && { draining }),
    ...(rented && { rented }),
    ...(hourlyRate !== undefined && { hourlyRate }),
    ...(currency && { currency }),
  };
}

/** Lack of T3 turns is evidence of idleness only for a development worker
 * with no other assigned service or build queue. */
export function canParkForAgentInactivity(
  definition: FleetDefinition,
  worker: MachineDefinition
): boolean {
  return (
    workloadsFor(worker).includes('development') &&
    definition.anchor !== worker.id &&
    !Object.hasOwn(definition.services.inference?.nodes ?? {}, worker.id) &&
    !hasWorkerRunners(definition, worker.id)
  );
}
