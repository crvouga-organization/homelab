# Releasing

Every merge to `main` is a release: one immutable GitHub Release of this
repository, with an attested tarball. There is no npm package. Workers
install releases straight from GitHub and check, before they run anything,
that the tarball is the one this repository's Release workflow built.

## What a release holds

| Asset                                | What it is                                                                                 |
| ------------------------------------ | ------------------------------------------------------------------------------------------ |
| `homelab-X.Y.Z.tar.gz`               | Every tracked file of the commit, under `homelab-X.Y.Z/`, with `package.json` stamped      |
| `SHA256SUMS`                         | The tarball's digest                                                                       |
| `homelab-X.Y.Z.tar.gz.sigstore.json` | The build-provenance attestation of that digest (also stored by GitHub for the repository) |

`package.json` in the tarball carries the version, the commit (`gitHead`) and
its date (`gitCommittedAt`); [`src/package-info.ts`](../src/package-info.ts)
reads them, so a worker converges to exactly the commit its release names. The
tarball is deterministic ([`bootstrap/release-pack.sh`](../bootstrap/release-pack.sh)):
the same commit and version always give the same bytes and the same digest.

Verify a release by hand:

```sh
gh release download vX.Y.Z --repo crvouga-organization/homelab
sha256sum -c SHA256SUMS
gh attestation verify homelab-X.Y.Z.tar.gz --repo crvouga-organization/homelab \
  --signer-workflow crvouga-organization/homelab/.github/workflows/release.yml
```

## How a release is made

When CI passes on `main`, the [Release workflow](../.github/workflows/release.yml)
picks the next version from the commits since the newest `vX.Y.Z` tag
([`bootstrap/release-version.ts`](../bootstrap/release-version.ts)):

| Commits since the last tag                     | Bump                                 |
| ---------------------------------------------- | ------------------------------------ |
| any `feat!:`, `fix(x)!:` or `BREAKING CHANGE:` | major (minor while the major is `0`) |
| otherwise any `feat:`                          | minor                                |
| otherwise                                      | patch                                |

It packs the commit once, then checks that same tarball against its digest,
unpacks it, installs its locked dependencies and runs `homelab --version` and
`homelab state --example` on Node 22 and 24
([`bootstrap/release-smoke.ts`](../bootstrap/release-smoke.ts)). Only then is
it attested (`actions/attest-build-provenance`, pinned by commit), tagged and
attached to a draft release, and the draft is published. Immutable releases
are on for this repository, so publishing freezes the tag and the assets.
Notes come from the Conventional Commits since the last release
([`bootstrap/release-notes.ts`](../bootstrap/release-notes.ts)); a commit
whose change restarts T3 on the workers says so in a `Worker-Restart: <reason>`
footer, and the notes list it first.

Merges that land while a release runs wait, and the newest one releases
everything since the last tag. The real machines (the
[Ubuntu VM test](../.github/workflows/vm.yml), the
[tailnet test](../.github/workflows/tailnet.yml) and the fresh workers of the
[Nightly workflow](../.github/workflows/nightly.yml)) do not hold a release; a
failure there is queued as an issue. How workers pick up a release, canaries
first, is tracked in the overhaul issue (#842).

## When a release fails

A failure before publication leaves the last release as the newest. A re-run
at the same commit finishes what was left: it pushes a missing tag, finishes a
draft release, and accepts a published one only when it holds the same
tarball. The failed job opens or
updates one issue, `CI failure: publish / <job>`, and the next release that
passes that job closes it. `gh run list --workflow release.yml` finds the
run. A failed VM test keeps its redacted results and the guest's logs as an
artifact of its run (`gh run download <run>`). The next passing release publishes everything
since the last tag. The same holds for CI on `main`, which the release waits
for. CI on `main` is the release tier: every job is stopped after five
minutes, and a stopped job fails and is queued like any other.

A pull request is merged by a workflow, and a merge made with a workflow's
own token starts no CI on `main`. [`catch-up.yml`](../.github/workflows/catch-up.yml)
starts it when the newest commit on `main` has no run: each time a pull
request opens (called by `auto-merge.yml`), on a half-hour schedule, after
the hourly Pins and Renovate workflows, and after a release. GitHub does not
keep to a half-hour schedule, so those other runs start catch-up as well.
When the anchor follows releases and the fleet declares the
`github-actions-token` secret (a token with `actions: write` on this
repository), the anchor starts catch-up itself at each release look when
main has moved past the newest release, so the last merge of a day does not
wait for the next pull request or schedule. Without that secret the anchor
dispatches nothing and the other starts stand.
GitHub can also accept a run and never start it. A run of CI or Release that
has not started within 20 minutes therefore counts as none, and catch-up
starts another. A commit that has had no CI run for more than 45 minutes is
reported as `MAIN_CI_STALE` when catch-up starts that run. A run started that
way starts no workflow when it ends either, so its last job starts the
release once every job passed. With an `AUTO_MERGE_TOKEN` secret (a
maintainer's token) the merge itself starts CI and the release at once.

## When a pin update cannot open a pull request

If GitHub reports that Actions cannot create pull requests, check the
repository's Actions workflow permissions and the organization policy.
The repository setting for creating and approving pull requests applies to
every workflow with the necessary write permission. Alternatively, give
`PINS_TOKEN` access to this repository with contents and pull requests
write permissions. Renovate shares this secret and needs issues and
workflows write access for its full set of updates.

Run Pins again after restoring access. If the proposed tree is unchanged,
the workflow reuses the existing branch and opens the missing pull request.
An open pull request with the same tree keeps its checks.

## One-time setup

Releases count from the newest `vX.Y.Z` tag; a repository with none releases
nothing until one is pushed by hand (`git tag v0.1.0 && git push origin v0.1.0`).
Turn on immutable releases once, in the repository settings or with
`gh api -X PUT repos/OWNER/REPO/immutable-releases`.
