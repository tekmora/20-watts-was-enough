# 0142 — Split Fixture 019 into two shards

- **Status:** accepted
- **Date:** 2026-12-25
- **Partly supersedes:** [0107](0107-pack-short-workstation-fixtures.md), for Fixture 019 packing and its Python-runtime step condition only
- **Extends:** [0044](0044-shard-workstation-ci-without-splitting-test-authority.md) and [0066](0066-create-longer-workstation-matrix-jobs-first.md)

## Context

[Decision 0107](0107-pack-short-workstation-fixtures.md) grouped `fixture-019` into `short-fixtures` when its test step ran in 0 to 6 seconds. After Fixture 019 grew across FM-T01 and FM-T02, hosted run 51714536939 took 533 seconds for the packed `short-fixtures` job, whose limit is 600 seconds, and hosted run 51717413776 took 360 seconds for `fixture-019` alone. That job runs thirteen independent test files one after another in one Node process.

## Decision

1. Remove `fixture-019` from `"pack": "short"` in `tooling/internal/ciplan/workstation-catalogue.json` and replace it with two whole-file jobs in lane `workstation-fixture-019`: `fixture-019-shard-1` at creation rank 2 and `fixture-019-shard-2` at creation rank 3. Later jobs keep their relative order: old ranks 2 to 11 become 4 to 13, and old ranks 13 to 22 become 14 to 23 (23 catalogue jobs).
2. Define two exact shard scripts in `package.json` with `--experimental-test-isolation=none --test-concurrency=1` and keep the aggregate `test:workstation:fixture-019` script:
   - `test:workstation:fixture-019:shard-1`: `runner.test.mjs`, `python-runtime.test.mjs`, `checkpoint.test.mjs` and `contract.test.mjs`.
   - `test:workstation:fixture-019:shard-2`: `t01-runner.test.mjs`, `t01-contract.test.mjs`, `t01-estimators.test.mjs`, `t01-generator.test.mjs`, `analysis.test.mjs`, `evaluator-agreement.test.mjs`, `promotion-evidence.test.mjs`, `scoring.test.mjs` and `simulator-boundaries.test.mjs`.
3. Register `experiments/workstation/fixture-019/python-runtime.test.mjs` in `tests` and `full_tests` of `experiments/workstation/manifests/fixture-019.json`, and extend shard policy in `scripts/validate-engineering-policy.mjs` to Fixture 019 (twelve allowlisted shard scripts, exact inventories and manifest coverage).
4. Condition the two locked Python and NumPy steps in `workstation-artifacts` (`.github/workflows/ci.yml`) on `contains(format(' {0}', matrix.scripts), ' test:workstation:fixture-019:shard-')`, so the scientific runtime follows both Fixture 019 shards and leaves `short-fixtures`.
5. Keep a cached Python environment that the other shard published first. Without `TWENTYW_FIXTURE_019_PYTHON`, with an empty cache and with an interpreter on `PATH` that has the locked implementation and version but not the locked scientific runtime, both shards build it at the same time. When no interpreter on `PATH` has the locked implementation and version, each shard stops before it builds an environment. The cache directory is named after the locked Python and NumPy versions, so worktrees that pin different versions do not replace each other's environment. One lock, waited for at most 30 seconds, covers the publication. Under the lock a shard checks the cached environment again: it keeps one that passes. It stops with an error and replaces nothing when the check runs out of time or is stopped by the host, when the entry cannot be read, or when another process published an environment that fails.
6. Remove or weaken no Fixture 019 test, and change no seed, timeout, concurrency cap, memory limit per job or `NO_RESULT` boundary. The policy and Go tests that count or list jobs follow the new jobs, and the stubs and cache names in `python-runtime.test.mjs` follow the new tests and the new directory name. In two runs on two build machines, on earlier revisions of this change, the shards ran one after the other with the Python environment already installed. They took 212 and 204 seconds in the first run and 320 and 301 seconds in the second. In the first hosted run of this change the whole jobs took 146 and 152 seconds, and `short-fixtures` took 123 seconds.

## Consequences

- Full plans emit 15 workstation matrix entries under the eight-job concurrency cap; a Fixture 019 impact plan expands to its two shards; `short-fixtures` runs only the nine remaining short fixtures without Python provisioning.
- Both shards start near the head of the matrix and of the local runner queue, and any missing, extra or unsharded Fixture 019 test fails deterministic policy and Go inventory checks.
- Locally the two shards may use twice the memory of the old single job, because each has the same limit of its own.
- A process killed during the short publication step leaves the lock directory behind. The same happens when a process creates the lock but cannot read it back: it publishes nothing and stops with an error that names the directory. A process that cannot read its lock again when it releases it leaves the directory behind too, but without an error. The next process that has to publish first builds its environment, which may take up to 60 seconds for the environment and 120 seconds for the install. Only then does it wait for the lock, and after 30 seconds it stops with an error that names the directory to remove. A valid cached environment is still used without the lock. Remove the directory only when no process is publishing. A process releases the lock only after it has checked that the lock is its own, but the check and the removal are two steps. If someone removes the lock by hand and another process takes a new one exactly between them, the new lock is removed, and a third process could then publish at the same time.
- Environments cached under the old name, which held only the Python version, are no longer used and stay on disk until someone removes them.
- Each check of an environment ends after 5 seconds. A check that runs out of time, is stopped by a signal from outside (SIGHUP, SIGINT, SIGQUIT, SIGKILL or SIGTERM) or cannot start for lack of memory or processes does not show that the environment is broken, and another shard may be using it. A cached environment is therefore left in place when this happens to the check under the lock, and the process stops with an error that names the directory. An environment whose check never ends has to be removed by hand.
- The identity of a Fixture 019 run covers the whole runner file and, since this change, also `execution-receipt.mjs`, which the runner loads. This change edits the runner, so a run started before it can be resumed, analysed or validated only from a checkout of its own revision. The same holds for a run started after it when the change is rolled back. The files of the run stay as they are.
- In the first six complete hosted runs of this change, on different revisions of it, `fixture-019-shard-1` took 146 to 212 seconds, `fixture-019-shard-2` 152 to 222 seconds and `short-fixtures` 107 to 150 seconds. No scientific or benchmark result follows from this scheduling change.

## Supersession

Supersede this record if Fixture 019 changes its file-level test authority, measured hosted runs justify a different shard split or rank order, or another runner topology replaces the bounded matrix.
