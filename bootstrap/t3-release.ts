import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const nightly = /^\d+\.\d+\.\d+-nightly\.\d{8}\.\d+$/;
const repository = 'pingdotgg/t3code';
export const releaseFile = () =>
  join(homedir(), '.local/share/personal/tools/t3-release.json');

export interface Release {
  version: string;
  assets: Record<string, string>;
}

export function validateRelease(release: Release): Release {
  const { version, assets } = release;
  if (typeof version !== 'string' || !nightly.test(version))
    throw new Error('Invalid T3 nightly.');
  for (const name of [
    ...['linux-x64', 'linux-arm64', 'darwin-arm64'].map(
      (platform) => `t3-${version}-${platform}.tar.gz`
    ),
    `T3-Code-${version}-arm64.zip`,
  ]) {
    if (!/^[a-f0-9]{64}$/.test(assets[name] ?? ''))
      throw new Error('Incomplete T3 nightly.');
  }
  return release;
}

export function installedT3(record = releaseFile()): Release | undefined {
  try {
    return validateRelease(JSON.parse(readFileSync(record, 'utf8')) as Release);
  } catch {
    return undefined;
  }
}

// The public Atom feed avoids spending REST quota on unchanged nightlies.
// Only accept a complete set of assets from the exact upstream release.
export async function latestT3(
  current?: Release,
  request: (url: string, options: RequestInit) => Promise<Response> = fetch
): Promise<Release> {
  const get = async (url: string) => {
    const response = await request(url, { signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error('T3 release lookup failed.');
    return response;
  };
  const feed = await (
    await get(`https://github.com/${repository}/releases.atom`)
  ).text();
  // The feed lists releases newest first, but a re-published release moves
  // to the top: take the newest nightly named, not the first one listed,
  // or a worker can stall on an older nightly while a newer one exists.
  const version = [...feed.matchAll(/releases\/tag\/v([^"]+)"/g)]
    .map((match) => match[1]!)
    .filter((tag) => nightly.test(tag))
    .reduce<string | undefined>(
      (newest, tag) =>
        newest === undefined ||
        tag.localeCompare(newest, 'en', { numeric: true }) > 0
          ? tag
          : newest,
      undefined
    );
  if (!version) throw new Error('No T3 nightly found.');
  if (
    current &&
    version.localeCompare(current.version, 'en', { numeric: true }) <= 0
  )
    return current;
  const response = await get(
    `https://api.github.com/repos/${repository}/releases/tags/v${version}`
  );
  const release = (await response.json()) as {
    tag_name: string;
    draft: boolean;
    assets: { name: string; digest: string | null }[];
  };
  if (release.draft || release.tag_name !== 'v' + version)
    throw new Error('Unexpected T3 release.');
  const assets: Record<string, string> = {};
  for (const { name, digest } of release.assets) {
    if (digest?.startsWith('sha256:')) assets[name] = digest.slice(7);
  }
  return validateRelease({ version, assets });
}
