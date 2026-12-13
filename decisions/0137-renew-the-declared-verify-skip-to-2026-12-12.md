# 0137 — Renew the declared-verify skip to 2026-12-12

- **Status:** accepted
- **Date:** 2026-12-09
- **Decided by:** the ruling recorded as
  `20-watts-was-enough-declared-verify-fourth-renewal` (paraphrased: renew
  the skip to the renewal day plus three days, category B, with a reason
  naming issue 1385 as open at the read; the engine was ordered to fix 1385
  with a dated slice so that this renewal is the last).
- **Authority:** the `declaredVerify` entry of
  `scripts/dated-exceptions.json`, the reason text in
  `scripts/declared-verify-npm.mjs`, and the date-pinned tests in
  `scripts/engineering-policy.test.mjs`. No claim, principle or status
  changes.
- **Supersedes in part:**
  [0136](0136-keep-exception-end-days-where-the-deadline-scan-reads-them.md)
  item 5, the end day 2026-12-11.

## Context

Decision 0136 item 5 renewed the declared-verify skip to 2026-12-11. The
skip lets `scripts/declared-verify-npm.mjs` skip the npm step of the
engine's declared-verify stage; it waits for the engine fix tracked as
Praetor issue 1385. Issue 1385 was open when read on 2026-12-09.

The skip was renewed before on 2026-10-21, 2026-10-25 and 2026-12-08. This
is the fourth renewal. The engine fix is now scheduled as a dated slice.

## Decision

1. The skip ends on **2026-12-12**. The script returns "expired" from
   2026-12-13. The interval is three days from the renewal day 2026-12-09,
   category B.
2. This renewal is meant to be the last. The skip is removed in the engine
   pin bump that carries the fix for issue 1385.
3. Every other part of decision 0136 item 5 stands.

## Consequences

- `scripts/declared-verify-npm.mjs` skips the npm step until 2026-12-12
  inclusive.
- If the engine fix has not landed by 2026-12-13, runs that reach the
  declared-verify stage fail until the fix lands or another record decides a
  new date.
- For the current engine, the pre-push gate reports the declared-verify
  stage as not applicable (the repository tracks a `go.mod`), so the skip
  does not change that gate's outcome here.

## Alternatives considered

- **Let the skip lapse on 2026-12-11.** Runs that reach the stage would
  fail until the engine fix lands.
- **A longer renewal.** Category B allows three days; a longer interval
  would need another category and hides the open issue longer.
