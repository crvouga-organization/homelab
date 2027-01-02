# Working on homelab

Use **manager** (one macOS machine) and **workers** (Ubuntu). Read
[README.md](README.md) first, starting with “How you use it”, “What it
assumes” and the section for your change. See “Repository layout” and
“Develop” for setup and CI. Check `gh run list --branch main` before work.
Fix failing main workflows by PR and prioritize queued release/night failures.

## Find the change before editing

From the repo root, substitute a distinctive product term, config key or
check ID. Start with matching filenames, then read the relevant scenarios
and adjacent steps. Try another spelling if nothing matches.

```sh
git grep -ilF -e litestream -- 'features/*.feature' 'ansible/*policy.json' 'ansible/*lock.json' src schema docs
git ls-files '*litestream*'
```

For proposed repo-relative paths, ask the existing PR planner which areas
to test. Run e.g. `bun test features/state` while iterating. Shared imports
and unknown paths can select everything. Docs may select nothing.

```sh
bun -e 'import {planTier} from "./.github/scripts/affected"; console.log(planTier("pr", ["src/state/litestream.ts"]).features.join(" "))'
```

Use available PR metadata to spot duplicate work. For local work, list branch
names and compare a relevant peer's committed changes against your planned
paths, including shared policy, schema, registry and step files.

```sh
git worktree list --porcelain | sed -n 's|^branch refs/heads/||p'
git diff --name-only "origin/main...refs/heads/PEER" -- src/state schema features/state
```

Replace `PEER` and the paths. Coordinate or split overlapping edits.
These are hints only. Branches may be stale, detached worktrees and
uncommitted edits are invisible, and a missing base or failed diff leaves
overlap unknown. Leave other worktrees alone.

## Boundaries

- Consumers pin the published command in their own project with `fleet.json`.
  Machines fetch fleet-owned checkouts of its commit (`src/package-info.ts`).
  Never depend on a developer clone, invocation directory or package location,
  or write those paths to machines. No library API, `main` or `exports`
  (`features/rules/package.feature`). Request a command for new consumer needs.
- Consumer agents request changes by public issue only. Keep `package.json`
  bugs, CLI help and `support` in `src/cli/agent-guide.ts` aligned. Never track
  fleet identities (accounts, emails, hosts, domains, tailnets or consumer
  repos), including from issues. Read configuration via `src/fleet-config.ts`
  (`features/rules/identity.feature`).
- Declare machine changes in builtin Ansible tasks or mise pins. TypeScript
  refuses conflicts and measures results only. Pin each version or digest
  once in `mise.toml`, `mise.lock`, Ansible policy JSON, monitoring lock JSON
  or `ansible/uv.lock`. Global mise belongs to homelab, project tools to
  project mise. Add no exceptions to `features/rules/declared.feature` or
  `docs/declared.md`.
- Migrate managed text, unit names, launchd labels, state paths and ownership
  markers. Check ownership by marker text alone.
- The bucket is authoritative. Keep non-Git manager state in `src/state/`
  documents via `mutateState` or `refresh` then `push` (see `docs/state.md`).
  No new home files. Pass bucket credentials by environment to every command
  (`src/state/connection.ts`). Only the CLI reads state or locates `fleet.json`.
  Node launchers and worker probe use the installed copy and must never
  import `bun:sqlite`, even indirectly.
- Read secrets by purpose via `src/secrets.ts`. Keep them out of argv, reports,
  logs and fleet configuration. Diagnostics are read-only with stable check
  IDs and structured remedies. Never serialize raw subprocess output,
  environment, SSH config or auth responses.
- Keep CLI names short and flat. Add flags, no aliases, groups or retired
  commands (`fleet-*`, `sync`, `t3-apply`, `t3-reconcile`, `converge-local`,
  `accounts`).
- T3 Code alone installs, updates and signs in coding agents locally. No
  agent pins, profiles, launchers, provider settings or traffic through
  homelab. Only retire proxy leftovers in `ansible/macos/manager.yml` and
  `ansible/ubuntu/tasks/retire-cli-proxy.yml`.

## Verify and ship

- Read [features/README.md](features/README.md) before writing tests.
  All TypeScript tests are Gherkin scenarios with product language, inputs
  and expectations in the feature, mechanics in steps. Only area
  `features.test.ts` runners. Inject every subprocess, use `examples/fleet.json`
  without its bucket and never contact a real machine.
- Run `bun run check` before pushing. For bootstrap changes also run
  `HOMELAB_TEST_FRESH_BOX=1 bun test features/fresh-box` from the commit
  under test (disposable Ubuntu over SSH, nightly in CI).
- Add new feature areas to `WEIGHT` in `.github/scripts/affected.ts`. Move
  slow checks to slower tiers. Never extend job limits (release 5 minutes,
  nightly 30).
- Open ready PRs with Conventional Commits titles. Pull requests run no checks
  and squash-merge immediately (`features/rules/pull-requests.feature`); main
  CI and release run asynchronously after merge.
  File issues for findings left unfixed.
