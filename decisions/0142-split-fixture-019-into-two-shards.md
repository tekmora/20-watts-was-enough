# 0142 — Split Fixture 019 into two shards

- **Status:** accepted
- **Date:** 2026-12-25
- **Partly supersedes:** [0107](0107-pack-short-workstation-fixtures.md), for Fixture 019 packing and its Python-runtime step condition only
- **Extends:** [0044](0044-shard-workstation-ci-without-splitting-test-authority.md) and [0066](0066-create-longer-workstation-matrix-jobs-first.md)

## Context

[Decision 0107](0107-pack-short-workstation-fixtures.md) grouped `fixture-019` into `short-fixtures` when its test step ran in 0 to 6 seconds. After Fixture 019 grew across FM-T01 and FM-T02, hosted run 51714536939 took 533 seconds for the packed `short-fixtures` job, whose limit is 600 seconds, and hosted run 51717413776 took 360 seconds for `fixture-019` alone. That job runs thirteen independent test files one after another in one Node process.

## Decision

1. Remove `fixture-019` from `"pack": "short"` in `tooling/internal/ciplan/workstation-catalogue.json` and replace it with two whole-file jobs in lane `workstation-fixture-019`: `fixture-019-shard-1` at creation rank 2 and `fixture-019-shard-2` at creation rank 3. Shift later jobs down by one rank with unchanged relative order (23 catalogue jobs).
2. Define two exact shard scripts in `package.json` with `--experimental-test-isolation=none --test-concurrency=1` and keep the aggregate `test:workstation:fixture-019` script:
   - `test:workstation:fixture-019:shard-1`: `runner.test.mjs`, `python-runtime.test.mjs`, `checkpoint.test.mjs` and `contract.test.mjs`.
   - `test:workstation:fixture-019:shard-2`: `t01-runner.test.mjs`, `t01-contract.test.mjs`, `t01-estimators.test.mjs`, `t01-generator.test.mjs`, `analysis.test.mjs`, `evaluator-agreement.test.mjs`, `promotion-evidence.test.mjs`, `scoring.test.mjs` and `simulator-boundaries.test.mjs`.
3. Register `experiments/workstation/fixture-019/python-runtime.test.mjs` in `tests` and `full_tests` of `experiments/workstation/manifests/fixture-019.json`, and extend shard policy in `scripts/validate-engineering-policy.mjs` to Fixture 019 (twelve allowlisted shard scripts, exact inventories and manifest coverage).
4. Condition the two locked Python and NumPy steps in `workstation-artifacts` (`.github/workflows/ci.yml`) on `contains(format(' {0}', matrix.scripts), ' test:workstation:fixture-019:shard-')`, so the scientific runtime follows both Fixture 019 shards and leaves `short-fixtures`.
5. Keep a cached Python environment that the other shard published first. Without `TWENTYW_FIXTURE_019_PYTHON` and with an empty cache, both shards build it at the same time.
6. Remove or weaken no Fixture 019 test, and change no seed, timeout, concurrency cap, memory limit per job or `NO_RESULT` boundary. The policy and Go tests that count or list jobs follow the new jobs, and one Fixture 019 test stub gains an option for a new test. In two runs on two build machines, on earlier revisions of this change, the shards ran one after the other with the Python environment already installed. They took 212 and 204 seconds in the first run and 320 and 301 seconds in the second. Hosted times are not measured yet.

## Consequences

- Full plans emit 15 workstation matrix entries under the eight-job concurrency cap; a Fixture 019 impact plan expands to its two shards; `short-fixtures` runs only the nine remaining short fixtures without Python provisioning.
- Both shards start near the head of the matrix and of the local runner queue, and any missing, extra or unsharded Fixture 019 test fails deterministic policy and Go inventory checks.
- Locally the two shards may use twice the memory of the old single job, because each has the same limit of its own.
- The check for an environment published by the other shard takes no lock. If both shards publish at nearly the same time, or the check times out on a loaded machine, one shard can still replace the other's copy or stop with an error. A filled cache or a set interpreter path avoids that.
- Shard and packed-job wall times remain unverified until hosted runs complete. No scientific or benchmark result follows from this scheduling change.

## Supersession

Supersede this record if Fixture 019 changes its file-level test authority, measured hosted runs justify a different shard split or rank order, or another runner topology replaces the bounded matrix.
