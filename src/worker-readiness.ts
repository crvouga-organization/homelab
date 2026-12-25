import { allowsWorkload } from '../bootstrap/worker-workloads';
import { agentOomCheck } from './platform/agent-oom-check';
import {
  pressureEvents,
  t3Protection,
  unbudgetedUnits,
} from './platform/resource-verify';
import { workerCapacity } from './worker-capacity';
import {
  backgroundActivityChecks,
  declaredProfile,
} from './t3/background-activity';
import { userInfo, hostname } from 'node:os';
import { hostId } from './topology';
import { fleet } from './fleet-config';
import { workerRunners } from './github/policy';
import { checkWorkerRunners } from './github/runners';
import { workerSelection } from '../bootstrap/worker-tools';
import { browserCheck, dockerRunCheck } from './worker-capability-checks';
import { gitChecks } from './git-identity';
import type { Check, Runner } from './types';
import { UBUNTU_WORKER } from './platform/ubuntu-worker';
import { workerAccessChecks } from './worker-access-checks';
import { workerExposure } from './exposure';
import { exposureCheck } from './worker-exposure';
import { notApplicable, offReason, workerFeatures } from './worker-features';

export async function workerReadiness(
  run: Runner,
  nodeId = hostId(hostname()),
  root = process.cwd()
): Promise<Check[]> {
  const features = workerFeatures(fleet, nodeId);
  const exposure = workerExposure(fleet, nodeId);
  const results = await Promise.all([
    UBUNTU_WORKER.hostChecks(
      userInfo().username,
      run,
      features,
      fleet.workers.find((entry) => entry.id === nodeId)?.powerRecoveryNote
    ),
    workerAccessChecks(run, nodeId),
    exposureCheck(exposure, run),
    allowsWorkload(fleet, nodeId, 'development')
      ? gitChecks(fleet.git, run)
      : [],
    pressureEvents(run),
    unbudgetedUnits(run),
    agentOomCheck(run, userInfo().homedir),
    t3Protection(exposure.t3Port, run),
    workerCapacity(root, nodeId, run),
    // Measured where T3 runs, so an upgrade that reset the profile shows.
    backgroundActivityChecks(declaredProfile(fleet, nodeId), {
      run,
      apply: false,
    }),
  ]);
  // Sample the idle worker before either smoke test adds its own load.
  const docker = features.containers
    ? await dockerRunCheck(run)
    : notApplicable('worker:docker-run', offReason(features, 'docker'));
  const browser = await browserCheck(
    run,
    workerSelection(fleet, nodeId).profiles.includes('web')
  );
  const runners = await checkWorkerRunners(run, workerRunners(fleet, nodeId));
  return [...results.flat(), ...(runners ? [runners] : []), docker, browser];
}
