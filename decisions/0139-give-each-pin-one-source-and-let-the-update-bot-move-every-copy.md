# 0139 — Give each pin one source and let the update bot move every copy

- **Status:** accepted
- **Date:** 2026-12-23
- **Decided by:** the coordination order recorded as
  `20w-renovate-lockstep-pins-20261223` (paraphrased: repair the cause of the
  failing update pull requests instead of each pull request; keep one source
  per pin that the checks read, or bot managers that move every copy and the
  checksum together, and plant a case where one copy lags).
- **Authority:** `scripts/approved-action-pins.yml`,
  `tooling/pdf-renderer/lock.json`, `renovate.json`,
  `scripts/lib/pin-authority.mjs`, `scripts/lib/renovate-lockstep.mjs` and
  `scripts/pin-lockstep.test.mjs`. No pinned version changes. No claim,
  principle or status changes.
- **Extends:** [0115](0115-move-the-renderer-lock-to-buildx-0-38-1-and-let-the-update-bot-carry-it.md),
  whose item 3 placed the approved Buildx value in the validator, and
  [0097](0097-keep-workflow-tool-versions-out-of-the-action-update-group.md)

## Context

Three update pull requests stood red at once because each moved some copies
of a pin and left others behind:

- **#625, actions.** The approved commit of each action was a literal in
  `scripts/validate-engineering-policy.mjs`, and the tests repeated it. The bot
  does not edit JavaScript, so every action update failed the policy check.
- **#623, Trivy and Buildx.** The bot raised `TRIVY_VERSION` and left
  `TRIVY_SHA256` on the old archive. It put the Buildx entry of the renderer
  lock into the same branch, while the workflow inputs went to another one.
- **#622, images.** A Node or Python release sat in one batch with unrelated
  images. The runtime version is also bound in locks and experiment contracts
  that the bot does not edit, so the whole batch failed.

## Decision

1. `scripts/approved-action-pins.yml` is the one list of approved action
   commits. The validator and its tests read it. The bot's `github-actions`
   manager reads it too, so the list and the workflows move in one branch.
   A line the reader does not recognise is a finding, and a list with a
   finding approves nothing.
2. `tooling/pdf-renderer/lock.json` is the one source of the Buildx version
   and the BuildKit image. The validator compares every Buildx step in every
   workflow with it. The Go check of the CLRS image contract compares with the
   same lock and no longer repeats the values.
3. `TRIVY_VERSION` holds the release tag. A custom manager with the
   `github-release-attachments` data source moves it together with the
   checksum of the same archive.
4. Two package rules after all grouping rules set `groupName` to `null`:
   one for Buildx, one for Node and Python version updates. Runtime image
   digests stay in the image batch.
5. `npm run validate:policy` refuses a `renovate.json` without these managers
   and rules, and a Trivy pin outside the shape the manager reads.

## Consequences

- An update of an action or of Trivy arrives complete.
- A pull request that changes an approved commit is still the review point. The
  check now proves that workflows and list agree; it does not prove that a
  person reviewed the new commit. A bot pull request can satisfy it alone.
- A Buildx release still needs hand work: the contract digests derived from
  the lock and the recorded book. A Node or Python release still needs its
  bound copies moved. Each now waits in its own pull request.
- Two engine-managed workflows, `praetor-api.yml` and `praetor-docs.yml`, keep
  their own pins and are outside the list, as before.

## Alternatives considered

- **Drop the approved list and require a full commit only.** A new or swapped
  action would then pass without a second place to change.
- **A custom manager that edits the JavaScript map.** It would keep the pin
  as code and need a pattern for each copy in the tests.
- **Fetch the Trivy checksum file during the job.** The archive and its
  checksum would then come from one source at run time, which removes the pin.

## Verification and disclosure

Renovate 45.49.8 with `--platform=local --dry-run=lookup` on this tree
proposes Trivy v0.77.0 with a new checksum in one update, the action list and
the workflows on `renovate/github-actions`, the renderer lock and the workflow
inputs on `renovate/buildx-0.x`, and Node and Python on branches of their own.
The hosted bot has not yet run with this configuration.

`scripts/pin-lockstep.test.mjs` plants one lagging copy at a time in each
direction: a workflow or the list for an action, each workflow copy or the
lock for Buildx and BuildKit. For Trivy it plants lines outside the shape the
manager moves. A well-formed checksum of another release passes this check;
the CI job compares the checksum with the archive it downloads and stops.
`tooling/internal/clrsfixture/image_builder_test.go` plants a lagging copy of
each builder value of the CLRS image contract.

AI assistance wrote the change, the tests and this record. The checks named
above verified the result.
