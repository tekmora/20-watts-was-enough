# 0135 — Extend the reuse-lint skip to 2026-12-17

- **Status:** accepted
- **Date:** 2026-12-07
- **Decided by:** the ruling recorded as
  `20-watts-was-enough-reuse-lint-skip-expired` (paraphrased: extend the skip
  to 2026-12-17 as a ten-day exception, then make the repository conform to
  REUSE as its own unit, with the maintainer's licensing review, before that
  date).
- **Authority:** the `reuse-lint` entry of `generatedHookJobSkips` in
  `scripts/validate-engineering-policy.mjs`, its date-pinned test in
  `scripts/engineering-policy.test.mjs` and the comment in
  `lefthook-local.yml`. No claim, principle or status changes.
- **Supersedes in part:**
  [0095](0095-pin-the-praetor-engine-and-refresh-the-adoption.md) item 7,
  the end date 2026-11-30.

## Context

Decision 0095 item 7 let `lefthook-local.yml` skip the engine-rendered
`reuse-lint` pre-commit job until 2026-11-30. The validator refuses the skip
from the following day. The same item named REUSE conformance a separate unit,
due before that date. That unit did not land.

From 2026-12-01 `npm run validate:policy` therefore reported
`lefthook-local.yml: the skip of pre-commit command reuse-lint ended on
2026-11-30`. That check runs inside `npm test`, so `npm test` and with it
the pre-push gate failed on every branch, whatever the change. The CI command
`npm run check:impact-common` runs the same check.

## Decision

1. The skip ends on **2026-12-17**. The validator refuses it from
   2026-12-18. The interval is ten days, category C in the scheme the dated
   exceptions of `.standards.yaml` use, as for the `job-timeout` entry
   renewed the same day.
2. Issue #576 carries the REUSE conformance work: annotations through a
   `REUSE.toml`, the four licence texts in `LICENSES/` renamed to SPDX
   identifiers, and removal of the skip. It is a licensing change and needs
   the maintainer's licensing review. It is due before 2026-12-17.
3. Every other part of decision 0095 item 7 stands.

## Consequences

- `npm run validate:policy` passes until 2026-12-17 inclusive.
- If issue #576 has not merged by 2026-12-18, every gate fails again until it
  lands or another record decides a new date.
- The hook test pins both edges: the skip passes on 2026-12-17 and fails on
  2026-12-18.

## Alternatives considered

- **Make the repository REUSE-conformant in this change.** A licensing change
  across about 1,500 files needs its own review. Meanwhile every push would
  stay blocked.
- **Re-adopt the engine at a newer pin.** Praetor issue 1244, which asked the
  engine to stop rendering `reuse-lint` when `reuse-gate` is declined, is
  closed. Whether the current engine still renders the job is unverified. The
  pending re-adoption (pull request #412) has conflicts with main.
