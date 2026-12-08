# 0136 — Keep exception end days where the deadline scan reads them

- **Status:** accepted
- **Date:** 2026-12-08
- **Decided by:** the ruling recorded as
  `20-watts-was-enough-deadline-scan-mjs-gap` (paraphrased: move the hook-job
  skip table into a JSON data file with one `expires` key per entry, read by
  the policy validator, and prove with a planted past date that both the
  validator and the fleet deadline scan see it; the scan itself learns
  JavaScript rows in a separate engine change), and the ruling recorded as
  `20-watts-was-enough-declared-verify-lapsed` (paraphrased: move the
  declared-verify skip into the same file and renew it for three days,
  category B, while Praetor issue 1385 stays open).
- **Authority:** `scripts/dated-exceptions.json`, its loader in
  `scripts/lib/engine-file-exceptions.mjs`, the readers in
  `scripts/validate-engineering-policy.mjs`, `scripts/audit-code-shape.mjs`,
  `scripts/declared-verify-npm.mjs` and
  `tooling/internal/docscheck/engine_files.go`, and their tests. No
  claim, principle or status changes.
- **Supersedes in part:**
  [0095](0095-pin-the-praetor-engine-and-refresh-the-adoption.md) items 7 and
  10 and [0135](0135-extend-the-reuse-lint-skip-to-2026-12-17.md), only where
  they name the place that holds the end days. Their days stay as decided.

## Context

The fleet deadline scan warns a few days before a dated exception ends. It
reads key-value rows such as `"expires": "2026-12-17"` in YAML, JSON, TOML
and Markdown files, Python comments and shell scripts. It reads no
JavaScript or Go.

This repository kept its end days in code:

- the skips of generated lefthook jobs, `lastDay` entries in
  `scripts/validate-engineering-policy.mjs`;
- the engine-file end day 2027-01-09 in
  `scripts/lib/engine-file-exceptions.mjs`;
- the same day again in `scripts/audit-code-shape.mjs` and
  `tooling/internal/docscheck/engine_files.go`;
- the end day of the declared-verify npm skip in
  `scripts/declared-verify-npm.mjs`, 2026-10-25.

The `reuse-lint` skip therefore ended on 2026-11-30 without a warning, and
every push failed from 2026-12-01 until decision 0135 moved the day. The
`job-timeout` entry in `.standards.yaml`, which the scan reads, was warned
three days ahead.

The declared-verify skip ended on 2026-10-25, also without a warning. Since
then each npm step of `make verify-all` fails instead of skipping when the
gate's declared-verify stage runs it without `node_modules`. The engine
currently marks that stage not applicable here, because the repository
tracks a `go.mod`: the pre-push gate of 2026-12-08 reports `Declared
Verification [N/A]` and never reached the expired skip. Praetor issue 1385,
the engine fix the skip waits for, was open on 2026-12-08.

## Decision

1. `scripts/dated-exceptions.json` holds every end day above, one
   `"expires": "YYYY-MM-DD"` row per entry: `declaredVerify` for the
   declared-verify npm skip, `engineFiles` for the engine-file day,
   `hookJobSkips` for each hook-job skip with its hook and job.
2. `scripts/lib/engine-file-exceptions.mjs` loads the file through the
   repository's strict JSON reader, which refuses repeated keys, and accepts
   only the listed keys and calendar days. A malformed file stops every
   JavaScript reader with its findings; no day is dropped silently.
3. The validator, the lint exceptions, the code-shape audit and the
   declared-verify script take their days from the loaded file. The Go
   documentation check keeps its constant; a test refuses any difference
   from the file.
4. A test pins the row form the scan reads: every end day stands on its own
   `"expires"` line.
5. The declared-verify skip is renewed to 2026-12-11: three days, category B,
   its third renewal after 2026-10-21 and 2026-10-25. Its reason names
   Praetor issue 1385 as open on 2026-12-08. The skip goes with the engine
   pin that carries that fix.

## Consequences

- The deadline scan lists the declared-verify skip, the `reuse-lint` skip,
  the pre-push `gate` skip and the engine-file day once this reaches main,
  and warns before each ends.
- A new dated skip or engine-file day goes into the JSON file; a date written
  in code is no longer the authority.
- Tests cover the repository file, fourteen malformed documents, four
  non-object values, a repeated key, a leap day and an empty skip list, six
  drifted documents for the Go constant, and the declared-verify script run
  with a past end day planted in the file.

## Alternatives considered

- **Teach the scan JavaScript and Go only.** That fixes the class for every
  repository and is ordered as a separate engine change. A reader of object
  literals in source code can match strings or comments, so this repository
  does not wait for it.
- **Keep the dates in code and add a calendar reminder.** A reminder outside
  the scan has no second barrier and failed once already.
