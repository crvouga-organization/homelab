import { expect } from 'bun:test';
import {
  bumpFor,
  bumpVersion,
  decide,
  latestTag,
  type Bump,
  type Decision,
  type Git,
} from '../../../bootstrap/release-version';
import { steps } from '../../support/gherkin';
import { part, type BootstrapWorld } from './world';

export const releaseVersion = steps<BootstrapWorld>();
const { Given, When, Then } = releaseVersion;

/** Every `"quoted"` value of a list written in a step. */
const quoted = (text: string): string[] =>
  [...text.matchAll(/"([^"]*)"/g)].map((match) => match[1]!);

// ── The version of a release ─────────────────────────────────────────────

const release = part(() => ({
  tags: [] as string[],
  /** The release tags HEAD itself carries. */
  head: [] as string[],
  /** Release tags that have no GitHub Release. */
  unfinished: [] as string[],
  released: false,
  messages: [] as string[],
  bump: undefined as Bump | undefined,
  version: undefined as string | undefined,
  latest: undefined as string | null | undefined,
  decision: undefined as Decision | undefined,
}));

/** git as the release sees it: its tags, whether HEAD is in the last
 * release, and the commit messages since.
 */
export const releaseGit =
  (world: BootstrapWorld): Git =>
  (args) => {
    const state = release(world);
    const [command] = args;
    if (command === 'tag')
      return (args.includes('--points-at') ? state.head : state.tags).join(
        '\n'
      );
    if (command === 'merge-base') return state.released ? '' : null;
    if (command === 'log')
      return state.messages.map((message) => `${message}\n\0`).join('\n');
    return null;
  };

When(/^these commits are released: (.+)$/, (world, commits: string) => {
  release(world).bump = bumpFor(quoted(commits));
});

When('a commit with this message is released:', (world, message: string) => {
  release(world).bump = bumpFor([message]);
});

Then('the bump is {string}', (world, bump: string) => {
  expect(release(world).bump).toBe(bump as Bump);
});

When(
  'the release {string} is given a {string} bump',
  async (world, tag: string, bump: Bump) => {
    await world.attempt(() => {
      release(world).version = bumpVersion(tag, bump);
    });
  }
);

Then('the next version is {string}', (world, version: string) => {
  expect(release(world).version).toBe(version);
});

Given(/^git lists the tags (.+), newest first$/, (world, tags: string) => {
  release(world).tags = quoted(tags);
});

Given('git lists no tags', (world) => {
  release(world).tags = [];
});

Given('HEAD is already in the last release', (world) => {
  release(world).released = true;
});

Given(
  /^HEAD carries the tag "([^"]+)", (with|without) its GitHub Release$/,
  (world, tag: string, finished: string) => {
    const state = release(world);
    state.head = [tag];
    state.released = true;
    if (finished === 'without') state.unfinished.push(tag);
  }
);

Given(/^the commits since the last tag are (.+)$/, (world, commits: string) => {
  release(world).messages = quoted(commits);
});

When('the last release is looked up', (world) => {
  release(world).latest = latestTag(releaseGit(world));
});

Then('the last release is {string}', (world, tag: string) => {
  expect(release(world).latest).toBe(tag);
});

Then('there is no last release', (world) => {
  expect(release(world).latest).toBeNull();
});

When('the release is decided', (world) => {
  const state = release(world);
  state.decision = decide(
    releaseGit(world),
    (tag) => !state.unfinished.includes(tag)
  );
});

Then('the run fails, because releasing was never seeded', (world) => {
  const decision = release(world).decision!;
  expect(decision.release ? undefined : decision.setup).toBe(true);
});

Then('nothing is released', (world) => {
  expect(release(world).decision!.release).toBe(false);
});

Then('the reason given mentions {string}', (world, text: string) => {
  const decision = release(world).decision!;
  expect(decision.release ? undefined : decision.reason).toContain(text);
});

Then('nothing is released, because {string}', (world, reason: string) => {
  expect(release(world).decision).toEqual({ release: false, reason });
});

Then(
  'the version {string} is released, after {string}',
  (world, version: string, previous: string) => {
    expect(release(world).decision).toEqual({
      release: true,
      version,
      previous,
    });
  }
);
