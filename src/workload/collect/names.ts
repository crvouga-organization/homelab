import { createHash } from 'node:crypto';
import type { Category } from '../schema';

/** Turns what a history says in the clear into what a fact may carry. */

export const digest = (value: string): string =>
  createHash('sha256').update(value).digest('hex').slice(0, 16);

/** An identifier short enough to key by. T3's own can nest a command. */
export const short = (value: string): string =>
  value.length <= 80 ? value : digest(value);

type Row = Record<string, unknown>;
export const row = (value: unknown): Row =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Row)
    : {};
export const list = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : [];
export const text = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null;
/** A name that fits a label, or null: free text never becomes one. */
export const name = (value: unknown): string | null => {
  const found = text(value);
  return found && /^[\w.:/@+-]{1,100}$/.test(found) ? found : null;
};
export const count = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : 0;
export const known = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : null;
export const time = (value: unknown): number | null => {
  if (typeof value === 'number') return known(value);
  const parsed = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
};

/** The project of a working directory: the name of the repository, for a
 * checkout and for each of its worktrees alike. */
export function project(directory: unknown): string | null {
  const path = text(directory);
  if (!path) return null;
  const relative = path
    .replace(/^\/(?:home|Users)\/[^/]+\/?/, '')
    .replace(/^\.t3\/worktrees\//, '')
    .replace(/^\.claude\/worktrees\//, '')
    .replace(/^\.config\/superpowers\/worktrees\//, '')
    .replace(/^github\.com\/[^/]+\//, '');
  if (relative === '') return 'home';
  if (relative.startsWith('/') || relative.startsWith('.')) return 'other';
  return name(relative.split('/')[0]) ?? 'other';
}

/** A path within its repository, the same in every worktree of it. */
function relativePath(path: string): string {
  return path
    .replace(/^.*\/\.t3\/worktrees\/([^/]+)\/[^/]+\//, '$1/')
    .replace(/^.*\/\.claude\/worktrees\/[^/]+\//, '')
    .replace(/^\/(?:home|Users)\/[^/]+\//, '')
    .replace(/^github\.com\/[^/]+\//, '');
}

const PACKAGE =
  /^(.*?\/)?((?:packages|apps|services|libs|modules|crates|infra|plugins)\/[^/]+)\//;

/** Digests of a file and of the package that holds it. */
export function location(path: string): { file: string; package: string } {
  const relative = relativePath(path);
  const found = PACKAGE.exec(relative);
  return {
    file: digest(relative),
    package: digest(
      found ? `${found[1] ?? ''}${found[2]}` : (relative.split('/')[0] ?? '')
    ),
  };
}

const COMMANDS: [Category, RegExp][] = [
  ['ci', /\bgh\s+(?:run|workflow|pr\s+checks)\b|\bact\s+-|\/actions\/runs\b/],
  [
    'browser',
    /\b(?:playwright|puppeteer|chromium|google-chrome|agent-browser|agent-device|cypress|maestro)\b/,
  ],
  [
    'test',
    /\b(?:vitest|jest|pytest|mocha|unittest)\b|\b(?:bun|npm|pnpm|yarn|cargo|go|turbo|deno|dotnet|gradlew?|swift|xcodebuild|make|mix)\s+(?:run\s+|--\S+\s+)*test\b|\btest:[\w-]+/,
  ],
  [
    'build',
    /\b(?:tsc|tsgo|esbuild|webpack|vite\s+build|xcodebuild|eslint|oxlint|biome|prettier|ruff|mypy)\b|\b(?:bun|npm|pnpm|yarn|cargo|go|turbo|dotnet|gradlew?|swift|make|docker)\s+(?:run\s+|--\S+\s+)*(?:build|check|typecheck|type-check|tc|lint|compile|clippy|assemble\w*|bundle|install|ci)\b/,
  ],
  ['git', /(?:^|[\s;&|(])(?:git|gh)\s/],
  ['wait', /^\s*sleep\s+[\d.]+\s*$/],
  ['search', /^\s*(?:cd\s+\S+\s*(?:&&|;)\s*)?(?:rg|grep|find|fd|ls|tree)\b/],
  [
    'read',
    /^\s*(?:cd\s+\S+\s*(?:&&|;)\s*)?(?:cat|head|tail|sed\s+-n|jq|wc|bat)\b/,
  ],
];

/** What a shell command is for. The command itself goes no further. */
export function commandCategory(command: string): Category {
  const start = command.slice(0, 2000);
  return COMMANDS.find(([, pattern]) => pattern.test(start))?.[0] ?? 'shell';
}

const TOOLS: [Category, RegExp][] = [
  [
    'delegate',
    /^(?:agent|task|spawn_agent|workflow|.*delegate_task|collab.*)$/,
  ],
  ['wait', /wait|sleep|monitor|^schedulewakeup$/],
  ['browser', /preview_|browser|chrome|device_|computer|playwright/],
  ['ci', /ci_logs|ci_rerun/],
  ['git', /pull_request|github/],
  ['web', /^web|web_?search|web_?fetch/],
  [
    'edit',
    /^(?:edit|write|multiedit|notebookedit|apply_patch|search_replace|filechange|create_file)$/,
  ],
  ['read', /^(?:read|read_file|imageview|view_image|notebookread)$/],
  [
    'search',
    /^(?:grep|glob|ls|list_dir|search|toolsearch|codebase_search|file_search)$/,
  ],
  [
    'shell',
    /^(?:bash|exec|exec_command|shell|run_terminal_command|bashoutput|killshell|commandexecution)$/,
  ],
  ['mcp', /^mcp|__/],
];

export function toolCategory(tool: string, command?: unknown): Category {
  const lower = tool.toLowerCase();
  const found =
    TOOLS.find(([, pattern]) => pattern.test(lower))?.[0] ?? 'other';
  return found === 'shell' && typeof command === 'string'
    ? commandCategory(command)
    : found;
}

/** Drops the oldest entries of a table that must stay small in a cursor. */
export function bound(table: Record<string, unknown>, most = 200): void {
  const keys = Object.keys(table);
  for (const key of keys.slice(0, Math.max(0, keys.length - most)))
    delete table[key];
}
