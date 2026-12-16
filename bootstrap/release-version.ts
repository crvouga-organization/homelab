/**
 * Prints the version the Release workflow should publish for `HEAD`, or
 * nothing when there is nothing to release (the reason goes to stderr).
 *
 * The newest `vX.Y.Z` tag is the last release. Commits since it pick the
 * bump, Conventional Commits style:
 *
 *   `feat!:` / `BREAKING CHANGE:`  major (minor while the major is 0)
 *   `feat:`                         minor
 *   anything else                   patch
 *
 * A `HEAD` that already carries its release tag is released again when that
 * tag has no GitHub Release: a run that pushed the tag and then failed is
 * finished by any re-run of it, not only by re-running its failed jobs.
 *
 * Exits 1 when nothing can be released because there is no release tag to
 * count from (push the first one, `v0.1.0`, by hand), so the Release workflow
 * does not report a skipped release as a success.
 *
 *   bun bootstrap/release-version.ts
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import semver from 'semver';

export interface Git {
  /** Run git and return stdout, or null when it exits non-zero. */
  (args: string[]): string | null;
}

export type Decision =
  | { release: true; version: string; previous: string }
  | { release: false; reason: string; setup?: true };

function releaseTag(tag: string): boolean {
  const version = semver.valid(tag);
  return (
    version !== null && tag === `v${version}` && !semver.prerelease(version)
  );
}
const BREAKING_SUBJECT = /^\w+(\([^)]*\))?!:/;
const BREAKING_FOOTER = /^BREAKING[ -]CHANGE:/m;
const FEATURE = /^feat(\([^)]*\))?:/;

export type Bump = 'major' | 'minor' | 'patch';

export function bumpFor(messages: string[]): Bump {
  let bump: Bump = 'patch';
  for (const message of messages) {
    const subject = message.split('\n', 1)[0]!.trim();
    if (BREAKING_SUBJECT.test(subject) || BREAKING_FOOTER.test(message))
      return 'major';
    if (FEATURE.test(subject)) bump = 'minor';
  }
  return bump;
}

export function bumpVersion(tag: string, bump: Bump): string {
  if (!releaseTag(tag)) throw new Error(`Not a release tag: ${tag}`);
  return semver.inc(
    tag,
    bump === 'major' && semver.major(tag) === 0 ? 'minor' : bump
  )!;
}

function releaseTags(listed: string | null): string[] {
  return (listed ?? '')
    .split('\n')
    .map((tag) => tag.trim())
    .filter(releaseTag);
}

export function latestTag(git: Git): string | null {
  return (
    releaseTags(git(['tag', '--list', 'v*', '--sort=-v:refname']))[0] ?? null
  );
}

/** Whether the release tag has its GitHub Release. */
export type Finished = (tag: string) => boolean;

export function decide(git: Git, finished: Finished = () => true): Decision {
  const unfinished = releaseTags(
    git(['tag', '--list', 'v*', '--points-at', 'HEAD', '--sort=-v:refname'])
  ).find((tag) => !finished(tag));
  if (unfinished)
    return {
      release: true,
      version: unfinished.slice(1),
      previous:
        releaseTags(git(['tag', '--list', 'v*', '--sort=-v:refname'])).find(
          (tag) => tag !== unfinished
        ) ?? unfinished,
    };
  const tag = latestTag(git);
  if (!tag)
    return {
      release: false,
      setup: true,
      reason:
        'No vX.Y.Z tag to count from: push the first release tag (v0.1.0) once.',
    };
  if (git(['merge-base', '--is-ancestor', 'HEAD', tag]) !== null)
    return { release: false, reason: `HEAD is already in ${tag}.` };
  const log = git(['log', '--format=%B%x00', `${tag}..HEAD`]);
  if (log === null) throw new Error('Could not read release commit history.');
  const messages = log
    .split('\0')
    .map((message) => message.trim())
    .filter(Boolean);
  if (messages.length === 0)
    return { release: false, reason: `No commits since ${tag}.` };
  return {
    release: true,
    version: bumpVersion(tag, bumpFor(messages)),
    previous: tag,
  };
}

const system: Git = (args) => {
  const result = spawnSync('git', args, { encoding: 'utf8' });
  return result.status === 0 ? (result.stdout ?? '') : null;
};

/** Whether the tag has a GitHub Release, as `gh` sees it with the run's token. */
const hasGitHubRelease: Finished = (tag) =>
  spawnSync('gh', ['release', 'view', tag], { stdio: 'ignore' }).status === 0;

if (import.meta.main) {
  const decision = decide(system, hasGitHubRelease);
  const summary = process.env['GITHUB_STEP_SUMMARY'];
  const note = (line: string) => {
    if (summary) appendFileSync(summary, `${line}\n`);
  };
  if (decision.release) {
    console.error(`${decision.previous} -> v${decision.version}`);
    note(`Releasing v${decision.version} (after ${decision.previous}).`);
    console.log(decision.version);
  } else if (decision.setup) {
    console.error(`::error::${decision.reason}`);
    note(`**Nothing was released.** ${decision.reason}`);
    process.exitCode = 1;
  } else {
    console.error(decision.reason);
    note(`Nothing to release: ${decision.reason}`);
  }
}
