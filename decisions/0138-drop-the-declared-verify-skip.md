# 0138 — Drop the declared-verify skip

- **Status:** accepted
- **Date:** 2026-12-09
- **Decided by:** the ruling recorded as
  `20-watts-was-enough-declared-verify-drop-20261212` (paraphrased: drop the
  skip instead of a fifth renewal, because the pinned engine never runs the
  stage it covers in this repository; `make verify-all` calls the npm scripts
  directly again).
- **Authority:** the `test` and `build` targets of `Makefile`,
  `scripts/dated-exceptions.json`, its loader in
  `scripts/lib/engine-file-exceptions.mjs`, and the policy tests in
  `scripts/engineering-policy.test.mjs`. No claim, principle or status
  changes.
- **Supersedes in part:**
  [0137](0137-renew-the-declared-verify-skip-to-2026-12-12.md) item 2 (the
  skip leaves with the engine pin bump that carries the fix for Praetor issue
  1385) and
  [0136](0136-keep-exception-end-days-where-the-deadline-scan-reads-them.md)
  items 1 and 3, only where they name the `declaredVerify` entry and the
  declared-verify script.

## Context

Since 2026-10-15 the npm steps of `make verify-all` run through
`scripts/declared-verify-npm.mjs`. That script skips a step only when the
gate's declared-verify stage sets `PRAETOR_GATE_DECLARED_VERIFY` and
`node_modules` is absent, because that stage ran `make verify-all` in a
worktree without dependencies (Praetor issue 1385). The skip carries a
category B end day and was renewed four times, last to 2026-12-12 by
decision 0137.

On 2026-12-09 two facts made the skip inert here:

- The pinned engine's pre-push gate reports `Declared Verification [N/A]`
  for this repository, because a tracked `go.mod` hands verification to the
  toolchain stages. The gate of pull request 583 at head `2bed0a61` shows it.
- Nothing in `.github/` or `lefthook.yml` sets
  `PRAETOR_GATE_DECLARED_VERIFY`, so the script only ever runs the npm step.

Praetor issue 1385 was still open, so a fifth three-day renewal would have
followed, for an exception that changes no outcome.

## Decision

1. `make verify-all` runs `npm run check`, `npm run test` and
   `npm run build` directly, as before 2026-10-15.
2. `scripts/declared-verify-npm.mjs` and its tests are removed.
3. `scripts/dated-exceptions.json` drops the `declaredVerify` entry; the
   loader accepts exactly `engineFiles` and `hookJobSkips`.
4. If a later engine runs the declared-verify stage here before issue 1385
   is fixed, the npm steps fail in that engine bump's own gate, before it
   merges. That pull request then decides between the engine fix and a new
   dated exception.

## Consequences

- The fleet deadline scan no longer lists a declared-verify row for this
  repository.
- Every other dated exception, its day and its category, stays as decided.
- The engine order that schedules the fix for issue 1385 stays open for
  repositories without a tracked `go.mod`.

## Alternatives considered

- **Renew the skip a fifth time, to 2026-12-15.** Category B allows three
  days; the skip would keep producing deadline findings every three days
  while guarding a stage that does not run here.
- **Let the skip lapse.** An expired entry would stay in the data file, and
  the deadline scan would report it each day.
