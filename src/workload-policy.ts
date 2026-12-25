import { z } from 'zod';
import { WORKLOADS, workloadsFor } from '../bootstrap/worker-workloads';
import { isEphemeralGpuWorker } from './rental/types';
import type { MachineDefinition } from './definition';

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
