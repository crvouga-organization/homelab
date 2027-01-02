import { local } from '../workload/runner';
import type { EvalBundle, RunMetadata } from './types';

/** Secret/credential flag names whose values must never be persisted. */
const SECRET_FLAG =
  /^--(api[-_]?key|hf[-_]?token|token|password|secret|auth[-_]?token|bearer|key|access[-_]?key|secret[-_]?key|client[-_]?secret)$|^-k$/i;

const INLINE_SECRET_TOKEN =
  /\b(Bearer\s+[A-Za-z0-9._~+/-]+=*|sk-[A-Za-z0-9_-]{12,}|hf_[A-Za-z0-9]{12,}|ghp_[A-Za-z0-9]{12,}|gho_[A-Za-z0-9]{12,})\b/g;

const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const TAILNET_PATTERN = /\b[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.ts\.net\b/gi;
const HOME_PATH_PATTERN =
  /(?:\/(?:home|Users)\/[A-Za-z0-9._-]+|[A-Za-z]:\\Users\\[A-Za-z0-9._-]+)/g;

const PLACEHOLDER_EMAIL_DOMAINS = new Set([
  'example.com',
  'example.org',
  'example.test',
  'example.invalid',
  'b.c',
  'home.ts.net',
  'github.com',
  'users.noreply.github.com',
  '127.0.0.1',
]);

const PLACEHOLDER_TAILNETS = new Set([
  'example.ts.net',
  'fixture.ts.net',
  'home.ts.net',
  'second.ts.net',
  'tailnet.ts.net',
  'tail0a1b2c.ts.net',
]);

const PLACEHOLDER_USERS = new Set([
  'dev',
  'developer',
  'someone',
  'x',
  'fixture',
  'fleettest',
  'me',
  'name',
  'profile',
]);

/** Strips credentials, real home paths, emails and tailnet names from text. */
export function sanitizeText(value: string): string {
  return value
    .replace(INLINE_SECRET_TOKEN, '[REDACTED]')
    .replace(HOME_PATH_PATTERN, '~')
    .replace(TAILNET_PATTERN, '<tailnet-host>')
    .replace(EMAIL_PATTERN, '<redacted-email>');
}

/** Sanitizes an engine launch argument vector: keeps tuning flags intact
 * while redacting credentials, home paths, emails and tailnet names. */
export function sanitizeLaunchFlags(args: readonly string[]): string[] {
  const clean: string[] = [];
  let redactNext = false;
  for (const arg of args) {
    if (redactNext) {
      clean.push('[REDACTED]');
      redactNext = false;
      continue;
    }
    const eq = arg.indexOf('=');
    const flag = eq >= 0 ? arg.slice(0, eq) : arg;
    if (SECRET_FLAG.test(flag)) {
      if (eq >= 0) {
        clean.push(`${flag}=[REDACTED]`);
      } else {
        clean.push(flag);
        redactNext = true;
      }
      continue;
    }
    clean.push(sanitizeText(arg));
  }
  return clean;
}

function parseHttpUrl(endpoint: string): URL {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error('EVAL_ENDPOINT_INVALID');
  }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) {
    throw new Error('EVAL_ENDPOINT_INVALID');
  }
  return url;
}

/** Validates and normalizes an OpenAI-compatible endpoint URL.
 * Rejects embedded credentials and strips query/fragment. When `strict` is
 * true (e.g. for source-controlled `data/`), non-loopback hostnames/IPs are
 * replaced with a generic placeholder so no fleet hostname or tailnet leaks. */
export function sanitizeEndpoint(
  endpoint: string,
  options: { allowExternal: boolean; strict?: boolean }
): string {
  const url = parseHttpUrl(endpoint);
  if (!options.allowExternal && !local(endpoint)) {
    throw new Error('EVAL_ENDPOINT_EXTERNAL');
  }
  const cleanPath = url.pathname.replace(/\/+$/, '');
  const port = url.port ? `:${url.port}` : '';
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const isLoopback =
    host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (options.strict && !isLoopback) {
    const label = local(endpoint) ? 'local-host' : 'external-host';
    return `${url.protocol}//${label}${port}${cleanPath}`;
  }
  const displayHost = host.includes(':') ? `[${host}]` : host;
  return `${url.protocol}//${displayHost}${port}${cleanPath}`;
}

