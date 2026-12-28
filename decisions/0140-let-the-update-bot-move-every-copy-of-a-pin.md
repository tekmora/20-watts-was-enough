# 0140 — Let the update bot move every copy of a pin

- **Status:** accepted
- **Date:** 2026-12-24
- **Decided by:** the coordination order `20w-renovate-lockstep-pins-20261223`
  (paraphrased: repair the cause of the failing update pull requests, not each
  pull request; let the bot move every copy and the checksum together).
- **Authority:** `renovate.json`, `scripts/lib/renovate-lockstep.mjs`,
  `scripts/approved-action-pins.yml`, `.github/workflows/ci.yml`,
  `.github/workflows/codeql.yml`, `.github/workflows/labeler.yml` and
  `scripts/pin-lockstep.test.mjs`. No pinned version changes.
- **Extends:** [0139](0139-read-approved-action-buildx-and-buildkit-pins-from-one-file.md),
  which gave the action, Buildx and BuildKit pins one source, and
  [0097](0097-keep-workflow-tool-versions-out-of-the-action-update-group.md).
- **Supersedes in part:**
  [0115](0115-move-the-renderer-lock-to-buildx-0-38-1-and-let-the-update-bot-carry-it.md).
  Item 3: since 0139 the policy check compares the workflows with the lock, not
  with one fixed value. Item 4: a package rule now gives Buildx its own branch, and the
  note names other files.

## Context

Three update pull requests failed because each moved some copies of a pin and
left others behind:

- **#625, actions.** The bot moved the workflows but not the approved commits.
- **#623, Trivy and Buildx.** The bot raised `TRIVY_VERSION` and left
  `TRIVY_SHA256` on the old archive. It put the Buildx entry of the renderer
  lock into the same branch, while the workflow inputs went to another one.
- **#622, images.** A Node or Python release sat in one batch with unrelated
  images. The runtime version is also bound in locks and experiment contracts
  that the bot does not edit, so the whole batch failed.

## Decision

1. The bot's `github-actions` manager also reads
   `scripts/approved-action-pins.yml`, so the list and the workflows move in
   one branch.
2. `TRIVY_VERSION` holds the release tag. A custom manager with the
   `github-release-attachments` data source moves it together with the
   checksum of the same archive.
3. Two package rules after all grouping rules set `groupName` to `null`:
   one for Buildx, one for Node and Python version updates. Runtime image
   digests stay in the image batch.
4. `npm run validate:policy` refuses a `renovate.json` without exactly these
   managers and rules, and a Trivy pin outside the shape the manager reads. In
   `ci.yml` only the install step may use the pin in a script, its script must match a fixed text, and its
   job may set no option that could skip the script or ignore its failure. It
   also refuses `enabledManagers`, and a disabled package rule or an
   `ignoreDeps` entry that names one of these updates or an approved action.
5. The job that runs Trivy writes no shared Go cache, and the policy check keeps
   it so. It also keeps the labeler, the planner and the Go analysis without one.

## Consequences

- An update of an action or of Trivy arrives with every copy the policy check
  compares.
- The check proves that workflows and list agree. It does not prove that a
  person reviewed the new commit: a bot pull request can satisfy it alone, and
  the pull request stays the review point.
- CI runs a proposed Trivy release, like a proposed action, before a person has
  reviewed it. The checksum shows which archive ran, not that it is safe. The
  job runs on a hosted runner. Its token can only read repository contents, the
  checkout keeps no credential and no repository secret reaches the job. The
  job writes no Go build cache, because later jobs of the same pull request would
  build from it. Three jobs also restore none: the labeler, which can write to
  issues and pull requests, the Go analysis, which can write security events, and
  the planner, which selects the gates.
- These limits do not contain a hostile scanner. It could change files, tools and
  images that later steps of its own job use, and may be able to write other cache
  entries of the pull request. A changed scanner could also report its own scan as
  clean. A reviewer of such a pull request must not take its green checks as
  evidence for the scanner.
- A Buildx release still needs hand work: the contract values and digests
  derived from the lock, one test hash and the recorded book. A Node or Python
  release still needs its bound copies moved. Each now waits in its own pull
  request.
- The check does not model every option of the bot. It does not find a disabled
  rule that covers one of these updates through a pattern, a manager or a file
  name, an ignored path, a version limit in another rule, a top-level
  `enabled: false`, or a second manager for the same pin.
- A new grouping rule must stand before the two `null` rules, even when it
  cannot match their updates.

## Alternatives considered

- **Drop the approved list and require a full commit only.** A new or swapped
  action would then pass without a second place to change.
- **A custom manager that edits JavaScript literals.** It would need a pattern
  for each copy in the checks and tests.
- **Fetch the Trivy checksum file during the job.** The archive and its
  checksum would then come from one source at run time, which removes the pin.

## Verification and disclosure

Renovate 45.49.8 with `--platform=local --dry-run=lookup` ran on 2026-12-24
with this `renovate.json`, on a copy of the files that hold these pins and
with four managers enabled: `github-actions`, `custom.regex`, `dockerfile`
and `nodenv`. It proposed Trivy v0.77.0 with a new checksum in one
update, the action list and the workflows on `renovate/github-actions`, the
renderer lock and the workflow inputs on `renovate/buildx-0.x`, and Node and
Python on branches of their own. The hosted bot has not yet run with it.

`scripts/pin-lockstep.test.mjs` plants weakened configurations and Trivy lines
outside the shape the manager moves. A well-formed checksum of another
release passes the policy check; the CI job compares the checksum with the
archive it downloads and stops.

AI assistance wrote the change, the tests and this record. The checks named
above verified the result.
