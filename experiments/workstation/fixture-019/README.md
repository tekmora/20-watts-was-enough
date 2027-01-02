# Fixture F-019 workstation harness — FM-T01 and FM-T02 smoke slices

This is the first executable slice of
[Fixture F-019](../../fixtures/019-finance-risk-attention-governance.md): the
FM-T02 fixed-point forecast boundary linked only to C-1481. It is
**smoke-ready**, not a confirmatory result.

The CPU-only generator uses the frozen NumPy `PCG64DXSM` environment and creates
the declared 24-entity, 12-asset balance sheet. Five forecast/fallback paths are
evaluated against a separately implemented reference solver:

1. zero price impact;
2. one price-impact pass, the registered mature forecast null;
3. full fixed-point feedback;
4. full fixed point with the declared funding-call state; and
5. staged liquidation restarted from the frozen round-0 state.

Every development seed executes the base, zero-impact, high-overlap/high-impact,
and funding-call cells. Records retain native units, terminal failures,
accounting residuals, CPU/wall/memory resources, independent-solver checks, and
an append-only SHA-256 chain. Resume authority is rebuilt from raw records and
refuses torn tails, altered records, duplicate work units, or a checkpoint ahead
of the ledger. Non-convergence receives the registered finite worst loss;
floor/cap boundaries restart the staged path and add the registered 0.01 charge
when that fallback itself is valid. Small-sample sign tests enumerate every
assignment exactly.

## Run the released image

