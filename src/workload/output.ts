import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { benchmark, PROFILES } from './benchmark';
import {
  coverageMarkdown,
  csv,
  hybridMarkdown,
  markdown,
  tablesCsv,
} from './render';
import type { HybridReport } from './hybrid-report';
import type { Report } from './report';
import type { Activity } from './activity';
import type { Scope } from './load';

/** Writes what was made, for this user alone: a report names machines and
 * projects unless it was asked not to. */
export function writeFiles(
  directory: string,
  files: Record<string, string>
): string[] {
  return Object.entries(files).map(([name, content]) => {
    const path = join(directory, name);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    // Whole or not at all: a scheduled run may be cut off.
    const partial = `${path}.partial`;
    try {
      writeFileSync(partial, content, { mode: 0o600 });
      renameSync(partial, path);
    } finally {
      rmSync(partial, { force: true });
    }
    return path;
  });
}

const under = (folder: string, files: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(files).map(([name, content]) => [
      `${folder}/${name}`,
      content,
    ])
  );

export const jsonFile = (report: Report) => ({
  'report.json': `${JSON.stringify(report, null, 1)}\n`,
});
export const csvFiles = (report: Report) => under('csv', csv(report));
export const benchmarkFiles = (scope: Scope, work: Activity) =>
  under(
    'benchmark',
    Object.fromEntries(
      PROFILES.flatMap((profile) => {
        const made = benchmark(scope, work, profile);
        return made ? [[`${profile}.json`, `${JSON.stringify(made)}\n`]] : [];
      })
    )
  );
export const reportFiles = (report: Report) => ({
  'report.md': markdown(report),
  'coverage.md': coverageMarkdown(report),
  ...jsonFile(report),
  ...csvFiles(report),
});
export const hybridFiles = (made: HybridReport, scope: Scope) => ({
  'hybrid.md': hybridMarkdown(made, scope),
  'hybrid.json': `${JSON.stringify({ window: scope.window, ...made }, null, 1)}\n`,
  ...under('csv', tablesCsv(made.tables)),
});

/** Both reports and the coverage in one file, naming no machine and no
 * project: the form that may leave this machine. */
export const publishedReport = (
  report: Report,
  hybrid: HybridReport,
  scope: Scope
): string =>
  [
    '<!-- Written by `homelab workload --publish`; edits are overwritten. -->\n\n' +
      hybridMarkdown(hybrid, scope),
    markdown(report),
    coverageMarkdown(report),
  ].join('\n---\n\n');
