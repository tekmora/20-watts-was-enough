# 0141 — Run every required check on merge groups

- **Status:** accepted
- **Date:** 2026-12-24
- **Decided by:** fleet order to prepare each repository for a merge queue:
  add the `merge_group` trigger to every workflow that carries a required
  check, remove no check, loosen none and rename none (paraphrased).
- **Amends:** [0122](0122-run-pull-request-metadata-and-title-checks-on-pull-request.md)
  (triggers and steps of `pr-title.yml` and `labeler.yml`)

## Context

A merge queue builds a temporary commit from `main` and the queued pull
requests, and waits for every required check on that commit. GitHub reports
those checks only from workflows that have the
[`merge_group`](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#merge_group)
trigger; without it, the merge fails. `main` requires nine checks. The two
engine-written workflows already had the trigger. `ci.yml`, `codeql.yml`,
`labeler.yml` and `pr-title.yml` carry the other seven checks and did not.

## Decision

1. The four workflows trigger on `merge_group` for `main`.
2. CI treats a merge group like a push to `main`. It compares the merge-group
   commit with `merge_group.base_sha` and falls back to the full plan when that
   commit is missing or is no ancestor. The dependency review stays on the pull
   request, as it does for a push.
3. `PR title` and `Apply pull-request metadata` need a pull request. On a merge
   group their job reports success from one step that says the pull request
   decided the check. It is a step of the existing job, not a second job with
   the same name: GitHub counts a skipped required job as passed, so a second
   job could cover a failed check.
4. `npm run validate:policy` reads the required checks from
   `.github/rulesets/main.json`. Each one needs exactly one job with its name,
   and a `merge_group` trigger that is bare or names exactly `main` and
   `checks_requested`. The job may have a condition or need another job only
   when it runs with `if: always()`, because either one can skip it. It may
   not replace its shell, set `BASH_ENV`, use a container or continue on
   error, because each can report success without a passing script. A computed
   job name counts as a second match and is refused for the only one, as are a
   matrix and a called workflow: both change the reported name. The two
   engine-written workflows must keep their reviewed steps, compared by digest
   without the action versions.
5. The engine-written `praetor-api.yml` reads only the pull-request base. On a
   merge group it falls back to the newest release tag. The CI job
   `merge-group-api` runs the same gate against `merge_group.base_sha`, and
   `CI success` requires it on every merge group. The job goes away when the
   engine workflow reads the merge-group base itself.
   The engine check stays required, so its comparison with the release tag can
   still refuse a group that breaks the API since that tag: before v1, when no
   commit since the tag has a breaking marker with a non-empty `Migration:`
   footer; from v1 on, always. The comparison took 42 to 43 seconds in four runs
   with empty caches on four processors, and the engine job that runs it took 27
   to 81 seconds in twelve hosted runs, so the job keeps the 5-minute floor of
   [decision 0125](0125-bound-ci-jobs-by-measured-time.md).
6. The queue must use the setting
   [Only merge non-failing pull requests](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue#managing-a-merge-queue)
   (`ALLGREEN` in a ruleset). CI may run only the lanes a merge group's own
   changes select, so a passing group does not prove the group ahead of it.
   Without the setting, GitHub can merge a failed group under a passing one.

## Consequences

- This change does not turn the queue on. The queue rule belongs to the live
  ruleset and is set after this change is on `main`.
- Decisions 0043, 0048, 0052, 0054, 0062 and 0088 name a merge queue as a
  reason to look at them again. That point comes when the queue is on.
- The first merge-group run is the first proof that all nine names report.
  Until then only the workflow files and their policy tests are checked.
- A new required check without the trigger fails `npm run validate:policy`.
