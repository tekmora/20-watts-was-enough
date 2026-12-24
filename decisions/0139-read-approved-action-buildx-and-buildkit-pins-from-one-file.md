# 0139 — Read approved action, Buildx and BuildKit pins from one file

- **Status:** accepted
- **Date:** 2026-12-24
- **Decided by:** the coordination order `20w-renovate-lockstep-pins-20261223`
  (paraphrased: keep one source per pin that the checks read).
- **Authority:** `scripts/approved-action-pins.yml`,
  `tooling/pdf-renderer/lock.json` and `scripts/lib/pin-authority.mjs`.
- **Supersedes in part:** item 1 of
  [0091](0091-derive-plain-version-copies-and-keep-reviewed-literals.md), for
  the Buildx version and the BuildKit image in the policy validator only.

## Decision

1. The validator reads approved action commits from the list file. The list
   stays a second place beside the workflows.
2. The validator compares Buildx and BuildKit values in the workflows with the
   renderer lock and holds no copy of its own.

## Consequences

One edit to the lock and the workflows now passes `npm run validate:policy`.
The BuildKit authority digest in `tooling/pdf-tools/contract.json` still has
to move by hand, and the pull request is the review point. npm, Node.js and
wheel literals keep the second key of 0091.
