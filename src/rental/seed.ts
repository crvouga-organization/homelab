import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'yaml';
import { PACKAGE_ROOT } from '../package-info';
import { renderSeed, seedUserData, type SeedInput } from '../worker-seed';

/** Builds the first-boot cloud-init seed for an ephemeral cloud GPU worker by
 * reusing homelab's standard worker seed (Tailscale single-use auth key,
 * pre-pinned SSH host key, non-root user, sudo rule) and appending the
 * expiration dead-man's-switch template from bootstrap/rental-expiry.yaml.
 */
export async function rentalCloudInit(
  input: SeedInput & { expiresAt: string },
  root = PACKAGE_ROOT
): Promise<string> {
  const doc = await seedUserData(input, root);
  const epoch = Math.floor(Date.parse(input.expiresAt) / 1000);
  if (!Number.isFinite(epoch))
    throw new Error('Invalid rental expiration timestamp.');

  const template = (
    await readFile(join(root, 'bootstrap/rental-expiry.yaml'), 'utf8')
  ).replaceAll('${EXPIRES_EPOCH}', String(epoch));
  const fragment = parse(template) as {
    write_files?: Record<string, unknown>[];
    runcmd?: unknown[];
  };

  const writeFiles = Array.isArray(doc['write_files'])
    ? [...(doc['write_files'] as Record<string, unknown>[])]
    : [];
  if (Array.isArray(fragment.write_files))
    writeFiles.push(...fragment.write_files);

  const runcmd = Array.isArray(doc['runcmd'])
    ? [...(doc['runcmd'] as unknown[])]
    : [];
  if (Array.isArray(fragment.runcmd)) runcmd.push(...fragment.runcmd);

  return renderSeed({ ...doc, write_files: writeFiles, runcmd }, false);
}
