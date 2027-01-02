Feature: A pull request reaches a release with nobody attending
  Most changes are made by agents, many at once. Pull requests run no checks
  and never block a merge (optimistic CI/CD): a ready pull request is
  squash-merged immediately, and the merge is checked asynchronously on main
  and released.

  Scenario: CI never runs on pull requests and one gate stands for every job on main
    Pull requests run no checks. On main, the gate job runs after every other
    job, queues failures as issues, and gates the release without blocking any
    merge.
    Then the "CI" workflow does not run on "pull_request"
    And every other job of the "CI" workflow is needed by its "gate" job
    And its "gate" job runs whatever became of them
    And its "gate" job runs "all(.[]; .result == \"success\" or .result == \"skipped\")"

  Scenario: A run of CI on main is never cut short
    A run that is cut short on main releases nothing, so merges that follow
    one another closely would never be released.
    Then the "CI" workflow never cancels a run in progress

  Scenario: Every pull request from a branch of the repository merges itself immediately
    Ready pull requests from this repository are squash-merged without waiting
    for checks; nothing polls for pull requests to merge.
    Then the "Auto-merge" workflow runs on "pull_request"
    And the "Auto-merge" workflow runs on "pull_request" only when one is:
      | opened           |
      | synchronize      |
      | reopened         |
      | ready_for_review |
    And its "merge" job runs "gh pr merge --squash"
    And no step of the "Auto-merge" workflow runs "gh pr merge --auto"
    And the "Auto-merge" workflow's "catch-up" job needs "merge"
    And the "Auto-merge" workflow's "catch-up" job uses "./.github/workflows/catch-up.yml"

  Scenario: A merge that started no checks on main gets them, and its release
    A merge made with a workflow's own token starts no workflow. Catch-up runs
    after each auto-merge, after Pins and Renovate, after a release, and on a
    half-hour schedule to start CI on main when its newest commit has no run.
    That run, started with the same token, starts no release when it ends, so
    its last job starts the release.
    Then the "Catch up main" workflow runs on "schedule"
    And its "reconcile" job runs "gh workflow run ci.yml"
    And its "reconcile" job runs "MAIN_CI_STALE"
    And the "CI" workflow runs on "push"
    And the "CI" workflow runs on "workflow_dispatch"
    And the "CI" workflow does not run on "pull_request"
    And its "gate" job runs "gh workflow run release.yml"
    And the "Release" workflow runs on "workflow_dispatch"
    And the "Release" workflow follows the "CI" workflow
    And the "Release" workflow's "queue" job runs "gh workflow run catch-up.yml"
    And the "Pins" workflow's "catch-up" job uses "./.github/workflows/catch-up.yml"
    And the "Renovate" workflow's "catch-up" job uses "./.github/workflows/catch-up.yml"

  Scenario Outline: With <runs> on main's newest commit, catching up starts <started>
    GitHub can accept a run and never start it, with nothing in front of it.
    Another run starts at once, so one that has not started within 20 minutes
    counts as none. A run that failed waits for a fix, not for another run.
    Given main's newest commit has <runs>
    When the "Catch up main" workflow starts what main is missing
    Then it starts <started>

    Examples:
      | runs                                       | started |
      | no run of CI                               | CI      |
      | a run of CI that has waited for 5 minutes  | nothing |
      | a run of CI that has waited for 25 minutes | CI      |
      | a run of CI that started 25 minutes ago    | nothing |
      | a run of CI that failed 25 minutes ago     | nothing |

  Scenario Outline: With CI passed and <release>, catching up starts <started>
    The release of a commit can be left waiting in the same way.
    Given main's newest commit has a run of CI that passed 30 minutes ago
    And there is <release>
    When the "Catch up main" workflow starts what main is missing
    Then it starts <started>

    Examples:
      | release                                         | started     |
      | no run of Release                               | the release |
      | a run of Release that has waited for 5 minutes  | nothing     |
      | a run of Release that has waited for 25 minutes | the release |
      | a run of Release that started 1 minute ago      | nothing     |
      | a release of that commit                        | nothing     |

  Scenario: The issues a merged pull request fixes are closed
    A merge made with a workflow's own token does not close the issues its
    pull request names with "Fixes".
    Then the "Catch up main" workflow runs on "schedule"
    And its "reconcile" job runs "gh issue close"
    And its "reconcile" job runs "closingIssuesReferences"

  Scenario: A pull request a workflow opens merges itself without PR checks
    Then the "Pins" workflow runs on "schedule"
    And no step of the "Pins" workflow runs "gh workflow run ci.yml"
    And no step of the "Pins" workflow runs "gh pr merge --auto"
    And its "pin" job runs "gh pr merge --squash"
    And no step of the "Renovate" workflow runs "gh workflow run ci.yml"
    And no step of the "Renovate" workflow runs "gh pr merge --auto"
    And the "Renovate" workflow's "merge" job runs "gh pr merge --squash"

  Scenario: Hourly pin updates preserve an unchanged branch and refuse to overwrite a concurrent push
    When the "Open the pull request" step of the "Pins" workflow is read
    Then it runs "git write-tree" before "git commit"
    And it runs "git ls-remote" before "git push --force-with-lease"
    And it runs "gh pr create" before "already has the same update under review"

  Scenario: A failed VM test keeps its evidence
    Then the "Ubuntu VM" workflow runs on "workflow_dispatch"
    And its "vm" job keeps "~/homelab-vm-evidence/fleet-vm-*/vm/*.log" when it fails

  Scenario Outline: Finishing the release <finished> while <published> is out makes <latest> the latest
    A re-run can finish an earlier release after a later one was published. A
    fleet that follows the latest release would be offered the earlier one.
    Given the published releases are "<published>"
    When the "Release" workflow's "Tag and release" step finishes "<finished>"
    Then it publishes "<finished>" with "<flag>"

    Examples:
      | finished | published      | latest           | flag           |
      | v1.10.0  | v1.9.0 v1.8.0  | that release     | --latest=true  |
      | v1.9.0   | v1.10.0 v1.8.0 | no other release | --latest=false |
      | v1.0.0   |                | that release     | --latest=true  |
