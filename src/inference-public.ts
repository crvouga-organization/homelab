import type { Inference } from './inference';
import type { Check, NodeReport } from './types';

const id = 'inference:public';
const TIMEOUT_MS = 10_000;

/** The public hostname clients call, from either gateway mode. */
export function publicInferenceHostname(
  inference: Inference | undefined
): string | null {
  return inference?.hostname ?? inference?.cloudflare?.hostname ?? null;
}

/** GET /v1/models on the public hostname. The summary never names the host. */
export async function inferencePublicCheck(
  hostname: string,
  fetchPublic: typeof fetch = fetch
): Promise<Check> {
  try {
    const reply = await fetchPublic(`https://${hostname}/v1/models`, {
      redirect: 'error',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!reply.ok) return unreachable();
    const body: unknown = await reply.json();
    if (
      !body ||
      typeof body !== 'object' ||
      (body as { object?: unknown }).object !== 'list' ||
      !Array.isArray((body as { data?: unknown }).data)
    )
      return unreachable();
    const count = (body as { data: unknown[] }).data.length;
    return {
      id,
      status: 'pass',
      summary: `The public inference API lists ${count} model${count === 1 ? '' : 's'}.`,
    };
  } catch {
    return unreachable();
  }
}

const unreachable = (): Check => ({
  id,
  status: 'fail',
  summary: 'INFERENCE_PUBLIC_UNREACHABLE',
  remedy: {
    action:
      'Confirm the public hostname resolves, the Cloudflare Worker answers GET /v1/models, and at least one worker origin is reachable, then run check --workers again.',
  },
});

const undeclared = (): Check => ({
  id,
  status: 'warn',
  required: false,
  summary: 'INFERENCE_PUBLIC_HOSTNAME_UNDECLARED',
  remedy: {
    action:
      'Set services.inference.hostname to the public Cloudflare Worker hostname so check --workers and notify watch GET /v1/models.',
  },
});

/** Adds inference:public to the first worker report of check --workers. */
export async function appendInferencePublic(
  reports: NodeReport[],
  inference: Inference | undefined,
  fetchPublic: typeof fetch = fetch
): Promise<void> {
  const report = reports[0];
  if (!report || !inference) return;
  const hostname = publicInferenceHostname(inference);
  if (!hostname) {
    if (inference.gateway === 'cloudflare-worker')
      report.checks.push(undeclared());
    return;
  }
  report.checks.push(await inferencePublicCheck(hostname, fetchPublic));
}