/** Sanitizes the host label so SSH host aliases never leak into saved data. */
export function sanitizeHostLabel(
  host: string | null | undefined,
  strict: boolean
): string | null {
  if (!host) return null;
  if (host === 'local') return 'local';
  return strict ? 'remote-ssh' : sanitizeText(host);
}

function sanitizeLabels(
  labels: Record<string, string>
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(labels)) {
    clean[sanitizeText(key)] = sanitizeText(value);
  }
  return clean;
}

function sanitizeMetadata(metadata: RunMetadata, strict: boolean): RunMetadata {
  const cleanText = (value: string | null) =>
    value === null ? null : sanitizeText(value);
  return {
    ...metadata,
    runId: sanitizeText(metadata.runId),
    experiment: cleanText(metadata.experiment),
    endpoint: sanitizeEndpoint(metadata.endpoint, {
      allowExternal: true,
      strict,
    }),
    sanitized: strict || metadata.sanitized,
    labels: sanitizeLabels(metadata.labels),
    notes: cleanText(metadata.notes),
    model: {
      ...metadata.model,
      name: sanitizeText(metadata.model.name),
      draftModel: cleanText(metadata.model.draftModel),
      visionAdapter: cleanText(metadata.model.visionAdapter),
      artifacts: metadata.model.artifacts.map((artifact) => ({
        ...artifact,
        name: sanitizeText(artifact.name),
      })),
    },
    hardware: {
      ...metadata.hardware,
      name: cleanText(metadata.hardware.name),
      cooling: cleanText(metadata.hardware.cooling),
    },
    software: {
      ...metadata.software,
      os: cleanText(metadata.software.os),
      kernel: cleanText(metadata.software.kernel),
      engine: {
        ...metadata.software.engine,
        host: sanitizeHostLabel(metadata.software.engine.host, strict),
        launchFlags: sanitizeLaunchFlags(metadata.software.engine.launchFlags),
      },
    },
  };
}

/** Returns a strictly sanitized copy of a run bundle safe for durable storage. */
export function sanitizeBundle(bundle: EvalBundle, strict = true): EvalBundle {
  return {
    ...bundle,
    metadata: sanitizeMetadata(bundle.metadata, strict),
  };
}

/** Checks serialized output against the repo's identity hygiene rules
 * (`features/rules/identity.feature`) and returns any violations found. */
export function findIdentityLeaks(text: string): string[] {
  const leaks: string[] = [];
  for (const match of text.matchAll(EMAIL_PATTERN)) {
    const email = match[0];
    const domain = email.split('@')[1]?.toLowerCase() ?? '';
    if (!PLACEHOLDER_EMAIL_DOMAINS.has(domain)) {
      leaks.push(`email=${domain}`);
    }
  }
  for (const match of text.matchAll(TAILNET_PATTERN)) {
    const host = match[0].toLowerCase();
    const parts = host.split('.');
    const tail = parts.slice(-3).join('.');
    if (!PLACEHOLDER_TAILNETS.has(host) && !PLACEHOLDER_TAILNETS.has(tail)) {
      leaks.push(`tailnet=${tail}`);
    }
  }
  for (const match of text.matchAll(HOME_PATH_PATTERN)) {
    const user = match[0].split(/[\\/]/).at(-1) ?? '';
    if (!PLACEHOLDER_USERS.has(user)) {
      leaks.push(`home-path=${user}`);
    }
  }
  for (const match of text.matchAll(INLINE_SECRET_TOKEN)) {
    leaks.push(`secret=${match[0].slice(0, 6)}`);
  }
  return [...new Set(leaks)];
}
