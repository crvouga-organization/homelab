import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomInt } from 'node:crypto';
import { PACKAGE_ROOT } from '../package-info';
import { parseProbe, type HealthSample } from '../machine-health';
import { supportedSessions } from '../worker-sizing';
import { declaredFromKernel } from '../agent-session-limit';
import { sshArgs } from '../ssh';
import { mapBounded } from '../report';
import type { FleetNode, Runner } from '../types';
import type { ManagerDefinition } from '../definition';
import policy from '../../ansible/macos/policy.json';

export async function workerPlacement(
  nodes: FleetNode[],
  run: Runner,
  preference?: ManagerDefinition['placement'],
  {
    now = Date.now,
    choose = randomInt,
  }: { now?: () => number; choose?: (total: number) => number } = {}
) {
  const probe = await readFile(
    join(PACKAGE_ROOT, 'ansible/net/remote-probe.sh'),
    'utf8'
  );
  const responses = await mapBounded(nodes, async (node) => {
    const result = await run([...sshArgs(node), 'sh -s -- placement'], {
      input: probe,
      timeoutMs: 15000,
    });
    return {
      node,
      output: result.ok ? result.stdout : '',
      received: now() / 1000,
    };
  });
  // An early sample can expire as later workers answer. Keep rejecting
  // clocks that were too far ahead when the sample arrived, too.
  const decisionTime = now() / 1000;
  const candidates = responses.map(({ node, output, received }) => {
    const sample = parseProbe(output);
    const { ncpu, load, cpuPressure, runnable, epoch, memFreePct } = sample;
    const environmentId = verifiedEnvironment(output, node.t3EnvironmentId);
    const base = {
      node: node.id,
      environmentId,
      load,
      runnable,
      cpuPressure,
      memFreePct,
      ioPressure: sample.ioPressure,
      memoryPressure: sample.memoryPressure,
      availableMb: sample.availableMb,
      diskMb: sample.diskMb,
      temperatureC: sample.temperature,
      jobSlots: sample.jobSlots,
    };
    if (
      !ncpu ||
      load === undefined ||
      memFreePct === undefined ||
      runnable === undefined ||
      cpuPressure === undefined ||
      epoch === undefined ||
      Math.abs(received - epoch) > 30 ||
      Math.abs(decisionTime - epoch) > 30
    )
      return { ...base, slots: 0, reason: 'telemetry unavailable or stale' };
    if (!environmentId)
      return { ...base, slots: 0, reason: 'T3 environment unavailable' };
    const reason = capacityRefusal(preference, sample, output, cpuPressure);
    if (reason) return { ...base, slots: 0, reason };
    const slots = spareSlots({ ncpu, load, runnable, memFreePct }, sample);
    return {
      ...base,
      slots,
      reason: slots ? 'available' : 'capacity exhausted',
    };
  });
  const total = candidates.reduce((sum, c) => sum + c.slots, 0);
  // Weight independent simultaneous starts by spare capacity. Admission belongs to T3.
  let draw = total ? choose(total) : 0;
  const selected =
    candidates.find(
      (candidate) =>
        candidate.node === preference?.worker && candidate.slots > 0
    ) ?? candidates.find((c) => (draw -= c.slots) < 0);
  return {
    version: 1,
    decision: selected ? 'prefer' : 'queue',
    node: selected?.node ?? null,
    environmentId: selected?.environmentId ?? null,
    candidates,
  };
}

function capacityRefusal(
  preference: ManagerDefinition['placement'],
  sample: HealthSample,
  output: string,
  cpuPressure: number
) {
  const limits = { ...policy.placementDefaults, ...preference };
  if (
    preference &&
    !output.split('\n').includes(`platform=Linux/${preference.architecture}`)
  )
    return 'incompatible OS or architecture';
  if (
    sample.availableMb === undefined ||
    sample.diskMb === undefined ||
    sample.ioPressure === undefined ||
    sample.memoryPressure === undefined
  )
    return 'incomplete capacity sample';
  if (
    sample.availableMb < limits.memoryGiB * 1024 ||
    sample.diskMb < limits.diskGiB * 1024
  )
    return 'insufficient available memory or disk';
  if (
    Math.max(cpuPressure, sample.ioPressure, sample.memoryPressure) >=
    limits.pressurePercent
  )
    return 'worker under pressure';
  if (sample.temperature !== undefined && sample.temperature >= limits.hotC)
    return 'worker too hot';
  return jobRefusal(sample);
}

function jobRefusal(sample: HealthSample) {
  if (sample.cooling) return 'worker cooling down';
  if (
    sample.jobSlots !== undefined &&
    (!Number.isSafeInteger(sample.jobSlots) || sample.jobSlots < 1)
  )
    return 'worker job budget exhausted';
  return undefined;
}

function spareSlots(
  {
    ncpu,
    load,
    runnable,
    memFreePct,
  }: Record<'ncpu' | 'load' | 'runnable' | 'memFreePct', number>,
  sample: HealthSample
) {
  const { agentLimitHeld, agentScopes } = sample;
  return Math.max(
    0,
    Math.min(
      sample.jobSlots ?? ncpu,
      Math.floor(ncpu - Math.max(load, runnable)),
      supportedSessions((memFreePct * (sample.memTotalMb ?? 0)) / 100),
      agentLimitHeld === undefined
        ? ncpu
        : (declaredFromKernel(String(agentLimitHeld)) ?? 0) -
            (agentScopes ?? agentLimitHeld)
    )
  );
}

function verifiedEnvironment(output: string, expected?: string) {
  const id =
    /^environment=([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/m.exec(
      output
    )?.[1];
  return id && (!expected || id === expected) ? id : null;
}