A v0.5.0 or later release whose source contains and passes the release workflow
publishes the scoped Linux `amd64` image at
`ghcr.io/tekmora/20-watts-was-enough-fixture-019`. Earlier
images keep their [former addresses](../README.md#run-a-released-experiment-image).
The image binds Node.js 26.15.1,
CPython 3.15.3 and NumPy 2.5.5 for this fixture only at this source revision;
an earlier release binds the versions in its own
`python-environment.lock.json`. The Go packager gives the
build only the declared Fixture 019 files and a checked closure manifest; it
does not send the repository root as container context. Follow the
[digest-first container instructions](../README.md#fixture-019-fixed-point-forecast-diagnostic)
to retain the smoke output and run analysis and validation against the same
mounted directory. The container cannot remove the protocol limitation below,
and every output remains `NO_RESULT`.

## Run from source

Run from the repository root:

```bash
npm run workstation:fixture-019 -- prepare --profile smoke
npm run workstation:fixture-019 -- smoke --profile smoke --output experiments/workstation/runs/fixture-019-smoke --resume false
npm run workstation:fixture-019 -- analyze --output experiments/workstation/runs/fixture-019-smoke
npm run workstation:fixture-019 -- validate --output experiments/workstation/runs/fixture-019-smoke
```

Analysis takes the same output lock as the run across recomputation, resample
publication, and summary writing, failing fast if another execution or analysis
holds that lock, while `validate` stays lock-free. Analysis replaces the two
resample files (`primary-sign-vectors.i8` and
`primary-bootstrap-indices.u32le`) through two separate renames before writing
`analysis/summary.json`, so they are not a crash-atomic pair. A `SIGKILL` of the
worker process group (cancellation kills the group) or a crash between the
renames can leave one replaced file and no summary, and `validate` rejects such
a run.

If the Node runner crashes or receives `SIGKILL` during `run` or `analyze`, it
can leave `<run-dir>.fixture-019.lock` beside the run directory. If a metadata
write exceeds its deadline, the runner deliberately keeps the same lock
because the write can still finish. The next lock attempt fails with `EEXIST`.
Confirm that no fixture-019 runner or worker is still active for this run.
Only then delete the lock file. Resume an
unfinished run with `--resume true`, then rerun `analyze` followed by `validate`.

A run is bound to the files that `coreSources` in `runner.mjs` lists: the
runner, the worker, every module of this repository that they import,
`tracks.mjs`, the output schema and the Python lock. It is also bound to its
configuration and its seeds. After a change to one of them, in either direction,
`run`, `analyze` and `validate` refuse the older run and leave its files
unchanged. A completed run is also bound to its recorded execution environment.
Use a checkout of the revision that started the run to finish or verify it.

If `SIGKILL` interrupts a ledger append, the last record in `raw-events.jsonl`
can be incomplete. The runner rejects this torn tail on `--resume true`.
Rename the damaged run directory to preserve it as evidence. Do not edit its
contents. Start a fresh run in a new output directory with `--resume false`.

`run.json` and `analysis/summary.json` appear only after each file is complete
and synced. The runner checks for hard-link support before simulation or
analysis. A crash can leave a `.fixture-019-link-probe.*.tmp`,
`.run.json.*.tmp` or `.summary.json.*.tmp` file in the same directory.
You can delete these temporary files after confirming that no runner is
active for this run.

Validation recomputes the analysis in a temporary directory created beside the
run directory, so it needs write access to the run's parent. When that parent is
read-only (`EACCES`, `EPERM`, or `EROFS`), `validate` fails and names
`--scratch <dir>`; pass another existing non-symlink directory outside the run.

The runner and the fixture tests use a matching cached environment first, then
a matching `python<major>.<minor>` of the locked version on `PATH`, then
`python` on `PATH`. When neither of the first two matches, the tests build the
cached environment from a command of either name that has the locked CPython
version, and stop when there is none; the runner builds nothing. Set
`TWENTYW_FIXTURE_019_PYTHON` to an absolute interpreter path to use another
one; a relative path is refused. The bounded workstation suite behind
`npm test` passes this variable to its jobs. The chosen interpreter must
report the CPython, NumPy and bit-generator versions in
`python-environment.lock.json`, or the runner and the tests stop and name
what it reported and what the lock pins. A virtual environment on that
CPython version with `pip install --require-hashes -r requirements-ci.txt`
from the repository root matches the lock.

The 256-work-unit development profile is:

```bash
npm run workstation:fixture-019 -- run --profile development --output experiments/workstation/runs/fixture-019-development --resume false
```

## Current scientific boundary

The implementation shakedown exposed a frozen-DGP limitation: although the
Dirichlet allocations produce distinct worlds, all entities have the same
common-asset share, every non-common asset receives the same initial shock, and
sales are proportional. Those symmetries make the aggregate primary forecast
contrast effectively invariant to the generated residual allocation. The
analysis records this explicitly and blocks confirmation. Changing that world
would require a reviewed FM protocol revision; the runner does not repair it
silently.

Confirmation and held-out packs are unavailable pending fresh private CSPRNG
generation and encrypted escrow after a reviewed protocol revision. The prior
public-label hashes were not private seed packs and have been removed. The
runner exposes no action that accepts confirmation or transfer seeds. The
FM-v1/FM-T02 promotion validator and the central readiness gate reject every
sealed/reveal claim and every evidence bundle, including internally consistent
hashes. A reviewed successor protocol must replace that structural binding
before fresh private escrow can even be considered. Development output has
`claim_eligible=false`, `scientific_result=false`, and
`energy_conclusion_allowed=false`. C-1481 has no energy endpoint, so worker CPU
time, wall time, and process peak RSS are recorded while joules and watts remain
`not measured`. The manifest's memory and disk figures are planning envelopes;
this development runner does not enforce process-tree memory or output-byte
budgets and must not be described as doing so.

## FM-T01 public-development smoke track

The runner also exposes a bounded public-development smoke and diagnostic track
for FM-T01 (`--protocol fm-t01`, linked to C-1480) alongside the
`--protocol fm-t02` forecast track. Omitting `--protocol` keeps `fm-t02` as the
default; existing FM-T02 commands, the FM-T02 work-unit format, and the
resampling seed labels are unchanged. This revision changes the frozen run
identity because the run identity hashes the updated source closure.

Run the 8-seed FM-T01 smoke profile and its 64-seed development profile from the
repository root:

```bash
npm run workstation:fixture-019 -- prepare --protocol fm-t01 --profile smoke
npm run workstation:fixture-019 -- smoke --protocol fm-t01 --profile smoke --output experiments/workstation/runs/fixture-019-fm-t01-smoke --resume false
npm run workstation:fixture-019 -- analyze --protocol fm-t01 --output experiments/workstation/runs/fixture-019-fm-t01-smoke
npm run workstation:fixture-019 -- validate --protocol fm-t01 --output experiments/workstation/runs/fixture-019-fm-t01-smoke
npm run workstation:fixture-019 -- run --protocol fm-t01 --profile development --output experiments/workstation/runs/fixture-019-fm-t01-development --resume false
```

Only the development base regime (`rho = 0.15`, jump probability `0.005`, Pareto
shape `3`, scale `4`) is executable; confirmation and transfer splits are
refused fail-closed, and every FM-T01 output carries `NO_RESULT` authority with
`claim_eligible=false`, `scientific_result=false`, and
`energy_conclusion_allowed=false`.

The manifest's execution-claim scope stays C-1481: its reviewed non-energy
boundary (`fixture-019.c-1481.non-energy.v1`) names C-1481 alone, so C-1480
enters that scope only after a reviewed binding names it.

### FM-T01 implementation readings (pending review, not protocol text)

The following operational choices in `t01_generator.py` and `t01_estimators.py`
are implementation readings — **pending review, not protocol text**:

- **Fitting-then-evaluation draw order** (pending review, not protocol text):
  from a single `PCG64DXSM` stream seeded by low64 big-endian of
  `SHA256("FM-v1|FM-T01|dev|base|<replicate>")`, the 30,000-row fitting matrix
  is drawn first and the independent 100,000-row evaluation matrix is drawn
  second. Within each stream of `n` rows, draws proceed in fixed order:
  common normal `Z_0` of shape `(n,)`, idiosyncratic normals `Z_1..Z_32` of
  shape `(n, 32)`, jump-event uniform `U_event` of shape `(n,)`, and Pareto
  uniform `U = 1 - rng.random(n)` of shape `(n,)`. Channel loadings use
  1-based indices `i = 1..32` (`b_i = 1 + 0.5 * (i mod 4)`).
- **Decision width definition** (pending review, not protocol text): for the
  25% relative-width abstention rule across the 1,999 paired bootstrap resamples
  seeded by `SHA256("FM-v1|FM-T01|dev|base|<replicate>|tail-bootstrap")`,
  decision width is defined as the 1,980th minus the 20th sorted bootstrap
  estimate (one-based; zero-based indices `1979` and `19`) and compared against
  `0.25 * max(|estimate|, 1e-12)` using each deployable arm's own point
  estimate.
- **Scenario stress arm** (pending review, not protocol text): the fixed
  common-jump scenario-stress loss is evaluated as
  `mean(L_portfolio) + sum_i w_i * b_i * 4 * (0.01)^(-1 / alpha_regime)` on the
  fitting sample and on each bootstrap resample.
- **Gaussian MC stream** (pending review, not protocol text): covariance-based
  Gaussian Monte Carlo ES 0.99 draws one shared stream of 100,000 standard
  normals from `PCG64DXSM` seeded by low64 big-endian of
  `SHA256("FM-v1|FM-T01|dev|base|<replicate>|gaussian-mc")`, scales it by each
  sample's portfolio mean and sample standard deviation (`ddof=1`), and takes
  the 0.99 Acerbi-Tasche empirical ES of the scaled stream.
