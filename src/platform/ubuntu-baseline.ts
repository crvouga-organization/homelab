import policy from '../../ansible/ubuntu/policy.json';
import type { Check, CommandOptions, Runner } from '../types';
import type { WorkerFeatures } from '../worker-features';
import {
  runAnsibleWithReceipt,
  type Receipt,
  type ReceiptResult,
} from './ansible-receipt';
import { PACKAGE_STOPS, stoppedOn } from './play-stops';

/** The name of the receipt a worker's baseline leaves. */
export const BASELINE_RECEIPT = 'ubuntu-baseline';

/** Cold snapshot indexes and packages can exceed fifteen minutes. Keep the
 * installation bounded without cutting it off at the old cold-start deadline.
 * Other playbooks retain their own budgets.
 */
export async function ubuntuBaseline(
  run: Runner,
  playbook: string,
  options: CommandOptions & { input: string },
  receipt: Receipt
): Promise<{ cached: boolean; checks: Check[] }> {
  const result = await runAnsibleWithReceipt(
    run,
    playbook,
    { ...options, timeoutMs: 30 * 60_000 },
    receipt
  );
  return {
    cached: result.cached,
    checks: [result.ok ? applied(result) : stopped(result)],
  };
}

const id = 'ubuntu:baseline';

const applied = ({ cached }: ReceiptResult): Check => ({
  id,
  status: 'pass',
  summary: cached
    ? 'Ubuntu baseline unchanged since its last successful apply and its services are active (re-applied in full at least daily).'
    : 'Ubuntu baseline tasks completed, including always-on service recovery; effective boot/session policies require separate verification.',
  ...(cached ? { reused: 'receipt' as const } : {}),
});

function stopped(result: ReceiptResult): Check {
  if (result.reason === 'timeout')
    return {
      id,
      status: 'fail',
      summary: 'UBUNTU_BASELINE_TIMEOUT',
      remedy: {
        action:
          'The Ubuntu baseline reached its bounded installation deadline. Check snapshot connectivity and package-manager activity, then run homelab converge.',
        command: 'homelab converge',
      },
    };
  return (
    stoppedOn(PACKAGE_STOPS, id, result) ?? {
      id,
      status: 'fail',
      summary: 'UBUNTU_BASELINE_INCOMPLETE',
      remedy: {
        action:
          'The Ubuntu baseline stopped before its end. Run homelab converge again; when it repeats, apply ansible/ubuntu/baseline.yml of the approved revision on the worker to see the task that stops.',
        command: 'homelab converge',
      },
    }
  );
}

/** What fleet.json gives a worker of what the baseline can install. */
interface Declared {
  features: WorkerFeatures;
  runners: boolean;
  development: boolean;
  ups: boolean;
}

/** Cheap probe for what the baseline owns: system services and user timers. The
 * baseline is applied again when one of them stopped. */
export async function baselineServicesActive(
  run: Runner,
  { features, runners, development, ups }: Declared
): Promise<boolean> {
  const { helper, root } = policy.actionsRunner;
  const answers = async (...command: string[]) => (await run(command)).ok;
  if ((await answers('test', '-x', helper)) !== runners) return false;
  if ((await answers('test', '-x', `${root}/install/run.sh`)) !== runners)
    return false;
  if (
    runners &&
    !(await answers('test', '-f', '/etc/systemd/system/homelabci.slice'))
  )
    return false;
  // Asked for several at once, systemctl says yes when one of them is active.
  for (const unit of [
    'ssh.service',
    'tailscaled.service',
    'homelab-worker-pull.timer',
    ...(features.containers ? ['docker.service'] : []),
    ...(ups ? ['homelab-ups.timer'] : []),
  ])
    if (!(await answers('systemctl', 'is-active', '--quiet', unit)))
      return false;
  const { image } = policy.dockerSmokeTest;
  if (
    features.containers &&
    !(await answers('docker', 'image', 'inspect', '--format', '{{.Id}}', image))
  )
    return false;
  const timerActive = (name: string) =>
    answers('systemctl', '--user', 'is-active', '--quiet', name);
  return (
    (await timerActive('personal-worker-auth.timer')) &&
    (await timerActive('personal-worker-github.timer')) === development
  );
}
