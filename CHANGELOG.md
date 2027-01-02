# Changelog

All notable conceptual and structural changes are recorded here. Git retains
the exact diff; this file records why the project changed.

## [Unreleased]

### Added

- Open the release notes with a section that separates evidence, plan and what
  is missing. The disclosure of each release holds the section, and the release
  build refuses a disclosure without it.

- Lint symbolic links for an explicit type with
  `fs-safety/explicit-symlink-type`. Without a type, Node guesses on
  Windows from the target whether to link a file or a directory. The 27 calls
  without a type in this repository's own files now pass `"file"`, `"dir"` or
  `"junction"`. Four calls remain in `tools/markdownlint/verify.mjs`, which the
  Praetor engine writes; a lint exception covers them until 2027-01-09.

- Run every required check on merge groups, so `main` can use a merge queue.
  `ci.yml` and `codeql.yml` check the merge-group commit; `pr-title.yml` and
  `labeler.yml` report that the pull request decided their check.
  `npm run validate:policy` refuses a required check whose workflow lacks the
  trigger, or whose job can be skipped or replaces its shell. The CI job
  `merge-group-api` compares the Go API with the merge-group base. The
  queue itself is not switched on by this change
  ([decision 0141](decisions/0141-run-required-checks-on-merge-groups.md)).

- Lint file handling with two local ESLint rules in
  `scripts/eslint-rules/fs-safety.mjs`. `fs-safety/check-then-use`
  refuses a check of a path followed by a read, write, open, rename or
  removal call from the rule's list with the same first argument, the
  shape behind the file-race alerts on four reviewed pull requests.
  It follows plain variables along the control flow of one function and
  allows a forced `rm` after a check. A path that gets a value after its
  declaration is reported too: scope analysis finds the write, and the
  rule asks for a `const` per path. A loop that uses the path above its
  check is not reported.
  `fs-safety/temporary-cleanup` covers `open` and `openSync` with a
  literal exclusive flag such as `wx` on a plain variable named like a
  temporary file. It refuses the call without a `finally` block that
  names the same path; it does not prove the removal. `writeFile` with
  a `wx` flag is not covered. The existing hits are fixed, or carry a line-level
  reason where the check is the purpose. The engine-written
  `tools/figures/build.mjs` has a dated exception.

- Add the Fixture F-019 FM-T01 public-development smoke track (C-1480).
  `runner.mjs --protocol fm-t01` generates the development tail-loss
  world, scores the seven deployable arms and the oracle ceiling on
  both portfolios with one shared 1,999-resample bootstrap, and checks
  the sorted Acerbi-Tasche ES against a separately written partition
  version. Four operational choices the contract leaves open are listed
  in the fixture README as pending review. FM-T02 stays the default
  and its work-unit records are unchanged. The manifest claim scope
  stays C-1481 until a reviewed non-energy binding names C-1480.
  FM-T03 through FM-T10 remain pre-implementation. It is NO_RESULT
  development code.

- Let the Candidate 001 shard merge read real invocation directories.
  The VM name pattern, the name builder and the four per-block VM
  document names now live once in the VM config. The merge accepts
  only the auxiliary files, the planned run records and four documents
  per VM name, within a fixed listing bound, and refuses a
  confirmation merge by name. Each VM document takes its content by
  file name, and a test reads every staged document back. It is
  NO_RESULT development code.

- Shard the Candidate 001 development profile into whole Williams
  cycles and merge the shards. One run invocation takes one shard or
  one timing block, writes a per-block time record and a selection
  receipt with a hash of the whole profile plan. A merge command
  checks every shard against the same identity, keys each record by
  seed and run unit, refuses records outside their shard, and allows a
  rerun only of a shard that ran nothing, so no shard is repeated after
  its outcomes are seen. The pre-registration records this rule before
  any frozen block. It is NO_RESULT development code.

- Accept the stock kube-scheduler lease release in the Candidate 001
  lease audit. A write with an empty holder is a release: it adds no
  leader coverage, ends the current holder's coverage at its renew
  time, and is not a holder change, so a release followed by a
  takeover counts one loss. The last A0 smoke failed on such a write
  after the window end. It is NO_RESULT development code.

- Check the Candidate 001 guest command set before any guest setup
  step. One frozen list names the 17 commands that guest code and host
  incus exec calls find through PATH, each with its Debian package. A
  static test scans every spawn route for names outside the list, and
  a guest preflight refuses a missing command right after the sources
  are staged. The guest version probe now runs systemctl. It is
  NO_RESULT development code.

- Require an explicit stream phase and canonical ID in the Candidate
  001 trace streams. Every planned block carries its phase, and the VM
  runner refuses a block that is not in the development phase before
  any VM call. A cell lists every fault it hit, one constant bounds
  the cells per block and one function checks arm membership. It is
  NO_RESULT development code.

- Record the Candidate 001 scheduler accounting per run unit. A
  completed record carries cgroup and tick CPU seconds, peak memory,
  the pids event count and the CPU method, and a cell whose guest tick
  sum differs from the host sum is a harness fault. Every planned unit
  names its arm and cell, calibration and smoke included, and a unit
  or stored trace without an explicit arm is refused before any VM
  call. It is NO_RESULT development code.

- Plan and record the Candidate 001 arms per run unit. Development
  blocks run the six confirmatory arms of each cell in Williams order,
  followed by the two development ablations, over one arm-free trace
  per cell. Records name the arm, the partition target used and the
  lease excerpt digest, and the arms report per-replica lease losses
  and leaderless time. A writer check faults any foreign Binding writer
  and any write by the agent service account, and a replay function
  recomputes the lease metrics from the retained excerpt. It is
  NO_RESULT development code.

- Add the Candidate 001 guest launch for the arms. The guest starts four
  agents, the replicas of each arm and, for A4, the aggregator through
  the same runner A0 uses, gives each agent its own service-account
  token with a bounded duration, and refuses a replay that would start
  after the common cell start. Each cell runs in a delegated systemd
  scope: the arm processes move to one child cgroup, whose CPU time,
  memory peak and pid events are read before replay and after drain.
  The three arm binaries are built twice, must match the sha256 values
  in the config, and are checked before any VM call. The A4 arm takes
  its classes from the pod classes of the cell. It is NO_RESULT
  development code.

- Add the Candidate 001 commands c001-replica, c001-agent and
  c001-aggregator and the runner they share. Each command validates
  every flag before it connects and refuses a flag its arm does not use.
  One event loop reads a bounded event queue; at most K API workers bind
  pods, and only while the replica holds its lease. The A2 admit client
  counts a lost agent reply as a reject and releases the agent debit.
  The A4 aggregator listens for replicas and agents on two ports and
  replies to each agent on that agent's own connection. A2 retries now
  follow the same backoff schedule as the other arms. Every process runs
  under a two-hour ceiling, refuses a cell deadline past it, and writes
  one counters file when it stops. It is NO_RESULT development code.

- Add the Candidate 001 Replica role for the arms A2, A4, A4-noctx and
  A4-nogate. A2 and every A4 variant rank candidate nodes through one
  sampling path, so the A2 versus A4 contrast isolates gate and context.
  The role keeps one view of node capacity that counts pods seen bound by
  any replica plus its own assumed placements, runs each A2 commit as a
  numbered job that owns its pod until the job returns, parks an
  unresolved A2 pod until a watch update or the cell deadline resolves it,
  and sends A4 pending reports to the aggregator once a second. A pod
  whose resources match no frozen class is counted and refused. It is
  NO_RESULT development code.

- Add the Candidate 001 Replica role for the late-binding arms A1, A3 and
  A3f. The role probes through the node agents only between cell start and
  cell deadline, sends Bindings and reconcile reads as numbered calls with a
  cap on outstanding calls, holds the pod events of a pod with a call in
  flight and applies them in a fixed order afterwards, and expires every
  coordinator at the cell deadline. A3 and A3f reinforce node weights on
  every accepted placement and count created and reconciled placements
  apart. Reservation IDs now name the owning replica, the Agent role refuses
  a cancel or release from another owner, the Aggregator role binds each
  replica report to one connection, and all roles share one counter
  snapshot. It is NO_RESULT development code.

- Add the Candidate 001 driver loop and the Agent and Aggregator process
  roles. Each arm process runs one role in one loop that receives time as an
  argument and returns all I/O as effects. The Agent role answers every
  reservation request exactly once, drops frames that contradict a learned
  peer identity, expires offers after two seconds and releases the
  reservations of a replica whose lease has lapsed; with A4 on, it reports
  free capacity per shard each second, and the Aggregator role answers with
  one scarcity code per agent. It is NO_RESULT development code.

- Add the Candidate 001 Kubernetes adapter and control-port wire. Arm
  processes reach the API through client-go v0.36.6 with the stock
  scheduler's lease settings and the reflector's own watch timeouts, pass
  transport errors through unchanged so client-go retries as it does for the
  stock scheduler, translate replay nodes and pods with exact quantities only,
  classify every Binding answer in one place and count API bytes per request
  class. Replicas, agents and the aggregator exchange length-prefixed JSON
  frames over loopback TCP with a 64 KiB frame cap, an idle deadline before
  each frame, per-frame deadlines and per-channel counters. It is NO_RESULT
  development code.

- Add the Candidate 001 A4 context loop: replicas report pending pods per
  class, agents report free capacity per shard, and one aggregator turns both
  into a two-bit scarcity code per resource that agents receive under a 24 bit/s
  limit and drop after three seconds. A node-local gate holds back small pods
  when the code says a resource is scarce, and two development-only ablations
  turn off the context or the gate. A timed-out Binding whose pod is then seen
  unbound now releases its reservation and retries, as the stock scheduler does.
  It is NO_RESULT development code.

- Add the Candidate 001 node agents and commit paths: per-node FIFO reservation
  queues with one outstanding offer per node, Sparrow-style late binding,
  Vela-style two-level sampling ranked by integer LeastAllocated, and the A2
  sequential commit over at most three nodes, all sharing one retry schedule
  and one Binding decision table. It is NO_RESULT development code.

- Add the Candidate 001 arm core: a standard-library Go module with replica pod
  ownership, node sampling, seeded per-label streams that share vectors with the
  JavaScript trace generator, and A3/A3f placement weights checked against an
  independent oracle. It is NO_RESULT development code; CI tests it on the Go
  lane with the race detector.

- Add Candidate 001 A0 cluster-placement development infrastructure: frozen pins and workload, deterministic traces, audit-based admission emulation and latency/lease metrics, scheduler CPU accounting, VM replay and teardown, receipt-bound calibration and explicit rate freeze, plus isolated unit tests and CI catalogue wiring. Confirmation seeds remain unavailable, and the overlay arms are added in their own entry; outputs retain `NO_RESULT`.

- Add the cluster-placement protocol as a track of Candidate 001 and
  Candidate 013: hypotheses H-CP1, H-CP0, H-CP1a and H-CP2, six arms (stock
  kube-scheduler, Sparrow-style and Vela-style sampling, decay/conductance
  weights with a frozen-weights ablation, and the Candidate 013 gate), a
  bounded grid of 120 cells per arm, metrics, an equal-budget boundary, and six
  kill criteria stated before any run. Adds the `ousterhout2013sparrow` and
  `pusztai2023vela` references. The protocol was written before the harness
  and the arms, which have their own entries; the status stays `NO_RESULT`,
  and no claim or principle changes.

- Declare the copyright and licence of every file in `REUSE.toml`, following
  the split in `LICENSING.md`. The licence texts of four redistributed
  packages move unchanged from `LICENSES/` to `third_party/licenses/`, and
  release assets include the texts of both folders under their file names. The dated skip of the `reuse-lint`
  pre-commit job is removed, so the job runs on every commit.

- Add the F-009 T4 (E-ACOUSTIC-04) public-development smoke harness: a
  free-field, integer-lag, two-microphone renderer with nominal, shifted and
  late-recorded operators, a stale-operator negative control, an unweighted
  cross-correlation null that abstains without a calibration record received
  before the decision, and an operator-qualified arm that must match that null.
  Every summary stays `NO_RESULT`; tracks T1–T3 and T5–T9 remain without a
  harness (#235).

- Add the generated [Stage-0 condition report](research/stage0-conditions.md):
  per adoption-matrix mechanism, the state of each of the seven Stage-0
  conditions of the research roadmap, with evidence links and inventory
  domains; `npm run validate:stage0-conditions` fails on a stale report. Cells
  that hold record a structural check, not a result
  ([Decision 0134](decisions/0134-report-stage-0-conditions-per-mechanism.md),
  #481).

- Add the F-020 ICP-T02 public-development smoke harness with vascular tree
  generation, four-regime radius optimisation via golden-section search on total
  power, calibration cell verification and track-parameterised runner within
  C-1489 scope. T01 byte stability pinned with replay test. B/C/O, inference
  and transfer remain deferred, and every summary stays `NO_RESULT`.

- Add the F-020 ICP-T01 public-development smoke harness with fixed tree shares,
  oxygen accounting and resumable retained records within C-1488 scope; B/C/O,
  inference and transfer remain deferred, and every summary stays `NO_RESULT`
  (#235).

- Add pinned reader and portal screenshot comparisons with explicit PNG baseline recording and CI difference artifacts ([Decision 0128](decisions/0128-compare-reader-and-portal-screenshots-in-the-pinned-renderer.md), #239).

- Add a scheduled bounded soak for workstation runner and book renderer resource growth.

### Changed

- Give the book renderer 8 GiB of memory and no swap. The 4 GiB limit held only
  on a host with swap: Docker allows as much swap again when no swap limit is
  set. On a clean machine without swap the browser was killed during printing.
  The render now fails on a host where Docker cannot limit memory or swap.
  The need varies between runs: six renders on a host with 32 CPUs peaked at
  4.8 to 6.2 GiB, page cache included.

- The local workstation suite runs eight jobs at once instead of four. In two
  rounds on a 32-thread host it took 768 and 724 s, against 1070 and 901 s
  with four jobs. CI starts these jobs separately and is unchanged.

- Name the experiment images under `ghcr.io/tekmora`, where the release
  workflow publishes them. Images of v0.4.0 and v0.4.1 stay
  under `ghcr.io/cordanallm`, those of v0.3.0 under `ghcr.io/lusoris`.
  `20w experiment release-plan --image-repository` refuses a manifest that
  names another registry path, and both CI and the release build run it.

- The Praetor engine pin moves to `159e6ea61`. The documentation workflow
  now lints only the Markdown changed since the merge-group base on
  merge-queue runs; an event without a base commit lints the whole tree. The
  hook scripts are split into smaller modules, and the coding-agent
  settings gain hooks that save and restore state when a session is compacted.
  The dev container's engine source is rebuilt from the same commit, because
  its earlier engine did not know these hooks. The secrets gate program now
  reads the checked-out commit too, and a ref with a missing object no longer
  ends its history scan early.

- Move the locked runtime and build pins to Node.js 26.15.1, npm 12.2.3,
  CPython 3.15.3, NumPy 2.5.5, Goldmark v2.2.1, Docker Buildx 0.39.1 and
  cosign v3.1.7, and refresh the Semgrep 1.190.0 and auxiliary Go module locks.
  Every bound copy in the runtime locks, workflows, experiment manifests and
  container definitions, release metadata, policy checks and contributor guide
  moves with them.

- Hold the Candidate 001 arms on client-go v0.36, the minor release of the
  cluster they run against. Check that the recorded `go.sum` digest matches
  the module lock and document how to rebuild both arms after a patch update.
  The update bot no longer proposes single pins of the Semgrep lock, which
  Semgrep's own version limits refuse.

- Split the Fixture 019 workstation test job into two whole-file shards at
  creation ranks 2 and 3, and remove it from the packed `short-fixtures` job.
  The locked Python and NumPy runtime in CI follows both shards, and policy
  checks cover the twelve allowlisted shard scripts and the Fixture 019
  manifest inventory, including `python-runtime.test.mjs`.
  Two processes that prepare the Python environment at once now share one copy,
  and the cache keeps one environment for each locked Python and NumPy version.
  Before a cached environment is replaced, it is checked again under a lock.
  When that check runs out of time, is stopped from outside or cannot start
  although the interpreter is there, or when the directory of the
  environment or the cache cannot be read, the environment is kept and the
  command stops with an error. The identity of a run now also covers
  `execution-receipt.mjs`; a run started before this change can be resumed,
  analysed or validated only from its own revision
  ([decision 0142](decisions/0142-split-fixture-019-into-two-shards.md)).

- The update bot now moves approved action commits with the workflows, and the
  Trivy version with its checksum, in one pull request each.
  Buildx, Node and Python releases get update pull requests of their own
  ([Decision 0140](decisions/0140-let-the-update-bot-move-every-copy-of-a-pin.md)).

- The CLRS context packager now refuses a `pyproject.toml` that differs from the
  hash in the image contract.

- The labeler, the CI planner and the Go analysis build without a cache, and the
  job that runs Trivy no longer writes the shared Go cache. That job can run a
  scanner release that nobody has reviewed yet.

- The checks now read approved action commits from
  `scripts/approved-action-pins.yml`, and the Buildx and BuildKit values
  from the PDF renderer lock. The policy validator no longer holds copies of
  them.

- The Praetor engine pin moves to `3ce7f7f51`. The API compatibility job
  now stops after 30 minutes, so its timeout exception is gone. The
  repository tracks `player.lock.json` instead of the figure player bundle.
  `tools/markdownlint` now uses `parse5` 8.1.1 (GHSA-wp8c-jm64-5g84).

- The CI, CodeQL, labeler and PR-title workflows now also run when a draft
  pull request is marked ready for review (`ready_for_review`), so a run held
  while the pull request was a draft restarts. The engineering policy refuses
  any `pull_request` trigger without that event. The labeler passes
  `ready_for_review` to the metadata sync as `synchronize`, so a sync tool
  built from an older `main` still accepts it; the sync itself now also
  accepts `ready_for_review` like the other events on open pull requests.

- The Candidate 001 commit paths now return an error only for invalid input or
  a broken invariant. A failed or timed-out reconcile GET parks the pod and
  counts it as ambiguous instead of returning an error, a Binder error releases
  the reservation and stops the pod, one function classifies a pod snapshot for
  both commit paths, and late binding now releases and retries a parked pod that
  the watch shows unbound. It is NO_RESULT development code.

- The candidate-001 pre-registration records the host-contention amendment
  before any frozen calibration or confirmatory block: every cell row carries a
  `host_context` covariate, a block starts only when host CPU pressure some
  avg10 is at most 30 % and MemAvailable is at least 12 GiB, and guest etcd runs
  on a size-bounded tmpfs. The harness refuses a block outside those bounds and
  records its cells as not run with reason `host_contention`.

- The portal reads its five readiness counts from a new generated file,
  `experiments/test-readiness-counts.json`, instead of bundling the full
  readiness summary. `npm run audit:tests` writes both files, and
  `npm run check:test-coverage` fails when either is stale. The portal's
  initial JavaScript drops from 398,352 to 357,748 bytes, against the
  400,000-byte limit in `scripts/validate-github-pages-build.mjs`.
  The generator now replaces each report through a temporary file and a
  rename (`scripts/lib/atomic-file.mjs`), so a failed write keeps the
  previous report.

- Run the npm suite once in `make test`: `npm run check` only runs `npm test`,
  so the generated recipe ran every step twice. The pinned Praetor engine
  renders the Makefile without the alias; a policy test now refuses a second
  run and a `check` script that does more than the alias. This updates item 1
  of [Decision 0138](decisions/0138-drop-the-declared-verify-skip.md).

- The tooling module reads files through one size-limited reader,
  `tooling/internal/boundedfile`, instead of `os.ReadFile`, in tests too.

- Require Node.js 26.15.0 instead of 26.13.0 in the workstation runtime
  policy, the fixture manifests and images, the CI and release image checks,
  and the contributor guide.

- `TestPrivateCommandDependencyClosures` gives each `go list` subtest its own
  30 s deadline and names that deadline when it ends the run. Both subtests
  used to share one 30 s context, and `os/exec` reports a deadline kill only as
  the exit status: on a loaded Windows runner `ci-plan` used 24.5 s, `pdf-proof`
  was killed 5.9 s later, and the failure read `exit status 1`. A planted 1 ns
  budget now has to fail with the deadline named, a helper process killed by
  its deadline after it started has to fail the same way, and a run that
  succeeded is no longer failed when the deadline expires after it exits.

- The principle-registry reader behind the
  [mechanism index](research/mechanism-index.json) now parses Markdown instead of
  matching raw text, so headings and claim links inside code no longer count
  and reference-style claim links do. Reference syntax without a definition,
  such as `[C-012][missing]`, now fails the read; the index output is
  unchanged (#481). A test pins that this also holds inside link text, where a
  bracketed claim id without its definition would otherwise drop out silently.

- Ruleset `21746706` (`Protect main`) now names one bypass actor: the repository
  admin role (actor id `5`) in bypass mode `pull_request`; it bypasses rules on
  pull requests only, so a direct push to `main` stays refused for every actor
  ([Decision 0133](decisions/0133-let-the-repository-admin-bypass-main-on-pull-requests.md)).
  This replaces the empty bypass list recorded for 0.3.0.

- Add Patreon to the funding links; `.github/FUNDING.yml` now equals the
  fleet copy in `vidiko/vmafx`, and the engineering policy admits that set
  and matches the GitHub login case-insensitively.

- Lock the PDF renderer to Buildx 0.39.0; the renderer cache inventory admits
  the empty ingest lock files under `ingest-locks` that its BuildKit client
  keeps in a local cache store
  ([Decision 0130](decisions/0130-move-the-renderer-lock-to-buildx-0-39-0.md)).

- The bounded workstation suite error now names every failed and cancelled
  job after its counts, for example `workstation suite incomplete: 1 failed,
  0 cancelled out of 21 jobs; failed: <artifact>`. The pre-push gate keeps
  only the tail of the per-job summary, so a one-job failure on PR 455 showed
  a count without the job name (#456).

- The F-019 contract now states that the FM-T02 smoke harness exists and that
  confirmation is blocked under
  [Decision 0013](decisions/0013-development-can-block-a-protocol.md),
  replacing the stale statement that no runner exists (#356).

- The pre-push gate runs its npm stages on the Node release pinned in
  `.node-version`, installed through mise with checksum and signature
  verification, first on `PATH` for the gate only, with a named npm cache
  (Decision 0129). The host moved to Node 26.13.1, which the pretest runtime
  check refuses, so every push from it failed. The generated pre-push `gate`
  job is skipped through 2027-03-12 and replaced by `pinned-node-gate`, which
  replays the same engine command under `admit`.

- Two dated gate exceptions had lapsed and failed every local gate; both now
  end on 2026-12-17. The `job-timeout` exception for the `api-compatibility`
  job of `.github/workflows/praetor-api.yml` in `.standards.yaml` had ended
  2026-12-04; its reason stays current: measured p95 0.82 minutes over 37
  runs, and the engine change that renders the measured bound is still open.
  The `reuse-lint` pre-commit skip in `lefthook-local.yml` had ended
  2026-11-30; see
  [Decision 0135](decisions/0135-extend-the-reuse-lint-skip-to-2026-12-17.md).
  Issue #576 carries REUSE conformance, due before 2026-12-17.

- The end days of dated exceptions that lived in code now live in
  `scripts/dated-exceptions.json`, one `"expires"` row per entry, where the
  fleet deadline scan reads them: the declared-verify npm skip, the
  `reuse-lint` and pre-push `gate` skips of `lefthook-local.yml` and the
  engine-file day 2027-01-09. The scan reads no JavaScript, so the
  `reuse-lint` skip had ended on 2026-11-30 and the declared-verify skip on
  2026-10-25 without a warning. The policy validator, the lint exceptions,
  the code-shape audit and the declared-verify script load the file strictly;
  the Go documentation check keeps its constant under a test that refuses
  drift
  ([Decision 0136](decisions/0136-keep-exception-end-days-where-the-deadline-scan-reads-them.md)).

- Renew the declared-verify npm skip of `scripts/declared-verify-npm.mjs` to
  2026-12-11 (category B, three days, third renewal): the engine fix for
  Praetor issue 1385 is still open. The skip had ended on 2026-10-25; the
  current engine marks the gate's declared-verify stage not applicable here,
  so the pre-push gate of 2026-12-08 did not reach it.

- Renew the declared-verify npm skip to 2026-12-12 (category B, three days
  from 2026-12-09, fourth renewal): Praetor issue 1385 was still open on
  2026-12-09. The engine fix is now scheduled as a dated slice, so this is
  meant to be the last renewal; the skip leaves with the engine pin bump that
  carries the fix. Decision 0137 records the renewal and supersedes the end
  day of decision 0136 item 5.

- Drop the declared-verify npm skip instead of renewing it a fifth time:
  `make verify-all` runs `npm run check`, `npm run test` and `npm run build`
  directly again, and `scripts/declared-verify-npm.mjs` and the
  `declaredVerify` entry of `scripts/dated-exceptions.json` are gone. The
  pinned engine reports the gate's declared-verify stage not applicable here
  because the repository tracks a `go.mod`, and nothing sets the stage
  variable the script read, so the skip changed no outcome
  ([Decision 0138](decisions/0138-drop-the-declared-verify-skip.md)).

### Security

- Update two development packages of the linter: `js-yaml` to 4.3.3
  (GHSA-2xrw-5p2q-h55j, high) and `minimatch` to 11.0.25 (GHSA-p9q2-3w37-w9wr,
  medium). Both advisories describe input that exhausts the processor. Neither
  package is part of the site, the book or a release image.

- `wcmatch` moves from 11.2 to 13.0 for the Go read guard
  (GHSA-5fhc-4v76-7q52, moderate, slow matching of crafted paths against
  patterns with several `**`). Semgrep still pins 8.x, so the existing
  override and the lock name the new version together.

- `es-toolkit` moves from 1.52.0 to 1.54.0 through `mermaid`
  (GHSA-mc5p-3gj7-h877, HIGH, code injection through template options).
  The declared range already admits the new version, so only the lock
  file and the generated third-party notices change. The advisory failed
  the CI dependency audit on every branch.

- `parse5` moves from 7.3.0 to 8.1.1 through `hast-util-from-html` 2.1.0
  (GHSA-wp8c-jm64-5g84, HIGH, denial of service while parsing HTML).
  `semver` moves to 6.3.2 and 7.8.6 (GHSA-rfgr-cjwv-66j6). Only the lock
  file changes; the declared ranges already admit the new versions. The
  advisory failed the CI dependency audit on every branch.

- Semgrep moves from 1.183.0 to 1.189.0 for the Go read guard. 1.189.0
  allows OpenTelemetry 1.45, so the lock moves the whole OpenTelemetry
  family from 1.37.0 to 1.45.3 (GHSA-mf5v-w3w3-f6cg and GHSA-xcq7-p3pf-p88h,
  both fixed in `opentelemetry-api` 1.45.2). Raising `opentelemetry-api`
  alone breaks Semgrep, which needs matching OpenTelemetry packages.
  Semgrep still pins `wcmatch` to 8.x, so an override keeps the fixed 11.2
  (GHSA-53pm-wgxf-c6qf) next to the existing `mcp` override.

- Fixture 007 and Fixture 019 fail to build if either `login.defs` or
  `passwd` is older than 1:4.17.5-0+deb13u1, the fixed version first published
  in trixie-security. CI's Trivy scan reported CVE-2026-150246 (HIGH) in
  `20w-fixture-007`. Both pinned trixie bases ship 1:4.17.4-2.
- vite moves from 8.3.6 to 8.3.7 (GHSA-p4f5-76q4-ffq7, critical: a
  development server exposed on the network permits remote code
  execution). Its Rolldown range moves Rolldown from 1.2.16 to 1.2.19 and
  adds optional WebAssembly packages to the lock. The PDF renderer's
  installed-dependency check now skips a missing optional package once
  every package that depends on it is excluded for the renderer platform.
  The third-party notices are regenerated and the book is rendered again.
- minimatch moves from 11.0.8 to 11.0.10 through the existing override
  under `@typescript-eslint/typescript-estree` (GHSA-3924-r96c-gp9w,
  CVE-2026-141514), the low advisory the 11.0.8 update left open. Only
  `package.json` (the override line), the lock and the recorded book
  provenance change; the regenerated third-party notices are unchanged.

- The Go toolchain moves from 1.27.4 to 1.27.5 for four standard-library
  advisories that govulncheck reports as reachable in the tooling module:
  GO-2026-7052 (excessive CPU use in `net/http/httputil` ReverseProxy when it
  forwards many trailers), GO-2026-7051 (excessive CPU use in IDNA processing
  in `net/http`), GO-2026-7049 (an HTTPS-proxy HTTP/2 connection pooled under
  the target authority in `net/http`) and GO-2026-7038 (excessive memory use
  from unused JSON errors in `encoding/json`); each is listed at
  `https://pkg.go.dev/vuln/<id>`. Go 1.27.5 is the first fixed 1.27 release
  for all four, and the CI step "Scan Go packages for known vulnerabilities"
  fails under Go 1.27.4, first seen on #582. The builder image
  `golang:1.27.5-trixie` is pinned by digest `0927a69e8e51` in
  `tooling/Dockerfile` and `tooling/clrs-specialist/Dockerfile`, and the
  version moves everywhere it is bound: both Go module files, the release
  identity checks in `ci.yml` and `release-build.yml`,
  `tooling/internal/releasebuild/build.go`, the engineering policy and its
  test, and the contributor guides. The Go module file is a render-free book
  source, so the book provenance is re-recorded without a render (Decision
  0090).
- Update three npm packages. cross-spawn 7.0.6 under eslint moves to 7.1.2
  (GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f; first
  fixed 7.1.1). DOMPurify 3.4.17 under Mermaid, bundled into the reader,
  moves to 3.5.1 (GHSA-qm7q-q8h9-jg8q, GHSA-hrxw-jjj6-2g2j; first fixed
  3.5.0). minimatch moves from 11.0.1 to 11.0.8 through the existing
  override under `@typescript-eslint/typescript-estree` (GHSA-cf2h-pxjq-68xw,
  GHSA-c859-jr93-m5j4). `npm audit --audit-level=high` had reported one
  critical and two high advisories and failed the pre-push gate's security
  stage on every branch; it now exits 0, and one low advisory remains
  (minimatch GHSA-3924-r96c-gp9w). Only `package.json` (the override line),
  the lock, the third-party notices and the recorded book provenance change;
  the PDF bytes are unchanged.
- Fixture 007 and Fixture 019 install `libssl3t64` and
  `openssl-provider-legacy` from trixie-security, at least 3.5.10-1~deb13u1,
  and fail to build with an older version. CI's Trivy scan reported
  CVE-2026-107494 and CVE-2026-124709 (HIGH) in 3.5.7-1~deb13u3 of the pinned
  Debian 13.7 base. Built locally the way CI builds them on 2026-12-08, both
  images carried 3.5.10-1~deb13u1, and Trivy reported no HIGH or CRITICAL
  finding with a fix.
- Fixture 007 and Fixture 019 install `libc6` and `libc-bin` from
  trixie-security, at least 2.41-12+deb13u6, and fail to build with an older
  version. CI's Trivy scan reported CVE-2026-136270 (HIGH) in 2.41-12+deb13u4,
  which both pinned trixie bases ship. Built locally the way CI builds them on
  2026-12-09, both images carried 2.41-12+deb13u6, and Trivy reported no HIGH
  or CRITICAL finding with a fix.
- Fixture 007 and Fixture 019 install `libzstd1` 1.5.7+dfsg-1+deb13u1 from
  trixie-security and fail to build with an older version. CI's Trivy scan
  reported CVE-2026-124851 (HIGH) in `20w-fixture-007` and stopped there; a
  scan of every image also finds it in `20w-fixture-019`. Both pinned trixie
  bases ship 1.5.7+dfsg-1 and keep their existing digests.
- The Go toolchain moves from 1.27.3 to 1.27.4 for GO-2026-6859
  (CVE-2026-97054, `https://pkg.go.dev/vuln/GO-2026-6859`) in `net/http`: an
  HTTP/1 server that uses `MaxBytesReader` or `MaxBytesHandler` can panic when
  its handler reads the request body while it writes a response header. Go
  1.27.4 is the first fixed 1.27 release. govulncheck reports the advisory as
  reachable in the tooling module, so the CI step "Scan Go packages for known
  vulnerabilities" fails under Go 1.27.3, first seen on #434. The builder
  image `golang:1.27.4-trixie` is pinned by
  digest `b54b2639de8c` in `tooling/Dockerfile` and
  `tooling/clrs-specialist/Dockerfile`, and the version moves everywhere it
  is bound: both Go module files, the release identity checks in `ci.yml`
  and `release-build.yml`, `tooling/internal/releasebuild/build.go`, the
  engineering policy and its test, and the contributor guides. The Go module
  file is a render-free book source, so the book provenance is re-recorded
  without a render (Decision 0090).
- Move the pinned Node.js runtime from 26.12.0 to 26.13.0 across policies,
  workflows, fixture Dockerfiles, and manifests. CI container smoke Trivy
  scan reported CVE-2026-109518 (HIGH, fixed in 3.0.4) in `apt` 3.0.3 in
  `20w-fixture-007` (`node:26.12.0-trixie-slim`); the pinned
  `node:26.13.0-trixie-slim` digest ships `apt` 3.0.4. The PDF renderer lock
  keeps its own Node 26.12.0 bookworm image.
- Update three transitive npm packages inside their parents' ranges:
  DOMPurify 3.4.17 under Mermaid (GHSA-cg2g-xh64-v4q7, GHSA-mrv2-3pqr-j5jr,
  GHSA-c6gr-qvv4-5v3f), Zod 4.6.7 under eslint-plugin-react-hooks
  (GHSA-mrhx-c7xc-m3w5) and fast-uri 3.1.9 under Ajv (four advisories).
  `npm audit --audit-level=high` had started failing the pre-push gate's
  security stage on every branch. Only the lock, the third-party notices
  and the recorded book provenance change.
- The Go tooling module passes gosec with the engine's default rules and
  no baseline. Ignored `Close` errors are now joined into the returned
  error, the CLRS prompt parsers refuse a negative size before converting
  it, and one event-order loop no longer indexes the previous element.
  The remaining 123 findings carry a `#nosec` mark at their line that
  names the check or fixed source that makes the value safe; no file
  mode changed.
- Lock the PDF renderer to Buildx 0.38.1, the Go 1.26.10 rebuild of the
  same commit for CVE-2026-111943, and let the update bot propose the lock
  together with the workflow inputs
  ([Decision 0115](decisions/0115-move-the-renderer-lock-to-buildx-0-38-1-and-let-the-update-bot-carry-it.md)).
- The CLRS generator lock moves setuptools from 84.0.0 to 84.1.0 for
  GHSA-xmj3-9gf7-h52w (Dependabot alert 51) through a setuptools-only
  package cutoff
  ([Decision 0118](decisions/0118-lock-setuptools-84-1-0-in-the-clrs-generator.md)).
  Every other package stays as locked. The Promise wheel built from its
  sdist names its setuptools version, so its pinned identity moves with
  it. The retained SBOM bundle CI checks moves to the
  `clrs-sbom-bundle-2026-10-24` prerelease, scanned from the rebuilt image.
- The CLRS generator lock locks `pip==26.2.2` through a supplemental requirement
  and a pip-only package cutoff, replacing ensurepip's pip 26.2.1 whose vendored
  certifi 2026.6.17 carries PYSEC-2026-4320; pip 26.2.2 vendors fixed certifi
  2026.10.19
  ([Decision 0114](decisions/0114-lock-pip-in-the-clrs-generator.md)).
  Every other package stays as locked. The manifest and contract digest chains
  bind the new wheel, and SBOM validation tests expect pip as a locked runtime
  package. The retained SBOM bundle CI checks moves to the
  `clrs-sbom-bundle-2026-10-22` prerelease, scanned from the rebuilt image.
  The base image's own pip under `/usr/local` keeps certifi 2026.6.17 until
  the base image digest moves.
- The CLRS generator lock moves certifi from 2026.7.22 to 2026.10.19 for
  PYSEC-2026-4320 through a certifi-only package cutoff; every other package
  stays as locked
  ([Decision 0113](decisions/0113-lift-the-certifi-cutoff-in-the-clrs-generator.md)).
  The retained SBOM bundle that CI checks moves to the
  `clrs-sbom-bundle-2026-10-21` prerelease, scanned from the image rebuilt
  with the new lock.
- The Go toolchain moves from 1.27.2 to 1.27.3 for CVE-2026-111943 in
  `crypto/x509`, which the container smoke Trivy scan reports in the static
  `20w` image. The builder image `golang:1.27.3-trixie` is pinned by digest
  `604106102d33` in `tooling/Dockerfile` and
  `tooling/clrs-specialist/Dockerfile`, and the version moves everywhere it
  is bound: both Go module files, the release identity checks in `ci.yml`
  and `release-build.yml`, `tooling/internal/releasebuild/build.go`, the
  engineering policy and its test, and the contributor guides. The Go module
  file is a render-free book source, so the book provenance is re-recorded
  without a render (Decision 0090).
- Container smoke CI scans the four images it builds with a pinned Trivy
  0.76.0 and fails on any HIGH or CRITICAL advisory that has a fixed version;
  a planted lodash 4.17.15 proves the scanner and its database work first.
  The Fixture 007 image drops npm and the Fixture 019 image drops pip after
  installing numpy, which removes the seven advisories those bundled package
  managers carried ([Decision 0111](decisions/0111-scan-the-ci-container-images-with-trivy.md)).

### Added

- Render each canonical Markdown document to static HTML on the server
  with the reader's unified pipeline, the first code step of Decision 0121.
  `scripts/render-markdown-parity.test.mjs` requires byte-equal output
  with the React reader for every portal and book document; the server
  output omits the `node="[object Object]"` attribute the React link
  component leaks.
- `.bestpractices.json` records the OpenSSF Best Practices passing-level
  answers from measured repository facts, so the badge form can be filled
  from one reviewed file. Each Met or N/A answer points at the file, line
  or setting that supports it. The README shows the resulting badge for
  project 15946, which bestpractices.dev rates passing.
- `run-clrs-shakedown-container` runs and checks the frozen development tree
  through two bounded local containers selected by exact loaded image ID.
  Go owns pre-start configuration checks, host-written failure evidence and
  ownership-checked cleanup. The second container has read-only mounts; the
  inner experiment and its `NO_RESULT` authority remain unchanged. This
  replaces the manual runtime walkthrough without acquiring or admitting an
  image, measuring energy or providing a hard quota on writable output storage.
- Run the Go tests on Windows and macOS runners in CI for every full plan and every Go impact plan; the runner policy admits exactly these two jobs ([Decision 0103](decisions/0103-run-the-go-tests-on-windows-and-macos-runners.md)).

### Changed

- npm moves from 12.2.1 to 12.2.2, a bug-fix release (startup accepts Node.js
  prereleases; a workdir cleanup race is fixed). The locked archive in
  `scripts/npm-runtime-lock.json` and `scripts/install-locked-npm.mjs` names
  the new registry tarball by size (3069597 bytes) and SHA-256
  (`07fecbf753e2`). The `packageManager` field, the install and verify steps in
  the CI, Pages and release workflows, Renovate's `constraints.npm`, the
  engineering policy and its test, and the contributor guide move with it.
- Root `AGENTS.md` drops below the 12,000-character Windsurf rule-file limit:
  the working sequence and common commands move to
  [`docs/agent-working-sequence.md`](docs/agent-working-sequence.md), and the
  repository map table moves to
  [`docs/repository-map.md`](docs/repository-map.md).
- Bound the GitHub Pages `deploy` and `restore-verified-site` jobs at 11
  minutes, one minute above the 10-minute `actions/deploy-pages` timeout input,
  after the 5-minute `deploy` bound ended main run 42237691867 while the action
  still waited on the Pages queue, and fail the engineering-policy validator
  when a `deploy-pages` job lacks that margin
  ([Decision 0126](decisions/0126-bound-pages-deploy-jobs-by-the-action-timeout.md)).
- Bound every CI job by twice its measured 95th-percentile runtime with a
  5-minute floor and bound the trusted release builder job to 113 minutes
  instead of 225
  ([Decision 0125](decisions/0125-bound-ci-jobs-by-measured-time.md));
  the engine-rendered `praetor-api.yml` workflow is excepted until 2026-11-16,
  the unmeasured recovery job `restore-verified-site` keeps 10 minutes, the
  engine-rendered `praetor-docs.yml` job keeps 10 minutes instead of its
  computed 5 because the engine sizes its lint budget against it, and the
  semgrep exception in `.standards.yaml` gains an explicit category A field.
- Every fixture without a workstation harness now ends with a
  `## Harness status` section naming what a harness still lacks
  (`hardware`, `data`, `dependency` or `not-built`) and why, and the test
  coverage check refuses a fixture with neither. Of the 19 such fixtures,
  13 are `not-built`, five need apparatus and one a frozen corpus
  ([Decision 0124](decisions/0124-state-why-a-fixture-has-no-harness.md)).
- Renovate adopts fleet-own releases immediately with zero minimum release
  age and waits three days for outside updates, superseding the seven-day delay
  ([Decision 0123](decisions/0123-adopt-fleet-own-releases-at-once-and-wait-three-days-for-outside-updates.md)).
  `renovate.json` drops top-level `minimumReleaseAge` to inherit three days from
  `plurano/horistes`, with nine outside forks excluded by pattern.
- Record the move of the public reader from React and Vite to prerendered
  SvelteKit through sveltesentio (Decision 0121). Markdown stays the only
  source, and the build keeps every route, heading anchor, the language
  control and the PDF entry. The record names the build-time math, Mermaid and
  static-preset gaps filed with sveltesentio, and orders the pull requests so
  React leaves last.
- The labeler and pull-request title workflows run on `pull_request`
  instead of `pull_request_target`. Fork pull requests skip the label and
  milestone writes and get a notice naming what to set by hand. The
  `main` ruleset file requires `Apply pull-request metadata` as well
  ([Decision 0122](decisions/0122-run-pull-request-metadata-and-title-checks-on-pull-request.md)).
- The Node.js runtime moves from 26.11.1 to 26.12.0, the newest release past
  the seven-day update delay. The version file, `engines`, the lock, the
  workstation runtime policy, both container base images and the PDF
  renderer's Node.js image (index digests read from Docker Hub on
  2026-10-25), the workflow container checks, the experiment manifests,
  Renovate's `constraints.node` in `renovate.json` and the policy tests move
  together. The Fixture 026 RSD-T02 runner release binds the runtime policy
  file by exact bytes, so its closure entry, the release digests, and the
  null-maturation design that names them are re-bound; the release stays
  `NO_RESULT` development infrastructure. No seed, configuration, protocol or
  result authority changes.
- npm moves from 12.2.0 to 12.2.1. The locked archive in
  `scripts/npm-runtime-lock.json` and `scripts/install-locked-npm.mjs` names
  the new registry tarball by size (3062824 bytes) and SHA-256
  (`228bd64aaef2`). The `packageManager` field, the install and verify steps in
  the CI, Pages and release workflows, Renovate's `constraints.npm`, the
  engineering policy and its test, and the contributor guide move with it.
- Local `20w publication render-pdf --ref main` runs reuse one cached
  BuildKit builder bound to the locked BuildKit image and build without
  `--pull`, so digest-pinned base images download once instead of on every
  run; tag renders keep a fresh builder with `--pull`, and the run report
  names the builder path that ran
  ([Decision 0119](decisions/0119-reuse-one-cached-builder-for-local-book-renders.md)).
- Do not verify `cordana.dev` for the GitHub organisation or enforce Pages
  HTTPS, because TLS terminates at Cloudflare; the takeover risk this leaves
  is recorded, and the open maintainer action from Decision 0085 is closed
  ([Decision 0117](decisions/0117-skip-pages-domain-verification-behind-cloudflare.md)).
- CI, CodeQL and Scorecard cancel a superseded branch run but no longer
  cancel a running `main` run; each `main` commit keeps its own concurrency
  group. The repository policy requires that shape for every workflow with a
  `pull_request` trigger
  ([Decision 0116](decisions/0116-cancel-superseded-branch-runs-and-let-main-runs-finish.md)).
- Refresh the Praetor adoption with engine 18c50fc74. The engine-managed
  `praetor-api.yml` and `praetor-docs.yml` workflows gain a concurrency group
  per pull request that cancels a superseded pull-request run and lets every
  push and merge-queue run finish; their checkout no longer persists
  credentials. The figure player moves from `tools/figures/dist/` to
  `tools/figures/player/`, and the code-shape exceptions follow it. CI pins
  the same engine, because the previous pin refuses the refreshed workflows,
  and two registry-token assignments in `release-build.yml` drop their outer
  quotes so the engine's workflow reader can measure the release job.
- Renew the declared-verify npm skip in `scripts/declared-verify-npm.mjs` to
  2026-10-25 (category B, three days): the engine fix for
  cordanaLLM/praetor#1385 is still open, and since 2026-10-22 every
  pre-push gate fails on the expired skip.
- Validate the shape of `topics.json` and `translations/manifest.json` with
  JSON Schemas under `scripts/schemas/`, compiled once through the shared
  Ajv factory, instead of hand-written field, pattern and length checks.
  Cross-field and file-system rules stay in code; tests bind the schema
  limits to the exported limit constants and plant an extra field, a bad
  slug and an all-zero source revision.
- The `20w` command line keeps its `flag` parsing and the release module graph
  keeps Goldmark as its only dependency; kong and spdx/tools-golang are not
  adopted ([Decision 0112](decisions/0112-keep-the-20w-cli-and-release-module-graph-without-kong-or-spdx-tools-golang.md)).
- Retire the last 17 exact-duplicate Mermaid groups. Each diagram is now
  drawn once, in its candidate or fixture contract; the concept chapter that
  repeated it links that contract section instead. Fifteen standalone sources
  in the groups and three more that differed from their embedded owner only
  by a trailing blank line are removed. The duplicate baseline is empty (#21).

- Remove 23 exact-duplicate standalone Mermaid groups, retaining their
  Markdown owners and reducing the duplicate baseline from 40 groups to 17.
  Concept chapters that draw their own variant of a fixture diagram now
  label the fixture link as a contract diagram, not an editable source.

- The Fixture 026 RSD-T02 arm bank checks and hashes a system packet once,
  when `buildFixture026RsdT02SystemPacket` builds it as a deep-frozen copy,
  and arm evaluation and responses reuse that identity instead of
  re-serialising the packet once per arm. Any packet not built there still
  takes the full contract check and canonical hash. The arm-bank source
  identity in the policy-bundle inventory and the null-maturation design,
  and the design digest that pins them, are re-bound; the policy bundle and
  its commitments are unchanged. Locally, `fixture-026` shard 1 drops from
  151 s to 118 s. The six arm-bank functions over the 60-line limit are split
  into helpers that keep each check, its order and its error message.
- The CSS authority check reads the `@import` rules of `github-pages/help.css` through postcss, the parser it already uses for the stylesheets, instead of a line regex. An import inside a comment or a nested at-rule no longer counts, and imports on one line are found.
- CI runs the four Chromium site browser tests in a new `lane-site-browser` job beside `lane-site`; `test:site` is now `test:site-unit` followed by `test:site-browser`, and `ci-success` requires both site jobs ([Decision 0109](decisions/0109-split-the-site-lane-browser-tests-into-their-own-job.md), #302).
- The `image-build` PDF renderer proof runs its two builder-build-render chains concurrently instead of one after the other. Each chain keeps its own fresh builder, no-cache build and isolated render; the first failure cancels the other chain, and both builders are still removed ([Decision 0108](decisions/0108-run-the-two-image-build-chains-concurrently.md), #302).
- `npm run validate:impact` loads `.github/ci-impact.json` through
  `ci-plan`, which refuses unsorted, repeated or invalid impact rules. The
  aggregate `npm test` gate and `check:impact-common` run it, so a defect in
  the impact authority fails locally instead of first in the CI impact plan
  job.
- Local runs of the Chromium site tests (`test:site`, `test:site-build`,
  `test:github-pages`) execute in a network namespace that holds only
  loopback, through `scripts/run-in-loopback-netns.mjs`. Container network
  interfaces that appear and vanish on a developer host otherwise make
  Chromium abort loopback module loads with `net::ERR_NETWORK_CHANGED`.
  Without unprivileged user namespaces the local run stops with a named
  error instead of running unprotected; with `CI=true` the commands run
  directly, as before, and the wrapper says so.
- CI packs the short workstation fixture jobs (`fixture-007`, `fixture-012`, `fixture-019`, `fixture-022`, `fixture-023`, `fixture-024`, `fixture-025`, `fixture-027`) into one `short-fixtures` matrix entry whenever a plan selects two or more of them; `node scripts/run-workstation-scripts.mjs` runs them in sequence and names every failed fixture ([Decision 0107](decisions/0107-pack-short-workstation-fixtures.md)). A full plan's workstation matrix drops from 19 to 12 jobs (#304).
- Full-mode CI runs non-workstation checks in parallel across existing impact
  lanes (`impact-common`, `lane-go`, `lane-release`, `lane-research`,
  `lane-site`) rather than serially in `quality-full` ([Decision 0106](decisions/0106-fan-out-full-ci-to-impact-lanes.md)).
  `quality-full` retains dependency auditing, locked npm verification, and
  baseline reset rejection under the required branch-protection name. Full gate
  wall time is no longer dominated by `quality-full` (15m45, with 13m09 in
  serial non-workstation checks) and is bounded by the PDF renderer and
  workstation shard execution.
- A Pages deployment that fails the public-transport check no longer stays live: the `restore-verified-site` job redeploys the artifact of the last run whose verification passed, and the build keeps that artifact for 90 days instead of one. `npm run validate:policy` refuses a workflow without the restore job or with a bypass in it (#237).
- The Fixture 019 runtime moves from CPython 3.14.8 to 3.15.0, a minor-version
  move rather than a bug-fix release. NumPy stays at 2.5.4 and moves to its
  CPython 3.15 wheel, whose single approved digest was read from PyPI on
  2026-10-17. The environment lock, the hash-locked CI requirements, the base
  image of the fixture's Dockerfile (`python:3.15.0-slim-trixie` at the index
  digest read from the registry on 2026-10-17; the tag was rebuilt after the
  update bot's proposal, so the bot's older digest is not used), the manifest,
  the three workflow jobs that provision Python, the two container checks, the
  contributor guide and the policy move together. The fixture test suite (26
  tests, including the `PCG64DXSM` bootstrap determinism checks) passes under
  CPython 3.15.0 with the hash-locked NumPy 2.5.4 wheel installed with
  `--require-hashes`; that run is local evidence for this environment only. No
  seed, configuration, protocol or result authority changes; the fixture stays
  `NO_RESULT`.
- The Fixture 019 runtime moves from NumPy 2.5.3 to 2.5.4, a bug-fix release
  (linalg handling of non-finite inputs, StringDType NaN-sentinel hashing, a
  masked-array fill-value reset and typing fixes; the release notes name no
  change to random streams or the `PCG64DXSM` generator, and the fixture uses
  none of the changed functions). The environment lock, the single approved
  wheel digest read from PyPI on 2026-10-16, the hash-locked CI requirements,
  the Dockerfile and workflow container checks, the manifest and the policy
  move together. No seed, configuration, protocol or result authority changes;
  the fixture stays `NO_RESULT`.
- The Node.js runtime moves from 26.10.0 to 26.11.1, the newest release past
  the seven-day update delay. The version file, `engines`, the lock, the
  workstation runtime policy, both container base images and the PDF
  renderer's Node.js image (index digests read from Docker Hub on
  2026-10-17), the workflow container checks, the experiment manifests,
  Renovate's `constraints.node` in `renovate.json` and the policy tests move
  together. The Fixture 026 RSD-T02 runner release binds the runtime policy
  file by exact bytes, so its closure entry, the release digests, and the
  null-maturation design that names them are re-bound; the release stays
  `NO_RESULT` development infrastructure. No seed, configuration, protocol or
  result authority changes.
- Renew the declared-verify npm skip in `scripts/declared-verify-npm.mjs` to
  2026-10-21 (category B, three days): the engine fix for
  cordanaLLM/praetor#1385 has not landed, and without the renewal every
  pre-push gate would fail from 2026-10-19.
- Citations of the `lusoris/k8s` cluster audit no longer link to that
  repository, which is now private; the audit and the v0.3.0 disclosure keep the
  full commit hashes as plain text and say the source cannot be inspected
  publicly (#288).
- Lock the PDF renderer to Buildx 0.38.0; the renderer cache inventory admits
  the empty `cache.lock` file that its BuildKit client keeps in a local cache
  store ([Decision 0105](decisions/0105-move-the-renderer-lock-to-buildx-0-38-0.md)).

### Fixed

- Correct code comments that promised more than a test shows. A comment
  names the tests that check it; its other sentences describe the code.
  The Fixture 026 digests move because they cover the comments of the
  checkpoint library. No code behaviour changes.

- The Pages development server no longer warms up files that Tailwind only
  scans. It loaded about 2,200 repository files, tests included, as browser
  modules before it reported ready. One gate run stopped in that warm-up with
  "Dynamic imports still reaching new modules after 8 rounds"; the extra
  files are the likely cause, but the failure was not reproduced.
- The research-watch publisher names the GitHub step that failed and an
  allow-listed cause code, such as an HTTP status or a GraphQL error type.
  Before this change every failure printed one fixed sentence, so a failing
  scheduled run gave no cause. Text returned by GitHub stays withheld (#588).
- The research-watch publisher takes its target from the checkout's `origin`
  so scheduled runs follow the fork or renamed organisation. Failure messages
  now distinguish errors before publication from failures during GitHub writes
  and name a missing `--repo` or `--token-file` value.
- The held-pipe image-proof subprocess test starts its 200 ms cancellation
  deadline once the helper confirms that its grandchild runs, instead of at
  the call. Start-up of the two test binaries has its own 10 s bound, so host
  load at launch no longer fails the test. A silent helper mode keeps the
  call's own timeout under test. The test proves the grandchild ended by
  polling `/proc` for its recorded process identity, so a delayed grandchild
  cannot hide a cancellation that only closes the pipes (#555).
- Process-group cleanup no longer fails on macOS when the kill that follows
  the reaped group leader answers EPERM. A macOS runner measured 38 EPERM
  answers in 200 such kills with no group member left, and a second kill
  200 ms later answered ESRCH for every one; the workstation runner reported
  them as failed cleanups. `boundedexec` now
  holds the one group kill for the workstation runner and the bounded
  subprocess helpers: after an EPERM it probes the group every 10 ms, for at
  most 200 probes or 2 s, until ESRCH shows the group is gone. An EPERM that
  outlasts that bound is still returned as an error. A group id below 2 is
  refused before any signal, because a kill aimed at -1 reaches every process
  the caller may signal instead of one group (#393).
- The fixture-026 isolated-child result test derives its child deadline from a
  measured baseline plus a stall allowance and reports the reason for an
  abstention. The production child deadline remains 15 seconds.
- Workstation output-lock `retain()` and `release()` take an optional
  per-call `timeoutMs` that bounds each of their I/O calls, so a test can
  shorten the release deadline without shortening the lock's acquire I/O bound.
  The fixture-020 lock tests had passed 1000 ms to `acquireLock`, which also
  bounded the real exclusive open, write and `fsync`. Under load (load1 52.5)
  `make verify-all` failed both late-reader cases with a `sync` deadline
  before the release case started. A planted slow-`fsync` case now covers the
  split.
- The Go gate and the CI Go lanes run the tests with `-count=1`, because the
  `go test` cache does not key files outside the `tooling` module and replayed
  a stale pass for an edited fixture input
  ([Decision 0131](decisions/0131-run-the-go-tests-without-the-test-cache.md),
  #459).
- Research-watch link extraction stops at Markdown delimiters (code spans and
  emphasis), keeps GitHub's autolink rules for non-ASCII paths, IPv6 hosts and
  trailing punctuation, drops URLs ending in an encoded backtick (`%60`), and
  skips release tags decoding to a backtick. A URL is dropped when its
  normalised form would not re-extract to itself, for example when IDNA maps a
  host character to a quote or brace.
  A malformed URL is dropped, and a release URL with a malformed escape yields
  no release tag, instead of aborting the run. The ingester refuses to
  republish a retained lead whose stored links break these rules and prints up
  to 20 public refused links; refused links in the local private catalog stop
  the run too and are counted without their values. The recovery guide covers
  a retained record from a repository that turned public, and removes only the
  affected origin instead of the whole entry.
- PDF renderer base images are fetched in their own bounded phase before
  the image build: 10 minutes per attempt, 3 attempts per image, 30 minutes
  for the phase. A slow first fill after a digest change now fails naming
  the image instead of exhausting the image build's `build_seconds` window,
  which the build keeps in full
  ([Decision 0120](decisions/0120-fetch-renderer-base-images-in-a-bounded-phase.md)).
- PDF renderer builders no longer outlive a failed or cancelled run.
  Removing outdated cached builders stops when the run is cancelled or its
  build deadline expires, tolerates a parallel render that removed the same
  builder first, and a per-run builder whose creation fails is removed
  instead of left behind; a newly created cached builder is inspected
  against the BuildKit lock before use.
- A `20w` command that rejects its arguments now says why on standard error. Twenty of 29 commands exited with code 2 and printed nothing for a stray positional argument or a missing required flag. `ci plan`, `ci messages` and `publication verify-pdf-reproducibility`, together with the `ci-plan` and `pdf-proof` binaries that share their parsers, now print a one-line diagnosis; every other such command prints `invalid arguments` and its line from the `20w` usage text. Exit codes are unchanged.
- The CLRS shakedown no longer fails a case whose journal write takes longer than 100 ms. The decision, invocation, verification and terminal events were recorded under a fixed 100 ms deadline separate from the case deadline, so a slow file sync on Windows reported an event that was already on disk as a deadline failure. Each record deadline now follows the case deadline; the three journal events keep 100 ms as the floor so that a case that overran still records its event (#322).
- The installed-dependency drift test for PDF reproducibility no longer fails intermittently. The two proof builds run concurrently, so the test's edit to `package.json` could land while the other build's preflight read the file. The test wrote with a truncating write, which let that preflight see an empty file and report a size error instead of drift. The test helper now replaces the file through a renamed temporary file, retrying the rename a bounded number of times on Windows, and the test accepts each of the three drift refusals the timing can produce (#319).
- Tag display equations in the book PDF's structure tree. Chromium's tagged PDF has no mapping for MathML and KaTeX hides its glyphs from accessibility, so display equations were missing from the structure tree. The renderer now labels each one as an image whose alternate text is its TeX source, so it appears as a `Figure` at its reading position; inline equations remain untagged ([Decision 0110](decisions/0110-tag-book-pdf-display-equations-as-figures.md), #17).
- Keep display equations in source order in the book PDF's raw text extraction. KaTeX glyph boxes are positioned, so Chromium painted them after the following prose; print-only positioning of the book's flow blocks restores paint order without moving layout. The four equation sentinels now assert introduction, equation and explanation order; the equations remain absent from tagged structure text (#17).
- The Pages development server's readiness deadline now starts before Vite loads its configuration. Under host load the configuration load alone took over two minutes outside the budget, so the calling test hook's timeout fired first and reported a plain timeout instead of the `UNDECIDED: host starved` diagnosis. A server created after the deadline is closed, and the environment is restored again when it settles (#281).
- Translation candidates, PDF reproducibility receipts and PDF-tools receipts confine their private output to `.workingdir/` and refuse the retired `.workingdir2/` location. The math and portable-operation scans skip `.workingdir/`, and the translation and CLRS container docs name the new folder.
- The portal and research-object browser tests no longer time out on a busy host. Vite's cold dependency pre-bundle and module transforms took over 60 seconds under planted load, and that time counted against the browser wait budgets. `scripts/lib/pages-dev-server.mjs` now starts the Pages development server, warms both entries and every module they reach through a dynamic import, which Vite does not pre-transform, waits for the dependency optimizer to settle, and only then reports ready, with its own five-minute deadline outside the browser budgets. The portal test also waits for the overview sections and the corpus drawer trigger before it touches them. The continuous-book render wait has a 90-second budget because, with every CPU busy, the browser's own render work measured 9 to 13 times its idle duration; every other browser wait keeps 30 seconds (#281).
- The shared Pages development server no longer breaks the tests that run after it. Vite sets `NODE_ENV` to `development` when it creates a server and never restores it, so a later in-process Pages build bundled development modules and reported `THIRD_PARTY_NOTICES.txt` as stale; `scripts/lib/pages-dev-server.mjs` now restores `NODE_ENV`. The dependency optimizer rerun during warmup also sent a full reload while no browser was connected, which Vite holds and delivers to the first client that connects, so the first portal page reloaded itself after the test had seen it render. The helper now takes that held reload on a throwaway HMR connection before it reports ready (#281).
- Commits that the research-watch publisher makes through the GitHub API end in a `Signed-off-by:` trailer for the identity in the checkout's Git configuration, so the sign-off check accepts the ingest pull request; a missing or malformed identity stops the run before the ingester starts.
- The CLRS specialist image test takes the expected Go builder digest from the repository Go builder and checks only its pinned shape, so a digest update no longer fails on a hand-kept copy.
- Files that compare file identity with `os.SameFile` read path-based file information through the new `internal/fileidentity` package, which reads the identity at capture. On Windows, `os.Lstat`, `os.Stat` and some directory entries kept only the path, so information taken before a delete and recreate named the replacement and a swapped file passed the check. A Go test refuses a direct capture in such a file.
- Third-party notices take the expected Vite and Rolldown identity from
  `package-lock.json`, and the candidate-010 runtime-identity test takes the
  expected `es-module-lexer` version from the same lock. A dependency update
  no longer fails on a hand-kept copy of the version it moves.
- Segment-intersection orientation no longer fuses multiply-add on arm64, where an exactly collinear case came out as a rounding residue and changed the answer.
- The CLRS shakedown resolves the running executable's path before its real-directory check, so a test binary below a symlinked temporary directory (macOS) is identified instead of refused.
- Reject a rooted path without a drive letter and a drive-relative path in the shared relative-path validator, which accepted `/a` on Windows.
- Check text files out with LF bytes on every platform (`* text=auto eol=lf`), so the byte-compared and hashed Go inputs match on Windows runners.
- Go tests run with a canonical temporary directory (`internal/testtmp`), so the symlink-refusing path checks pass on macOS (`/var` link) and Windows (8.3 short names).
- Accept canonical `-rc.N` versions in experiment image builds and execution receipts so release-candidate builds pass the image guards.
- The CLRS shakedown takes its per-request budget from bound inputs. Production keeps 1 s; the failure and cancellation test uses one minute, so a loaded runner no longer turns an injected failure into a deadline outcome (#148).

## [0.5.0] - 2026-10-16

### Security

- Raise `github.com/klauspost/compress` in the tools module from 1.17.11 to
  1.20.3, which closes GO-2026-5841, an out-of-bounds read in `s2` that
  gitleaks pulled in. Ignore GO-2026-5932 until 2027-02-15 in
  `tooling/tools/osv-scanner.toml`: the advisory covers `x/crypto/openpgp`
  in every release, and govulncheck finds the package never called.

- Build and attest releases inside the local reusable builder required by the
  declared SLSA Build L3 policy. Sign fresh image digests and final checksums
  with keyless Cosign, publish a reusable checksum signature bundle, and
  attest a tagged-source SPDX SBOM to the release assets
  ([Decision 0101](decisions/0101-build-releases-in-a-reusable-workflow.md)).
  Consumer verification now names `release-build.yml` as the trusted signer.

- Re-resolve the CLRS generator's urllib3 dependency from 2.7.0 to 2.8.0 for
  GHSA-8988-9cw3-xx77, GHSA-vxq7-64xx-v4gw and GHSA-gh4c-6fx4-qh6g.
  Only urllib3 receives a later cutoff; the global cutoff and every other
  package block remain unchanged
  ([Decision 0100](decisions/0100-lift-the-urllib3-cutoff-in-the-clrs-generator.md)).
  The retained SBOM bundle that CI checks moves to the
  `clrs-sbom-bundle-2026-10-16` prerelease, scanned from the image rebuilt
  with the new lock.

### Added

- Accept canonical `vMAJOR.MINOR.PATCH-rc.N` release tags alongside final
  tags. Candidates stay GitHub draft pre-releases so no DOI is minted;
  consumers verify draft assets with authenticated `gh release download` and
  `gh attestation verify --signer-workflow` naming `release-build.yml`.
  Images keep only the exact rc tag. Release manifests use the base version
  before the suffix
  ([Decision 0102](decisions/0102-accept-release-candidate-tags.md)).

- Research-watch publication wrapper `scripts/research-watch-publish.mjs` runs
  the daily lead ingester and publishes updated public catalogs to branch
  `research-watch/ingest` as a pull request against `main` using GitHub GraphQL
  `createCommitOnBranch`, providing web-flow signed commits without local Git
  pushes. Credentials are read strictly from systemd credential storage, with
  hard allow-listing of the three ingest output files, bounded timeouts and
  retries, and `--dry-run` inspection.

- Read-only research-watch ingestion v1 (#267) merges fleet issue leads by
  external identifier, retains closed items, and keeps private origins out of
  the public repository. The CLI has offline tests; no workflow is added yet.

- The adoption matrix checks the *Physarum* solve-cost lead against primary
  sources (issue #231). Tero, Kobayashi and Nakagaki (2007, eq. 6) solve a
  network-wide Poisson equation for node pressures at every update, by
  incomplete-Cholesky conjugate gradients, and Bonifaci et al. (2012) and
  Straszak and Vishnoi (2016) have the same structure. No source states the
  per-step cost as a function of network size, so the entry records the
  bounded step count of Straszak and Vishnoi's Theorem 1.3 instead. C-027 is
  unchanged. `research/references.bib` gains the three sources.

- A browser test now opens the built site, not only the development server.
  `scripts/github-pages-dist-browser.test.mjs` serves `dist-github-pages/`
  with `vite preview` and opens the portal root and one document route in
  headless Chromium. It requires every script that the portal and book entry
  pages reference to load as JavaScript, and it fails on any failed
  same-origin request. It runs in `npm run test:site-build` after
  `npm run build` and fails, rather than skips, when the build is missing.
  With the book entry script, a lazy document chunk or `index.html` deleted
  from the build, the test fails.

- `npm run validate:plots` runs `scripts/generate-plots.mjs --check`, which
  renders every plot in memory and fails when a committed SVG under
  `public/plots/` is missing or differs. The check runs in the aggregate gate
  and the research lane, and `scripts/research-gates.test.mjs` plants an
  edited and a missing plot to show that it fails on each. Its first run found
  `repeated-stimulus-skipping-cell.svg` stale in the last digit of two
  coordinates. Node 24.21.0, 26.8.1, 26.10.0 and 26.11.1 all render the same
  new bytes, even from the commit that added the plot, so the runtime that
  wrote the committed file is unknown. The plot is regenerated with the pinned
  Node 26.10.0.

- Five research and site gates now have tests that plant the defect each gate
  exists to stop. `scripts/research-gates.test.mjs` runs
  `validate-science-taxonomies.mjs`, `generate-taxonomy-depth.mjs --check`,
  `generate-field-coverage.mjs --check` and `audit-test-coverage.mjs --check`
  on a copy of their inputs: the unchanged copy must pass, and a repeated
  code, an undefined claim, a changed source byte, an edited or missing
  generated page must each fail with the gate's own message.
  `scripts/validate-github-pages-build.test.mjs` does the same for the built
  Pages artifact after `npm run build`, with a linked page, an edited
  `robots.txt`, a root `_worker.js` and a public source map. With one check
  removed from each gate, the matching planted cases fail. The tests run as
  `npm run test:research-gates` and `npm run test:site-build` in the research
  and site lanes, and `npm run validate:policy` refuses an aggregate gate that
  drops either.
- Two regression tests cover fixes that had none. A browser test in
  `scripts/github-pages.test.mjs` reads the computed list markers of rendered
  portal prose (disc, decimal, and circle and lower-alpha for nested lists,
  all outside) and fails once the list rules in `app/globals.css` are
  removed. A policy test builds a temporary tree and checks that the
  portable-operation scan skips `.claude/worktrees` but still reports a
  PowerShell script elsewhere under `.claude` and in the source tree.
- Command tests now cover `20w github sync-labels --check`,
  `20w github sync-metadata --check`, `20w release
  compare-publication-manifest`, `20w translation import-candidate` and
  `20w publication verify-pdf-tools-candidate-bundle`. Each command gets a
  rejected input (bad colour, duplicate JSON key, drifted milestone, remote
  repository flag, digest mismatch, stale source, unconfined output, malformed
  or wrong-length digest) and, where the inputs exist offline, an accepted one.
  Disabling any of the guarded checks makes a test fail.

- The Go tests run under the race detector, as Decision 0088 already
  required of the complete Go gate: `test:go` and the CI Go lane now call
  `go -C tooling test -race ./...`. The whole module passes in about 80
  seconds locally. A planted test with two unlocked goroutine increments
  passes without `-race` and fails with it. Both CI Go jobs also run
  `go vet` for `windows/amd64` and `darwin/arm64`. Release builds withhold
  every target the build host cannot execute, so the Windows Job Object
  code and the macOS process-tree code were compiled nowhere before. A
  type error planted behind a `windows` or `darwin` build tag passes Linux
  `go vet` and fails the matching target. Engineering policy refuses either
  gate when it is missing, conditional, allowed to fail or out of order.
  This type-checks both platforms but does not run them; no CI job runs on
  Windows or macOS.
- CI scans the Git history for secrets. The new `Secret scan` job runs
  gitleaks v8.30.1, pinned in `tooling/tools/go.mod` with a `tool`
  directive, with `golang.org/x/crypto` raised from the 0.35.0 gitleaks
  asks for to 0.57.0, past nine advisories fixed in 0.52.0. It first runs
  `20w security gitleaks-canary`, which commits a GitHub token shape built
  at run time to a temporary repository and fails unless the scanner
  reports exactly that one `github-pat` finding. Only
  then does it scan every commit reachable from `HEAD` with the rules of
  `.gitleaks.toml`, and any finding or scanner error fails. Four findings in
  existing history are not credentials (a workflow file name, an Ed25519
  public key twice, one sentence of prose); `.gitleaksignore` lists each by
  its exact fingerprint with the reason. `CI success` requires the job,
  `.github/rulesets/main.json` requires its context, and
  `npm run validate:policy` refuses a job that skips the canary, scans less
  than the full history or can pass on failure. Decision 0099 records the
  job and the two scanners it does not add.

- Local Git hooks now gate this repository. The Praetor engine is pinned to
  one commit by `PRAETOR_REF` in `.github/workflows/ci.yml`;
  `.config/lefthook/engine.sh` runs exactly that commit for the hooks and
  `make verify-all`, and the adoption files are refreshed at it. Until
  2026-10-11 no hook had run here and CI was the only gate. The refresh
  records 632 engine findings as baseline debt and names 35 Markdown files
  the style gate skips, six of them for good; both lists shrink through
  issues in the "Ongoing — Code health and deduplication" milestone. Agent
  context is compiled for Claude, Codex and Gemini only, and the fifteen
  tracked files of other clients and editors are removed. The release
  workflow's distance from the declared supply-chain level (provenance at
  SLSA level 2, no cosign step, no counted SBOM step) is a dated exception
  until 2027-01-09. Files that the engine writes and locks (a minified
  figure bundle, vendored source, a Markdown gate script) fail this
  repository's code-shape audit, lint, type check and docs validator; each
  gate now holds a list of named entries, one path with its exact rule,
  diagnostic or link target, that end on 2027-01-09 and fail once expired or
  unused. The docs validator reads a client's copy of a skill once when it is
  byte-identical to the file under `.agents/skills`, and skips the engine's
  private state folder. Decision 0095 records the pin, the carve-outs and
  the dated exceptions.

- The ruleset that protects `main` now also requires signed commits,
  dismisses a stale review on push and requires `CI impact plan` and the two
  CodeQL jobs. `Go API Compatibility` and `Documentation Governance` became
  required later the same day, once `main` reported both.
  `.standards.yaml` declares that one person maintains the
  repository. Nothing live was loosened. Decision 0096 records the change
  and partly supersedes decision 0085.

- `20w ci messages` refuses a `Co-authored-by` trailer that names a tool or
  model, and a generated-with footer, in commit messages. The `impact-plan`
  job runs it on the commits a pull request or a push to `main` adds, so the
  76 such lines already in history are not read and nothing is rewritten.
  `--message-file` checks a squash body before the merge. Authorship stays
  with people; material tool use is disclosed in the pull request or under
  `research/disclosures/`. Decision 0093 records the rule.

- `npm run record:book-provenance` re-records the book source digest in
  `public/downloads/book-manifest.json` and
  `scripts/book-pdf-semantic-baseline.json` without a render when the only
  changed book sources are the dependency records listed in
  `scripts/book-render-free-sources.json` (`package.json`,
  `package-lock.json`, `tooling/go.mod`, `tooling/go.sum`). It refuses any
  other changed book source. The CI renderer job now ends by comparing its
  fresh renders with the published PDF and manifest, so a dependency update
  that changes the rendered bytes fails there. Decision 0090 records the rule.

- The adoption matrix records a dated disposition for flow-reinforced
  topology outside expert routing: *Physarum* and mycelial flow rules are not
  adopted for live packet or telemetry routing, and the practical
  adaptive-sampling idea from an engineering review deduplicates to selective
  allocation and prediction-error allocation (P-001, P-007) rather than a new
  organism-inspired component. No claim, principle or status changes.

- `research/mechanism-index.json` lists every `C-` claim, `P-` principle
  bundle, candidate and `F-` fixture with its title or statement, status and
  source path, so agents and other repositories can resolve identifiers
  offline. It is generated (`npm run generate:mechanism-index`), carries no
  claim of its own, and `npm run validate:mechanism-index` fails when it is
  stale. Claim parsing moved into `scripts/lib/research-ledger.mjs`, shared
  with the coverage audit, whose output is unchanged. Decision 0089 proposes
  the schema.

- `docs/start-here.md` explains how to read the project's evidence statuses
  and summarises every concept chapter in plain language: its question, its
  current status and a failure condition, each taken from the chapter's own
  *Scope*, *Evidence status* and *Failure modes* sections.
  `docs/glossary.md` defines the project's own vocabulary and links each
  term to the file that defines or enforces it. Both pages are additive
  navigation; no chapter, claim or decision changes. The README and the
  repository map link to them.

### Changed

- Remove eight exact-duplicate standalone Mermaid groups, retaining their
  Markdown owners and reducing the duplicate baseline from 48 groups to 40.

- Renovate extends the family preset `github>plurano/horistes` instead of
  `config:recommended` and `:dependencyDashboard`, and drops the automerge
  keys the preset now sets. The preset also brings sign-off on Renovate
  commits, its GitHub runner rule and its ignored-author list. The
  repository keeps its own rules: the Node and npm constraints, the
  workflow-input lock note, exact npm pins, the major-upgrade labels, the
  Praetor-managed file list and the stricter seven-day minimum release age.
  TypeScript is held below 7 until a typescript-eslint release admits it,
  and ESLint and `@eslint/js` below 10 until eslint-plugin-react and
  eslint-plugin-jsx-a11y releases admit ESLint 10.
- Mermaid moves to version 12. Its diagram layout pulls in `elkjs@0.9.3`
  under the Eclipse Public License 2.0, so the web edition now bundles one
  weak-copyleft module. `THIRD_PARTY_NOTICES.txt` carries the full EPL-2.0
  text, and `LICENSING.md` states where the module's source code is. The
  notice generator refuses a bundled EPL-2.0 package that `LICENSING.md` does
  not name at its exact version, so each update has to renew the offer. The
  book is re-rendered for the new diagram output, which grows it from 414 to
  421 pages. The taller diagrams pushed one display equation onto the page
  after its introducing sentence; a print rule now keeps a paragraph on the
  same page as the display equation that follows it, and the semantic
  baseline records the moved sentinel pages. The KaTeX override that keeps
  Mermaid on the root `katex@0.19.0` now names `mermaid@12.1.0`; under the old
  `mermaid@11.17.2` key the lock regained a nested `katex@0.16.47`, which is
  affected by GHSA-238p-pmpm-9mq7.

- es-module-lexer moves to 3.0.3. Version 3 names its import record fields
  (`type`, `specifier`, `glob`) instead of the terse version 2 fields, so
  Candidate 010's runtime identity and source bundle read the new fields. A
  template-literal dynamic import now reports a glob specifier; both readers
  treat it as non-literal, and the runtime identity still refuses it.
  `runtime-identity.test.mjs` covers template, computed, concatenated and
  literal dynamic imports. The book provenance record is renewed without a
  render under [Decision 0090](decisions/0090-re-record-book-provenance-for-dependency-records.md).

- Private working state and evidence move from `.workingdir2/` to the ignored
  `.workingdir/` folder. The agent contract, the publication-design and
  research-design skill references, `docs/publication-workflow.md` and the
  evidence root of `scripts/audit-book-pdf-semantics.mjs` now name
  `.workingdir/evidence/`. Auxiliary Git worktrees live outside the checkout.
  Tool caches and receipt paths in the Go tooling, `translations/README.md`
  and `tooling/clrs-specialist/README.md` still use `.workingdir2/` and move
  in a separate change with their tests.

- The decision index now lists number 0086 as void. No record was ever
  assigned that number; it stays unused so later references cannot collide.

- The Praetor engine pin moves from `6622361940dc` to `3bbde0734`, engine
  `main` on 2026-10-13, one commit later. The new engine fails its audit
  when a scanner the declared standards profile names runs in no workflow.
  Here it named gitleaks, semgrep and trivy. Gitleaks now runs (see Added);
  semgrep and trivy are dated exceptions in `.standards.yaml` until
  2027-01-11, each with the reason no job runs it yet. The audit passes at
  the new pin with the recorded baseline (626 findings).

- CI now runs two CLRS retained-input tests that used to skip on every run:
  `TestSourceEntriesPinnedArchive` and
  `TestPromiseRetainedFourInputsFailBeforeEffectsWhenTampered`. The new
  `20w experiment fetch-clrs-retained-inputs` command downloads the locked
  CLRS source archive, Promise sdist and build wheels and checks each size and
  SHA-256 against `tooling/clrs-generator/lock-input.json` and
  `wheelhouse.json`. The Go lane and the full quality check run it before
  `go test` and set `CLRS_RETAINED_INPUTS_REQUIRED=1`, which turns a missing
  input into a test failure instead of a skip.
- CI now also runs `TestRetainedPromiseArchiveInputs` and
  `TestPromiseRetainedInputsExerciseCompleteFakeConsumer`, which skipped on
  every run because no Promise wheel was supplied. After the fetch, the Go
  lane and the full quality check pull the builder image named in
  `wheelhouse.json` and run `20w experiment reproduce-clrs-promise-wheel`,
  which rebuilds the wheel twice in Docker and checks it against its locked
  SHA-256. Both tests now fail instead of skipping when
  `CLRS_RETAINED_INPUTS_REQUIRED=1` is set and the wheel is missing.
- CI now runs `TestGeneratorSBOMBundleActualRetainedInput`, which used to
  skip on every run. The scanner bundle of the CLRS candidate image is
  published as five assets of the `clrs-sbom-bundle-2026-10-12` prerelease
  and locked in `tooling/clrs-generator/sbom-bundle.json` with each URL, size
  and SHA-256 and the image digests the bundle must match.
  `fetch-clrs-retained-inputs` downloads it into `sbom-bundle/`, following
  only the redirect from a release download to GitHub's release-asset host.
  CI sets `CLRS_SBOM_BUNDLE`; with `CLRS_RETAINED_INPUTS_REQUIRED=1` an unset
  bundle fails the test.
- KaTeX moves from 0.18.6 to 0.19.0. The release reports missing glyph
  metrics through `strict` as `symbolNotInFont`, which raises under
  `strict: "error"`. `npm run validate:math` renders every formula with
  `strict: "error"` and `throwOnError: true`
  (`scripts/lib/math-validation.mjs`) and passes, so no formula in the
  maintained sources hits the new error. `THIRD_PARTY_NOTICES.txt` names the
  new version. KaTeX is a book source, so the book was re-rendered: the PDF
  bytes (`pdf_sha256` `71504cda49b0`) are unchanged, and the manifest and
  semantic baseline record the new source digest.
- npm moves from 12.0.2 to 12.2.0. The locked archive in
  `scripts/npm-runtime-lock.json` and `scripts/install-locked-npm.mjs` names
  the new registry tarball by size (3054025 bytes) and SHA-256
  (`6666b48816b3`). The `packageManager` field, the install and verify steps in
  `ci.yml`, `github-pages.yml` and `release.yml`, Renovate's `constraints.npm`
  in `renovate.json`, the engineering policy and its test, and the
  contributor guide move with it. npm 12.2.0 leaves
  `package-lock.json` unchanged. The installer is a book source, so the book
  is rendered again; the PDF is byte-identical and the provenance is
  re-recorded.

- The tooling's Markdown parser goldmark moves from v2.0.1 to v2.1.6:
  parser fixes for tabs, setext headings, link reference definitions and
  code-span indices, plus one new parser option. The engineering policy
  pins the reviewed module and its exact `go.sum` lines, so
  `scripts/validate-engineering-policy.mjs` now names v2.1.6, and the stale
  v2.0.1 checksums leave `tooling/go.sum`. The Go module files are
  render-free book sources, so the book provenance is re-recorded without
  a render (Decision 0090).

- The Node.js runtime moves from 26.8.1 to 26.10.0, the newest release past the
  seven-day update delay. Node.js 26.8.2 updated OpenSSL to 3.5.8 and Undici to
  8.10.2; 26.9.0 and 26.10.0 add APIs that no project code uses yet. The
  version file, `engines`, the lock (`@types/node` 26.6.4), the workstation
  runtime policy, both container base images and the PDF renderer's Node.js
  image (index digests read from Docker Hub on 2026-10-12), the workflow
  container checks, the experiment manifests, Renovate's `constraints.node` in
  `renovate.json` and the policy tests move together. The Fixture 026 numeric
  sentinel serialises unchanged on 26.10.0. The Fixture 026 RSD-T02 runner
  release binds the runtime policy file by exact bytes, so its closure entry,
  the release digests, and the null-maturation design that names them are
  re-bound; the release stays `NO_RESULT` development infrastructure. No seed,
  configuration, protocol or result authority changes.

- The Go toolchain moves from 1.27.1 to 1.27.2. The builder image
  `golang:1.27.2-trixie` is pinned by digest `e58d6f83b341` in
  `tooling/Dockerfile` and `tooling/clrs-specialist/Dockerfile`, and the
  version moves with it everywhere it is bound: `tooling/go.mod`, the
  release identity checks in `ci.yml` and `release.yml`,
  `tooling/internal/releasebuild/build.go`, the engineering policy and its
  test, the CLRS image test and the contributor guide. The Go module file is
  a render-free book source, so the book provenance is re-recorded without
  a render (Decision 0090).

- The Fixture 019 runtime moves from NumPy 2.5.2 to 2.5.3, a bug-fix release
  (StringDType UTF-8 validation, a masked-array fill-value fix and typing
  re-exports; no change to random streams or the `PCG64DXSM` generator). The
  environment lock, the single approved wheel digest read from PyPI on
  2026-10-12, the hash-locked CI requirements, the Dockerfile and workflow
  container checks, the manifest and the policy move together. No seed,
  configuration, protocol or result authority changes; the fixture stays
  `NO_RESULT`.

- Renovate now updates lock files with the pinned Node 26.8.1 and npm
  12.0.2, set through its `constraints` option in `renovate.json`. The hosted
  bot had run its lock updates on Node 26.10.0 although `.node-version` names
  26.8.1, and the strict engine check refused them (`EBADENGINE` on #162,
  #168 and #175). The engineering policy requires both constraints to equal
  the runtime pins, so a Node or npm move has to move them too.

- Vite moves from 8.2.2 to 8.3.2, which brings Rolldown 1.2.12 in place of
  1.2.6. The site's notice list names the exact versions of the bundler
  runtime modules it ships, so `scripts/lib/third-party-notices.mjs` and its
  test now expect the new versions, and `THIRD_PARTY_NOTICES.txt` is
  regenerated. The set of credited packages is unchanged; the Vite section
  moves because its licence file now lists other bundled dependencies. The
  notices file is a book source, so the book PDF was rendered again with
  the locked renderer; it is byte-identical, and the manifest and semantic
  baseline record the new source digest.

- The Praetor engine pin moves from `9bf502ec6ce5` to `6622361940dc`, engine
  `main` on 2026-10-12, four commits later. The new engine refuses closing
  keywords that would close another repository's pull request, ships
  register skills that pass markdownlint's default rules and builds Cargo
  output below an absolute `CARGO_TARGET_DIR`. Its audit passes at the new
  pin with the recorded baseline (626 findings) and asks for no change to
  an adopted file, so none is refreshed.

- `main` admits squash merges only. The maintainer switched rebase merges off
  on 2026-10-11 in the repository setting and in ruleset `21746706`; both
  values were read back through the API that day. A pull request that carries
  several small units lands as one commit whose body lists each unit.
  `docs/repository-rule-crosswalk.md` records the new state.

- `.standards.yaml` declares the repository description, the homepage and
  the 20 topics that the forge carries, in place of three empty values, so
  the committed manifest names what a settings comparison reads. The
  homepage is declared as `https://www.cordana.dev/`; the forge held the
  `http` form on 2026-10-11 and keeps it until a maintainer writes the
  declared value.

- Every workflow job names its runner image by version, `ubuntu-26.04`, in
  place of the floating `ubuntu-latest`. GitHub starts to move the floating
  label from Ubuntu 24.04 to 26.04 on 2026-10-19, in a rollout of several
  weeks; with a named image the change happens in one reviewed pull request.
  `npm run validate:policy` refuses any other `runs-on` value, the old label
  included
  ([Decision 0094](decisions/0094-name-the-hosted-runner-image-by-version.md)).

- The update bot no longer proposes changes in `tooling/clrs-generator/`.
  `renovate.json` excludes the folder, because its lock is one reviewed
  resolution against a fixed cutoff and the five open proposals there cannot
  pass. The repository ignore list replaces the preset's list, so the eight
  preset entries are listed again and `npm run validate:policy` requires all
  nine. A dependency change in the folder is a reviewed re-resolution with a
  decision record
  ([Decision 0092](decisions/0092-exclude-the-clrs-generator-folder-from-update-proposals.md)).

- The update bot rebases one of its branches only when the branch conflicts
  with `main` (`rebaseWhen: conflicted` in `renovate.json`). The rule set on
  `main` requires an up-to-date branch, so the bot's automatic mode rebased
  every untouched branch after each commit on `main`; the merge of #191
  queued 21 CI runs for the 26 open update pull requests. A branch is now
  brought up to date when it is about to be merged. This is a trial: the
  setting is not pinned by the validator and is reverted if the queue time
  does not fall.

- Workflows read the Node.js version from `.node-version` instead of ten
  literal copies. `npm run validate:policy` now fails on a
  `node-version` input in any workflow and requires `.node-version` to hold
  exactly the reviewed runtime version. Reviewed artifact hashes and runtime
  versions in the validator and tests stay as they are; decision 0091 records
  the rule.

- Agent instruction files are now written in the terse internal register
  that Praetor's context gate requires, so
  `praetorctl compile-context --verify` passes again: the root `AGENTS.md`,
  the seven nested `AGENTS.md` files and the five skills. Rules, identifiers,
  commands, links, numbers and prohibitions are unchanged; Praetor's clarity
  floor check passes for every file. To meet the 600-word skill ceiling, two
  procedure sections moved verbatim into reference files:
  `maintenance-automation/references/maintenance-contract.md` and
  `publication-design/references/pdf-qa.md`. The compiled vendor files were
  regenerated and `AGENTS.readonly.md` was added. `AGENTS.md`,
  `tooling/AGENTS.md` and `README.md` now link decision 0088 instead of the
  superseded 0080.

- Decision 0089 is accepted: the mechanism-index schema is now a contract
  other repositories may rely on. The index and its generator are unchanged.

- Decision 0088 states the impact-scope CI and local-validation rules in one
  record and supersedes decisions 0043, 0052, 0062, 0069 and 0080, whose
  clauses had partly superseded one another. The rules in force are unchanged:
  no workflow, selector, impact map or test assertion moves. `CONTRIBUTING.md`
  and the maintenance automation map now link to 0088.

- The update bot proposes a tool version passed as a workflow input in a
  pull request of its own, no longer inside the "github actions" group. Two
  such values exist, the Python version and the Buildx version, and each is
  bound to a lock outside the workflows, so neither can merge as part of an
  action update. `npm run validate:policy` refuses an update group that
  could carry such a value
  ([Decision 0097](decisions/0097-keep-workflow-tool-versions-out-of-the-action-update-group.md)).
- The Fixture 019 runtime moves from CPython 3.14.7 to 3.14.8, a bug-fix and
  security release of 2026-09-30. The environment lock, the base image of the
  fixture's Dockerfile (`python:3.14.8-slim-trixie` at the digest read from
  the registry on 2026-10-12), the manifest, the three workflow jobs that
  provision Python and the two container checks move together. NumPy stays at
  2.5.2 with the same wheel digest. No seed, configuration, protocol or
  result authority changes; the fixture stays `NO_RESULT`.
- The renderer lock moves from Docker Buildx 0.36.1 to 0.37.2, the client
  release of 2026-09-30. The lock, the BuildKit authority digest in the
  PDF-tools and CLRS image contracts, the four workflow steps that install
  the client and the approved value in `npm run validate:policy` move
  together. The BuildKit daemon stays at 0.32.2. The published PDF keeps its
  bytes; the book manifest records the new lock digest and the renderer image
  built from it, which differs from the previous image in its lock label only
  ([Decision 0098](decisions/0098-move-the-renderer-lock-to-buildx-0-37-2.md)).

### Fixed

- PDF rendering checks the installed dependency tree for Linux x64 glibc
  bindings before invoking Docker or Buildx. A host tree installed for another
  platform fails immediately with the missing package paths and a command to
  reinstall using the pinned Node image and npm runtime.

- The portal browser tests in `scripts/github-pages.test.mjs` and
  `scripts/github-pages-dist-browser.test.mjs` poll through the shared
  bounded wait helper as well. A test now fails when any tracked test file
  polls against a wall-clock deadline.

- Browser tests retain their polling budgets under host stalls, with bounded
  wall time and explicit `UNDECIDED: host starved` failures. Keyboard overflow
  checks retry motionless scroll completions at most three times. Fixture-026
  setup measures CPU time; isolated population tests label overloaded-host
  deadline failures without dropping child-process work from the time bound.

- The code now passes the three rules ESLint 10 adds to its recommended set,
  enabled in `eslint.config.mjs` while ESLint stays at 9.
  `preserve-caught-error` found 41 errors that were rethrown without the
  original error; each now carries it as `cause`. `no-useless-assignment`
  found 8 values that were assigned and never read; they are removed. Four
  more are in the engine bundle `tools/figures/dist/player.js`, whose file
  exception now lists the rule.
  `no-unassigned-vars` found nothing. `scripts/engineering-policy.test.mjs`
  plants one case of each rule and requires ESLint to refuse it. The Fixture
  026 RSD-T02 runner release and policy-bundle inventory bind four of the
  edited files by exact bytes, so those entries, the release digests, the
  inventory digests and the null-maturation design that names them are
  re-bound. The release stays `NO_RESULT` development infrastructure. Three
  edited files are book sources, so the book was re-rendered: the PDF is
  byte-identical, and the manifest and semantic baseline record the new
  source digest.
- Engine `2d23b29` adds a pre-push gate stage that runs `make verify-all` in
  a fresh worktree without the git-ignored `node_modules`, so every npm step
  failed there (cordanaLLM/praetor#1385). Until the engine fix lands, the
  Makefile runs its npm steps through `scripts/declared-verify-npm.mjs`, which
  skips them, with a printed notice, only inside that stage and only while
  `node_modules` is absent. Its dated exception expires on 2026-10-18 and is
  removed with the engine pin bump that carries the fix.
- Both agent personas name the model tier that Praetor engine `2d23b29`
  (cordanaLLM/praetor#1341) requires: `repo-auditor` takes `pro` and
  `repo-gatekeeper` takes `flash`. Without the key,
  `praetorctl compile-context --verify` failed on `main`. The local engine
  pin `PRAETOR_REF` in `.github/workflows/ci.yml` moves from `3bbde07` to
  `2d23b29`, because the older engine copies the tier into the Claude Code
  projection unmapped (`model: pro`) while the new one maps it to a Claude
  model. The new engine locks a newer `tools/apicompat/gate/main.go`, which
  is taken unchanged from `praetorctl adopt`; the other files that adopt
  would rewrite stay as they are.

- Release notes on the forge no longer break mid-sentence. The release
  body is the CHANGELOG section, which wraps at 80 columns, and the forge
  renders every newline as a line break. `scripts/prepare-release-assets.mjs`
  now joins each paragraph and list item onto one line, leaving headings,
  fenced code, tables, block quotes and hard line breaks as they are, and
  refuses to write notes that still continue a paragraph on the next line.
  A planted wrapped section is refused, and its unwrapped form passes. The
  `v0.4.1` release body was edited to the unwrapped text; the tag and its
  assets are unchanged.
- Two CI gates no longer skip. A manually dispatched full run used to
  skip the code-shape baseline-reset check; it now compares the branch
  against its merge base with `main`, so a dispatched branch that grows a
  function and rewrites the baseline fails. Impact-mode pull requests that
  touch Go used to skip the strict-JSON fuzzer, which ran only in the full
  job; the Go lane now runs the same 30-second bounded target after its
  tests. `npm run validate:policy` refuses a workflow that drops either
  step, skips it or lets it fail. The repository rule crosswalk lists the
  `Secret scan` context the live ruleset requires.
- The native release build works again. The goldmark update to v2.1.6 left
  the release builder's reviewed dependency pin at v2.0.1, so every tag
  after that update would have failed in `build-release`; the pin, SBOM
  download location and package URL now follow v2.1.6, whose licence text is
  byte-identical to the tracked `LICENSES/goldmark-MIT.txt`. The Go lane and
  the full job now build the native binary with a placeholder `v0.0.0`
  version and run `validate docs` with it, so a drifted pin fails on the
  pull request that causes it instead of at release time.
- A full-book PDF lock left by a killed process no longer blocks every later
  render. `tmp/pdf-renderer-book.lock` now records the owner's process
  identifier, host name and a random token, written the same way by the Go
  renderer (`tooling/internal/pdfrender/publication_lock_owner.go`) and by
  `scripts/lib/atomic-file-pair.mjs`. When the lock exists, either writer
  removes it and retries once only if the record names a process on this
  host that the operating system reports as gone and the file is still the
  one it read. A running owner, another host, the earlier record format or
  any unreadable record keeps the lock, as before. Tests cover recovery, each
  kept case and the record format, and seven mutations of the checks each
  make a test fail. The Windows check uses `OpenProcess`; it passes
  `GOOS=windows go vet` locally and has not run on Windows.

- `npm run validate:taxonomies` now rebuilds
  `research/taxonomies/fine-grained-fields.json` from the official sources
  under `sources/taxonomies/2026-08-25/` with
  `python scripts/import-science-taxonomies.py --check`. Before, the gate
  hashed the sources and compared `field-depth.md` with the JSON, so a hand
  edit of the JSON passed once `field-depth.md` was regenerated. The research
  lane in `ci.yml` now sets up the locked Python 3.14.8 for that step, and the
  engineering policy refuses a script or research lane without it.

- The book PDF no longer gains a blank last page in some renders. The
  reproducibility job in main run 38372782567 rendered the same image twice
  and got 414 pages once and 415 the second time; page 415 held only the page
  footer. The legal notice ends 133 CSS pixels above the bottom of page 414,
  and any unpainted node of that height appended to `body` after `#root`
  still extends the printed flow onto a new page. Mermaid appends such a
  node while it renders and measures text. The print block of
  `app/globals.css` now hides every `body` child except `#root`.
  `scripts/book-print-tail-browser.test.mjs` rebuilds the page geometry in
  headless Chromium and requires one page with the rule, and two pages for a
  planted node when the rule is removed.

- Two Go modules that gitleaks pulls into `tooling/tools/go.mod` move past
  open advisories: `github.com/ulikunitz/xz` from 0.5.12 to 0.5.17
  (GHSA-jc7w-c686-c4v9) and `github.com/nwaples/rardecode/v2` from 2.1.0 to
  2.4.2 (GHSA-rwvp-r38j-9rgg). The gitleaks canary still reports its planted
  token.

- Go vulnerability scanning can no longer pass without scanning. The
  pre-push hook in `lefthook-local.yml` printed "govulncheck is not
  installed, skipping" and exited 0 when the tool was absent, and no workflow
  ran govulncheck. `tooling/tools/go.mod` now pins govulncheck v1.8.0 with a
  `tool` directive, and `20w security govulncheck` runs it from there. Each
  run first scans a planted module that calls `language.Parse` from
  `golang.org/x/text` v0.3.5 and fails unless the scanner reports
  GO-2021-0113; only then does it scan `tooling/`, and any reachable finding
  or scanner error fails. The pre-push hook, the `Go lane` job and the
  `Full quality` job run the command.

- The CI step that rejects a code-shape baseline reset no longer passes when
  it has nothing to compare. It used to print "No prior code-shape baseline"
  and exit 0 whenever the base commit was empty, absent from the checkout or
  without a recorded baseline. `node scripts/audit-code-shape.mjs
  --base-revision <sha>` now reads the baseline at the base commit and fails
  in each of those cases; `scripts/audit-code-shape.test.mjs` plants all
  three.

- The book renderer no longer stops when Chrome serves its DevTools target
  list before the first page target exists. `devtoolsPage` in
  `scripts/lib/chromium-cdp.mjs` read `/json/list` once and failed with
  "The headless browser did not expose a page target."; the hosted
  `PDF renderer reproducibility` job failed that way once on 2026-10-11 and
  passed on a rerun. The helper now reads the list again every 100 ms
  inside one bounded wait (60 s by default, 300 s at most) and fails with
  the same message when no page target appears in that time. Five tests
  cover the wait; four of them fail against the previous helper.

- `scripts/lib/chromium-cdp.mjs` no longer discards an error in six places.
  Browser discovery reports why each candidate path was refused, as the
  cause of its unchanged message. A socket close that fails while a
  DevTools failure is already being reported becomes the cause of that
  failure. The label for a URL that cannot be parsed is chosen without a
  caught exception. `.standards-baseline.json` falls from 632 to 626
  recorded findings, and the README block the governance engine owns names
  the new count.

- `.gitignore` ignores a private `.workingdir/` state folder at any depth.
  The rule that the governance engine writes matches the root folder only,
  so `make docs-lint` read untracked notes in a nested folder and failed in
  a checkout that held them.

- Two npm advisories no longer reach the published site. `dompurify` moves
  from 3.4.13 to 3.4.16 (GHSA-6688-9rhm-gjv2, GHSA-p98j-92pf-mc4p), and the
  second KaTeX copy at 0.16.47 that `mermaid` and `micromark-extension-math`
  pulled in is gone (GHSA-238p-pmpm-9mq7, fixed in 0.18.2): two `overrides`
  entries now resolve both to the directly pinned `katex` 0.18.6, as
  `rehype-katex` already did. `npm audit` reports 0 findings, down from 5.
  `scripts/book-edition-surface.test.mjs` fails when either override is
  removed.
- Claims C-1377 to C-1385 labelled their status field `Evidence status`, so
  the coverage audit and the mechanism index read them as `unknown`. The field
  is now `Status`, as in every other claim; the status words are unchanged
  (all `established`). The coverage report, readiness summary and mechanism
  index now count them as established.

- The locked npm tree no longer carries the high-severity `source-map-js`
  advisory GHSA-68fv-2mgg-jv7q that the CI dependency gate rejects:
  `source-map-js` moves from 1.2.1 to 1.2.2 within its existing `^1.2.1`
  ranges. Only `package-lock.json` changes; no declared dependency range moves.
  Five low-severity advisories remain below the gate's threshold.

## [0.4.1] - 2026-09-30

### Added

- Releases are archived on Zenodo, which assigns each version a DOI and keeps
  one concept DOI across versions. `.zenodo.json` supplies the archive
  metadata: title, description, keywords, EUPL-1.2 as the record licence with
  the CC BY-SA 4.0 split for research and book material stated in the notes,
  and links to the repository and the public reader. The integration was
  enabled for this repository on 2026-09-30, so `0.4.1` is the first archived
  version; `0.4.0` has no DOI.

- The topic registry of decision 0084 exists as `topics.json`, holding one
  entry: the founding topic `20w` at root `.`, with its authority paths, the
  eight chapter sections and five unsupported phrases that `docscheck` still
  enforces, and its existing book PDF, `book/` route and `README.md` front
  matter. `npm run validate:topics` reads the file with the strict JSON parser
  and rejects unknown or missing fields, more than 32 topics, repeated slugs,
  titles or PDF names, missing or linked paths, and a candidate or fixture
  number used twice across topics. A slug must be 2 to 44 lowercase letters,
  digits or hyphens, must not start with a hyphen, and must not equal an EU
  language code or the repository name. The command runs in every impact plan
  and in the full gate. No generator, validator or page reads the registry
  yet. The new `package.json` script still reaches two outputs: the book's
  source digest, because `package.json` is a book support input, and the
  site's script bundle, because `app/project-metadata.ts` imports the whole
  manifest to read its version. The book is rendered again; no reader-visible
  text changes. This is migration step 2 of
  [decision 0084](decisions/0084-multi-topic-research-repository.md).

- A registry of engineering relations between 20w contracts and code in the
  maintainer's other repositories, with no evidential authority.
  `research/engineering-relations.json` declares `NO_RESULT`, holds no JSON
  number and never targets a `C-` claim. Each row names a relation
  (`implements`, `measures`, `feasibility` or `motivated-by`) and a role that
  keeps a candidate's residual apart from its null arms.
  `20w validate relations` checks it offline: strict JSON in canonical bytes,
  targets and heading slugs that resolve, metrics quoted from the target
  contract, 40-character commits, namespaced identifiers in free text, and a
  claims ledger and workstation manifests that cite neither the registry nor
  a relation. `npm run validate:docs` now runs it. The first slice holds nine rows from four public repositories, each
  commit and path read back through the GitHub API on 2026-09-30; a private
  repository is rejected. See
  [decision 0087](decisions/0087-record-engineering-relations-without-evidential-authority.md).

### Fixed

- The release workflow's anonymous-pull gates now ask the registry directly.
  The `v0.4.0` run passed both gates while its three new GHCR packages were
  still private: the runner had already pulled the admitted digests with
  credentials, so `docker pull` under an empty configuration was answered from
  the local image store. Each gate now also requests an anonymous registry
  token and a manifest by digest, bounded to 30 seconds per request, which
  only a public package answers. The policy validator requires that probe in
  both steps.

## [0.4.0] - 2026-09-30

### Fixed

- The locked npm tree no longer carries two high-severity advisories that the
  CI dependency gate rejects: `fast-uri` moves from 3.1.6 to 3.1.8
  (GHSA-58mr-gqgx-xq4g) and both `brace-expansion` copies move within their
  existing ranges, to 1.1.21 and 5.0.12 (GHSA-q2hr-2g5m-vwhr,
  GHSA-qhr7-859c-m2p7, GHSA-6j4f-fj2g-mc7p). Only `package-lock.json` changes;
  no declared dependency range moves.

- The CLRS generator's repository-root check inspects at most 4096 directory
  levels, counting the root and the volume root, and refuses a deeper path.
  It previously looped until `filepath.Dir` reached a fixed point, with no
  scalar bound. Linux `PATH_MAX` admits at most 2048 levels, so no Linux path
  reaches the bound; paths within it are inspected as before.

- The book fragment browser test no longer lets a slow cold load consume the
  time its stability check needs (#142). One 30-second deadline covered both
  the load and the five consecutive unmoved observations, so a heading that
  reached its correct position late still failed, with correct geometry in the
  failure report. The load deadline now ends at the first visible observation;
  the stability count then has its own bound of 50 observations. The
  visibility geometry, the 0.5-pixel movement tolerance and the
  five-observation requirement are unchanged.

- The four container definitions that no digest contract pins now label
  `org.opencontainers.image.source` with `cordanaLLM/20-watts-was-enough`.
  CI smoke and local builds still carried the previous owner; release builds
  already overrode the label from `github.repository`. The engineering-policy
  validator now fails when any of the four names another source. The
  digest-pinned PDF-tools and CLRS generator contracts and the
  `io.github.lusoris.*` label keys are unchanged.

- `SECURITY.md` and the repository-rule crosswalk describe the moved
  repository as read through the GitHub API on 2026-09-28, and
  `MAINTAINERS.md` no longer calls `@lusoris` the repository owner. Secret
  scanning and push protection had been reported as enabled from a pre-transfer
  read; they were found disabled on the moved repository and enabled again the
  same day. The crosswalk now records the `PR title` check the `main` ruleset
  requires and the homepage field that still names the HTTP address.

- The local gate runs on Windows. Test fixtures that assumed POSIX now
  resolve `bash` from `PATH`, compile `.cmd` shims for fake tools, name fake
  executables the way `LookPath` resolves them on Windows, give Git the
  environment it needs under Git for Windows, compare inventories with `/`
  separators, and keep POSIX permission-bit assertions as named subtests that
  skip on Windows with a stated reason while every portable assertion still
  runs. The browser layout test pins the measurement fonts so the toolbar fold
  reads the same under Windows and Linux font fallbacks. No production code
  changed and no assertion was loosened on Linux. The portable-operation
  scanner ignores `.claude/worktrees/` like the other scanners, so an agent
  worktree with its own `node_modules` no longer exhausts its 20,000-entry
  bound. The browser harness treats a sharing violation (`EBUSY`) on Chrome's
  `DevToolsActivePort` file as not yet published and retries inside the same
  bounded wait; every other error still fails immediately. Tracks #134.

- Documentation validation skips generated agent harnesses, identified by the
  compiled-from-`AGENTS.md` banner they carry. Their repository-relative links
  resolve against their own directory rather than the repository root, and the
  harness diagram would otherwise be counted once per vendor target. The
  canonical `AGENTS.md` is validated unchanged.

- Repository manifest paths are compared slash-normalised, so every manifest
  beneath `.github` was rejected on Windows where `filepath.Clean` returns the
  host separator. Path confinement, traversal refusal and absolute-path refusal
  are unchanged; only the separator comparison moved.

- Directory synchronisation after an atomic write is skipped on Windows, where
  flushing a directory handle fails with a permission error. POSIX keeps its
  `fsync` on the containing directory; on Windows the rename itself carries the
  ordering guarantee. Affects CLRS fixture generation and shakedown writes.

- Framework build output under `.next`, `.vinext` and `.wrangler` is excluded
  from linting and from version control, alongside the existing `dist` and
  `build` exclusions. Generated route types are not project source, and were
  both gating the lint run and offered for commit.

- Ordinary PDF generation retains both exact PDF/manifest pairs when they
  disagree, without replacing the public edition. Completed evidence survives
  a later retention or cleanup failure; incomplete bundles are reported as
  such. These local diagnostics do not impersonate a reproducibility proof.

- CLRS development receipts start their diagnostic run interval before fixture
  loading, task binding and executable hashing. Deadlines and `NO_RESULT`
  authority stay unchanged. Final receipt writing and output-root closing remain
  outside this interval; it is not complete task-resource accounting.

- Successful PDF renderer runs preserve bounded retry warnings on standard
  error, with a separate identity for each render. Warning delivery errors
  are reported after comparison and cleanup. The reproducibility proof keeps
  its original outcome and retained mismatch artifacts if delivery fails.
  Rendering settings, receipt formats and the existing retry limit stay unchanged.

- PDF generation forwards SIGINT and SIGTERM into the existing renderer
  cancellation path so interrupted commands can finish bounded cleanup of
  their owned resources. Renderer budgets and exact-pair publication checks
  remain unchanged.

- The Markdown maths renderer and Pages stylesheet share one pinned KaTeX
  version. Their previous versions used incompatible internal class names.
  A version-scoped adapter override and an installed-package regression guard
  keep renderer and stylesheet resolution aligned. The long factual-memory
  status set retains its exact equation in a display block, so the existing
  local scrolling handles narrow screens without widening the whole book.

- The printed book uses its white page canvas without a redundant body fill.
  That fill's final-page extent differed between two otherwise identical PDF
  renders. Content surfaces and screen styles retain their existing owners;
  publication checks still require byte-identical independently rendered pairs.

- Math validation and delimiter formatting use parsed Markdown code boundaries,
  so literal shell examples are not treated as equations. Both commands share
  a bounded inventory that excludes worktrees, evidence and generated copies
  while retaining nested canonical documentation. Formatting preflights the
  complete change plan and replaces files atomically one at a time, reporting
  any completed replacements if a later write fails. Equation checks remain
  strict; exact math-script edits select research and site checks, with full
  fallback for unknown paths or shared validation authority.

- Local pre-commit checks follow changed contracts and downstream consumers,
  with a full-gate fallback for unknown, unsafe or shared-authority scope.
  Complete integration, merge, release and publication checks remain required.
  Reusing earlier test evidence requires unchanged tested inputs and fresh
  checks of the affected scope; it cannot establish an exact-tree full pass.
  The README and contribution guide link to this same validation sequence.

- Frozen CLRS runner leaves select the existing container, Go and release
  checks. Publication-inventory changes add site checks; shared or unknown
  authority still selects the full gate. Its usage README also selects the
  existing research checks, including notation validation of command examples.

- Browser startup waits now report process termination signals and the last
  HTTP status or recognised fetch failure on timeout. Diagnostics omit URL
  credentials, queries, fragments and response bodies; the existing deadlines
  remain unchanged.

- Presentation-only PDF checks build the locked renderer once and still
  compare two isolated PDF/manifest pairs. Toolchain changes, full plans,
  unknown companion paths and tagged releases retain independent two-builder
  proofs. Eligible CI runs can reuse a digest-checked BuildKit layer cache
  seeded by trusted main pushes; loaded image identities and both renders
  remain checked. Cache use is explicit in receipts and forbidden for releases.

- Printed readiness-stage values remain with their labels before the following
  evidence table, without changing the card layout or screen positioning.

- Printed chapter titles preserve word separation without changing font size
  or screen typography. Semantic audit failures
  distinguish remaining debt from the full retained sentinel inventory.

- CI planning and the hosted PDF proof now use private Go drivers with tested
  minimal dependency closures. They share argument handling with the public
  command and reject failed or short output writes. Experiment help, dispatch
  and handlers now have one package owner, selecting container, Go and release
  checks without scheduling unrelated workstation or renderer work. Tagged
  release proofs and full-gate authority remain unchanged.

- PDF reproducibility receipts now hash the actual image config bytes instead
  of assuming Docker's loaded image ID always names a config. Schema 4 retains
  exact proof bytes for both config-ID and manifest-ID Docker stores, while
  keeping their different manifest-evidence boundaries explicit. The bounded
  export admits the locked image's larger uncompressed classic-store layers.

- Pages browser checks wait for the document root during navigation before
  reading layout dimensions. Unexpected browser errors still fail the check.

- Pull-request path labels now cover the Go PDF renderer, PDF-tools and CI
  planner owners. Renderer-only changes retain their publication and CI labels
  when the existing labeler synchronizes metadata.
- The browser print regression now waits for Chrome's matching media-change
  event before inspecting overflow semantics, including the return to screen.
  Full-book pagination has its own bounded transition stage; the existing
  five-second semantic checks and their assertions remain unchanged.
- Focused research documents now expose the book and PDF routes once, compact
  exact identity pairs into labelled rows on narrow screens, and show at least
  one complete line of canonical prose in the initial `390 x 844` viewport.
  The 320-pixel reflow boundary still keeps long revisions and routes inside
  the document width.
- Both PDF commands now reject a stale or incomplete installed npm dependency
  tree before image work, and stop if package metadata changes before rendering
  or publication. This catches copied installs such as KaTeX 0.18.4 against a
  0.18.5 lock without downloading packages or claiming payload-byte attestation.
- Decision 0072 runs the three independent site-browser contracts in
  process-isolated Node workers with a concurrency ceiling of two instead of
  one serial process. The first live three-worker run exhausted its unchanged
  fragment-stability deadline under contention despite ending on a visible
  target, so two workers retain overlap without repeating that level of
  contention.
  Every assertion,
  viewport, route, source identity and deadline stays exact. Vite now binds all
  three ephemeral listeners in-process with private caches and in-memory config
  loading; Chrome owns each ephemeral debug port until shutdown. Test
  cancellation reaches HTTP and DevTools waits, and ordered cleanup settles
  every browser, server and profile step. Direct CSS, research-object and CDP
  test leaves now select only their executable site or release consumers;
  package and shared renderer-helper changes remain full-gate authority. The
  301-second group from full-plan run 33950189857 is the comparison baseline;
  issue 7 remains open until a complete live gate proves the three-to-five-
  minute target.
- PDF semantic baseline tests and their dedicated audit helper now select the
  release lane rather than expanding to full CI plus renderer reproducibility.
  Production PDF finalisation, the manual Poppler audit, unknown scripts and
  selector changes remain fail-closed.
- Decision 0073 makes one deterministic USTAR the only PDF-tools candidate
  publication and consumer authority. It contains the canonical `NO_RESULT`
  receipt and all three hash-bound candidate streams, is reproduced twice from
  unnamed staged descriptors, and becomes visible through one no-replace
  `linkat`. Separately named files remain non-authoritative convenience copies;
  successful candidate preparation leaves no standalone receipt. The consumer
  verifier requires an independently recorded outer SHA-256 and rehashes every
  member. Descriptor traversal closes ancestor-symlink and cleanup races while
  retaining exact partial evidence; arbitrary same-UID mutation remains outside
  the producer boundary. Unsupported platforms and filesystems fail closed.
- Decision 0070 makes Fixture 026 check a missing arm commitment against
  existing evaluator state before invoking the isolated policy bank, so a
  bounded policy timeout cannot mask deterministic resume corruption. The
  policy regexes and frozen VM deadlines do not change. The complete local Go
  workstation aggregate now defaults to four active process trees inside its
  hard ceiling of eight; the separate GitHub matrix keeps its eight-job bound.
  All paths remain development validation with `NO_RESULT`.
- The deterministic PDF finaliser now gives Chromium's `Strong` and `Em`
  structure types an explicit PDF 1.x compatibility mapping. Poppler's 627
  unknown-type diagnostics are removed without changing the page content or
  canonical HTML. Six nonlinear reading-order sentinels remain `known-debt`;
  this is not a PDF/UA or WCAG conformance claim.
- Decision 0069 makes the CI impact planner map a deleted file through its
  former repository path instead of sending every deletion through the complete
  workstation and container gate. Loadable selector and full-authority changes,
  plus unknown paths, still select full; a missing or invalid mapping blocks
  planning. Git-classified renames and copies, type changes, and non-regular
  object modes remain full-plan boundaries. The projected plan schema is now 2
  so the changed reason and mode contract cannot be mistaken for schema-1
  output.

- Trusted repository-metadata repair now has the pull-request write permission
  required to remove stale lifecycle labels from merged pull requests. Shared
  GitHub API reads retry only bounded transport failures and 500/502/503/504
  responses; writes remain single-attempt so an uncertain mutation is never
  replayed blindly.
- Release PDF rendering now receives the exact commit produced by the tag
  preflight and refuses a checkout at any other revision. Policy validation
  requires the unique reviewed step, its exact tag-and-commit command and only
  the two verified outputs; missing, ambient, reordered, conditional or
  failure-tolerant variants fail closed.
- The locked browser-targeting toolchain now uses Browserslist 4.28.8, closing
  the two high-severity unbounded-memory advisories reported by Dependabot and
  OpenSSF Scorecard. The regenerated book manifest and semantic sentinel bind
  the dependency change without changing the rendered PDF bytes.
- Portal document changes now focus the destination heading and keep fragment,
  back and forward navigation aligned with that focus. The document rail uses
  native links, so new-tab, modifier-click and copied-route behaviour remain
  available alongside same-tab client navigation.
- The assembled web book now exposes one title-level heading, nests chapter
  headings beneath it without shrinking their visual role, and offers a
  keyboard skip path to the first chapter. Its generated no-JavaScript surface
  now contains the same canonical manuscript instead of only a link index and
  gives every table an explicit keyboard-scroll fallback where runtime overflow
  measurement is unavailable. Hydrated tables remain focusable only when they
  actually overflow. Shared inventory and real-browser checks bind all 51
  chapter fragments, heading levels and skip-link continuation to the canonical
  source corpus. This is a bounded semantic repair, not a WCAG or PDF/UA
  conformance claim.
- In the hydrated reader, code blocks, display equations, tables and diagrams
  now enter the keyboard sequence only when they actually overflow. Each active
  region has a contextual accessible name, a visible scroll cue and a focus
  ring; resize observation removes that extra navigation stop when the content
  fits again. Generated no-JavaScript book and help surfaces retain their
  explicit keyboard-scroll fallback because they cannot measure runtime
  overflow.
- Continuous-book deep links now restore every chapter and heading below the
  responsive action bar on cold load and later hash navigation. Internal book
  links remain in the namespaced edition while preserving the current Pages
  base path, query and route; a real-browser desktop/mobile regression guards
  the observable clearance.
- The page-27 biomimetic-transfer figure now uses a print-safe vertical flow.
  Print hides the screen-only overflow cue and resets the diagram caption from
  sticky positioning so the caption stays with the figure before the following
  prose. The diagram's nodes, edges, labels and scientific meaning are unchanged.
- Long entries in the continuous book's generated field-coverage lists now
  wrap within the reading column at 320 CSS pixels while wide diagrams retain
  their labelled local scroll regions. Browser coverage now also verifies the
  existing action bar in a 720 CSS pixel viewport rendered at DPR 2.
- Linked operational manifests outside the public reader-artifact allowlist
  now remain canonical GitHub-source links instead of being copied under
  hidden static paths that the Pages safety validator rejects.
- Renderer image identity is now stable across the locked two-fresh-builder
  comparison. Lock schema 3 requires BuildKit's layer-timestamp rewrite and
  records compatibility version 30 as the reviewed BuildKit 0.32.2 default;
  the Go renderer rejects rewrite warnings before it records the image ID. A
  real-Docker release acceptance now rebuilds the final context without cache
  in two separate pinned builders, compares the image, config and manifest
  identities and complete PDF/manifest outputs, and retains a bounded receipt.
- Release preflight now locates an exact tag through GitHub's GraphQL API and
  reads the resulting numeric release through REST. Draft releases are no
  longer misclassified as absent, while malformed, ambiguous and changed
  identities still fail closed.
- Candidate 010 source identity now resolves loose and packed branch references
  through Git's linked-worktree common directory. Its normal checkout and
  Git-free frozen-capsule verification paths retain their existing authority.
- Browser verification now waits through a bounded termination grace and
  forced-exit interval, then retries temporary-profile removal through a
  bounded filesystem backoff. This covers both a still-running Chromium
  process and late child-process writes after the main process exits.

### Added

- The `v0.4.0` research-output disclosure records contributors, support,
  competing interests and material AI use for this snapshot, including the
  automated (not human) review of the mycorrhizal audit update. It also
  corrects the `v0.3.0` record: that release's workflow run failed, and its
  workflow-created draft was published outside any run, so the approval
  evidence the `v0.3.0` disclosure names does not exist as stated. The `v0.3.0`
  record keeps its text and gains a dated pointer to the correction.

- An accepted decision record for hosting several research topics in one
  repository. The founding topic keeps its published paths, identifiers and
  routes as registry entry `20w`; new topics go under `topics/<slug>/` behind
  a topic registry. Claims, candidates and fixtures each keep one number
  sequence across topics, the principle registry and `research/audits/` stay
  shared, `/` stays the founding topic's portal, and a smaller hypothesis is a
  topic entry without a book. The record changes no file location. See
  [decision 0084](decisions/0084-multi-topic-research-repository.md).

- The transfer to `cordanaLLM/20-watts-was-enough` is recorded as completed on
  2026-09-16, with the post-transfer checks decision 0083 left open. Its step 5
  no longer re-applies `.github/rulesets/main.json`: that Praetor scaffold
  would require an approval the single maintainer cannot give and would drop
  the CodeQL rule, so the live `main` ruleset, which survived the transfer,
  stays authoritative. Package visibility waits for the first release after the
  transfer. See [decision 0085](decisions/0085-keep-the-live-main-ruleset-across-the-transfer.md).

- The repository is prepared for transfer to `cordanaLLM/20-watts-was-enough`.
  The Go module path, repository URLs, `CITATION.cff` and the standards manifest
  owner follow the new owner; the name is unchanged so published citations keep
  resolving. Historical decision records keep the owner they were written with,
  and published container images keep their pinned identity until they are next
  rebuilt. See [decision 0083](decisions/0083-transfer-the-repository-to-cordanallm.md).

- Registry image names in CI and release derive from one validated lowercase
  `IMAGE_REPOSITORY` instead of the case-preserving `github.repository`,
  because GHCR, BuildKit and the `20w` image validators reject an upper-case
  owner such as `cordanaLLM`. GitHub release lookups and attestation
  verification keep the case-preserving identity, and the policy validator pins
  which consumer receives which form. The Fixture 007 and Fixture 019
  manifests, schema and catalogue now declare `ghcr.io/cordanallm/...`, the
  only identity the transferred repository can publish; the digest-pinned
  PDF-tools and CLRS generator contracts and the `io.github.lusoris.*` label
  namespace are unchanged.

- Praetor repository governance, with `AGENTS.md` compiled to six vendor agent
  harnesses. The canonical contract is unchanged and keeps its authority;
  `CLAUDE.md` is now generated from it and must not be edited directly. The
  `planning-artifacts` archetype is pinned explicitly because auto-detection
  selects a backend-service profile from `package.json`. Existing HISS
  infractions are baselined so current code stays legal while new code is
  gated; a baseline records what was already present, not quality. See
  [decision 0082](decisions/0082-adopt-praetor-repository-governance.md).

- `run-clrs-shakedown` executes the frozen 48-example local Go development
  tree through the existing controller, specialists and held verifiers. It
  requires an independently retained input hash and preserves bounded,
  no-overwrite event evidence. Its read-only checker replays the existing
  policy and verification rules; both modes remain `NO_RESULT`, with energy
  unavailable and image admission unchanged.

- `prepare-clrs-loaded-image` connects a checked CLRS archive to an
  already-loaded local image and writes the original metadata and bounded
  receipt for managed generation. Docker checks are read-only; preparation
  neither acquires an image nor changes `NO_RESULT` or admission.

- The read-only Go command `inspect-clrs-image-archive` verifies a supplied
  candidate archive, preserves original image metadata and checks ordered
  layer identities within fixed byte and time limits. It needs no Docker or
  network access; a match does not admit or publish an image.

- One explicit `generate-clrs-fixtures --execute` command runs the fixed CLRS
  generator in an already-loaded local image, validates six files and 48
  examples, and preserves bounded execution and cleanup evidence. Its portable
  `--check` mode verifies a retained bundle without Docker or writes. Both
  remain `NO_RESULT`; neither admits an image or authenticates external runs.

- A Go command renders the fixed CLRS generation program directly from the
  existing source, grid and image contracts. It preserves the tested upstream
  configuration binding without maintaining a separate task or seed list;
  rendering a program does not execute it or admit the generator image.

- A read-only Go command compares two complete CLRS fixture directories and
  checks both through the existing source-bound importer. Its bounded JSON
  report records exact file and tree identities, byte differences and imported
  counts without treating matching construction fixtures as a research result
  or admitting the generator image.

- A read-only Go checker verifies retained CLRS scanner-bundle identities and
  matches locked wheels to installed Python metadata. It reuses the original
  scanner records without rerunning the scan or treating consistent metadata
  as authenticated execution, licence approval or image admission.

- A Go candidate-context command packages the pinned CLRS source, selected
  wheels and verified historical Promise evidence into a deterministic tar.
  Its read-only checker uses the same explicit inputs; offline-install
  Dockerfile generation and no-replace publication leave image admission
  blocked and preserve `NO_RESULT`.
- A Go-owned candidate command reproduces the locked Promise 2.3 wheel in two
  bounded, offline containers, checks the exact wheel and embedded MIT bytes,
  and retains a source-bound receipt with a read-only consumer. Input
  verification precedes effects; cleanup verifies ownership and removal.
  The CLRS generator image remains blocked and all output has `NO_RESULT`
  authority.

- The fungal-network audit now separates global hyphal abundance, seedling
  relatedness effects and parasite-conditioned flow from evidence for connected
  paths, kin-selected benefit or a shared controller. Three primary studies
  refine the existing Candidates 001/013 test boundaries and lifecycle costs;
  no stable claim, principle or candidate is promoted.
- Decision 0071 locks one 61-file, 823,932,066-byte Linux `amd64` wheel
  selection for the pinned CLRS generator graph. Sixty files map directly to
  `uv.lock`; the sole `promise==2.3` source build binds its sdist, three build
  tools, candidate step arguments, twice-observed local byte identity and MIT
  licence provenance while the complete build procedure and reproduction
  receipt remain explicitly missing. Go now renders a candidate manifest to a
  new path and verifies a materialised directory without Python, resolution or
  network access. Compatibility is bound to CPython 3.13, Linux `amd64` and
  glibc 2.36 from the pinned Bookworm base; verification bounds enumeration and
  bytes before hashing and rejects concurrent directory drift. No wheel payload
  enters Git, the generator image remains blocked, and all construction state
  remains `NO_RESULT`.
- Decision 0068 makes the Go workstation catalogue own each artifact's exact
  package script as well as its creation rank in one embedded machine-readable
  authority. CI consumes the projected, validated `{artifact, script}` objects
  without repeating a nineteen-arm shell dispatch. The local aggregate now
  runs core and all nineteen unchanged scripts through the same creation-ordered
  catalogue with at most eight active process trees, a 30-minute and 2 MiB
  combined-output bound per job, a closed environment, cancellation and
  post-wait tree cleanup, and a deterministic complete-failure summary. The
  strict preflight freezes exact Node argument vectors before concurrency, so a
  later package-file rewrite and npm lifecycle hooks cannot change execution.
  It also proves that the catalogue covers every discovered workstation test
  exactly once and each manifest `full_tests` path exactly once through its own
  artifact jobs. The test files, assertions, seeds, horizons and `NO_RESULT`
  boundaries do not change; issue 7 remains open for a measured complete live
  workflow.
- The Go CI projection now lists the longer recently measured workstation jobs
  first inside the unchanged eight-job concurrency bound. The exact
  nineteen jobs, static commands, tests and fail-closed success authority stay
  intact. Replaying two completed runs with unchanged durations and ideal slot
  availability projects 78–87-second shorter matrix spans. Separate renderer
  and full-quality bottlenecks remain, so issue 7 stays open until a live full
  run measures the new order and complete workflow.
- Fixture 026's three ledger-semantic resume hostiles now run in an eighth
  exact workstation shard. Two recent full-plan runs measured those tests at
  162–172 seconds inside a 377–405-second shard-5 payload; the four retained
  files accounted for 215–233 seconds. The planner, workflow and policy checks
  keep every registered test in exactly one bounded shard, while the aggregate
  local gate, assertions, seeds, horizons and `NO_RESULT` boundary remain
  unchanged. The first live full-plan run measured both new shard jobs
  successfully, while the separate PDF-renderer and full-quality bottlenecks
  keep issue 7 open.
  The first eight-shard run made the new shard green and exposed a contradictory
  150-second outer bound around tighter browser phases whose combined budgets
  are longer. The outer bound is now 240 seconds while every render, navigation,
  reflow and cleanup phase keeps its existing tighter deadline and assertion.
- Decision 0063 gives the public overview, document reader, and help route one
  parsed CSS authority with one ordered responsive family. A deterministic
  PostCSS guard now rejects same-scope selector duplication, ownership leaks,
  breakpoint drift, global CSS growth beyond its reduced ceiling, and loss of
  the publication measure or leading bounds. Book, shared-control, and print
  rules remain in the global owner; the 12-route viewport comparison stayed
  pixel-identical while `app/globals.css` fell from 4,973 to 2,302 lines. At the
  360-by-225-pixel reflow boundary, the shared mobile navigation now scrolls
  locally so every destination and its keyboard focus remain in the viewport.
- Decision 0059 makes dependency advisory checking a single explicit security
  decision in each full CI or release gate. Every locked install now suppresses
  npm's implicit audit submission; the enforcing command audits the canonical
  lock rather than the mutable installed tree. Policy tests reject audit
  fan-out, duplicate or reordered audit commands and failure bypasses.
- Decision 0057 and a trusted-main Go projection now derive pull-request
  milestones and complete managed classifications from one explicit mapped
  issue reference. The bounded workflow refreshes path labels, never checks out
  pull-request code, preserves concurrent unrelated-label edits, refuses
  ambiguous references, confirms both records before targeted writes and
  verifies both records by bounded readback. The canonical label manifest now
  also closes the accepted Conventional Commit type set across CI and metadata;
  the live ruleset now requires the separate title gate, so title edits rerun
  that small check without retaining the transitional CI bootstrap or
  restarting code tests.
- Managed issue status now follows the issue lifecycle from trusted `main`.
  Close events and the canonical metadata repair remove active status labels,
  an existing `status:wontfix` remains explicit, and reopen events reset the
  mapped issue to `status:needs-triage`. Canonical repair also restores triage
  when an open issue has no active status and removes stale `status:wontfix`
  beside one active status; multiple active states still fail closed. The
  bounded Go path preflights every mapped issue, preserves non-status labels,
  validates each mutation response and reads the result back. GitHub's maximum
  pending queues avoid the default single-slot replacement of non-coalescible
  issue and pull-request lifecycle events. Issues 54 and 55 are bound to M0 as
  tracked work items.
- Managed pull requests now use the same closed status vocabulary. Merge
  removes every status; an unmerged close removes active statuses while
  retaining an existing `status:wontfix`; reopen reruns the linked issue
  projection. The trusted workflow verifies merge state, skips path labeling
  and preserves every other label and the existing milestone on close, and
  refuses ambiguous or unknown status identities. Full metadata repair now
  discovers candidates through separately bounded managed-status and open-PR
  queries and reuses the same reconciler. The exact-reference open scan repairs
  missed reopen drift even when no managed status remains; irreducibly
  unreferenced or closed unknown-status items still require an event or number.
- A static Linux `amd64` CLRS shakedown image definition now exposes all six
  frozen exact-program specialists through one bounded stdin/stdout JSON
  contract. Its scratch runtime is exercised without network, mounts, a
  writable root or elevated privileges, and every candidate response remains
  `NO_RESULT`.
  Dataset membership, decision recording, independent exact verification and
  release admission remain outside this construction-only process boundary.
- Decision 0067 and one shared research-object projection now bind each focused
  English Pages document, its no-JavaScript fallback and the web-book cover to
  the continuous-edition label and available exact build commit. A parsed,
  non-inferred route index exposes only authored claim, principle, audit and
  experiment links, including exact claim-ledger `Used by` backlinks. Book and
  PDF routes stay adjacent; edition-specific disclosure is omitted without an
  explicit mapping; typed feedback retains the path, route, edition, revision
  and available fragment in a bounded one-line locator. Release PDF rendering
  now requires, displays and records both the verified tag and commit in its
  manifest and reproducibility receipt, while public hosts ignore query-
  provided renderer identity. Bounded Markdown traversal, source-closure
  mutation coverage, static mutants and rendered-browser checks through the
  100-record narrow-screen case reject resource exhaustion, stale or duplicate
  identity, hidden disclosure state, lost identity and Pages-base-path drift.
- The existing specialist controller now admits a route only from an explicit,
  time-bounded positive-fit and ready observation. It distinguishes
  `measured-fit`, `known-no-fit`, and `unknown`. Measured fit binds a caller-owned
  basis identifier, measurement time, and bounded expiry, after which it becomes
  unknown; the local CLRS adapters retain a separate construction-only
  `task-compatible` state. Per-request resource limits remain at the policy and
  adapter boundaries. Each frozen task accepts at most two route candidates.
  Selection and a token-backed, one-shot capacity
  reservation are atomic; per-specialist and aggregate queue and active-work
  limits, wait and readiness retries are bounded; FIFO capacity matching keeps
  overlapping routes from starving older eligible work; equal ranks break by
  specialist identity; and cancellation, deadlines and freshness are checked
  inside serialised state before invocation and after timer wakes. Typed
  rejection and fallback remain empty `NO_RESULT` construction outcomes. The
  pre-effect recheck also falls back when its positive evidence differs from
  the already recorded binding. The CLRS registry projects its six closed
  adapters into this same admission surface without adding another controller
  or operational constants.
- A digest-pinned apko/Wolfi foundation now closes the Linux `amd64` Poppler
  26.08.0 PDF-tools graph at 45 APKs. Its offline Go validator binds the config,
  lock, exact APK retention metadata, upstream source identities, the pinned
  Wolfi root recipe licence, five missing notice files, runtime containment and
  the deterministic final-layer design.
  Recorded construction checks remain `NO_RESULT`; source delivery, publication
  and exact-digest CI consumption stay open behind issue 20.
- A local-only Go reproducer now runs the exact pinned apko assembler twice,
  canonicalises the two SPDX relationship graphs, projects the base archives
  into private OCI layouts and builds the final notice layer in two fresh
  pinned BuildKit 0.32.2 instances. Their daemon networks, memory, PID, CPU,
  parallelism and exact daemon-side entitlement are checked explicitly; the
  final builds request no entitlement and use no cache or build network. It compares complete archives
  and image identities, checks licence bytes, Poppler versions, configured
  UID/GID, forbidden paths and runtime containment, then writes a bounded
  atomic `NO_RESULT` receipt. It does not create a source
  bundle, publish an image or admit a release digest. Runtime cleanup removes
  only its random alias and leaves shared untagged digest content under Docker
  cache management, so concurrent local reproductions cannot delete each
  other's image.
- The same reproducer can now prepare the issue-20 candidate at four explicit
  new paths after the complete two-build and runtime checks pass. A bounded Go
  downloader retains the 45 exact APKs and Poppler source archive by URL, size
  and SHA-256; the deterministic source bundle adds the maintained authority,
  notices, Wolfi recipe and licence, and one canonical apko SPDX document under
  a sorted `SHA256SUMS`. Relationship order is the only admitted semantic
  normalisation; the receipt preserves both raw build identities and binds the
  canonical document, source bundle and one final OCI archive inside one
  deterministic publication bundle while keeping remote publication, digest
  admission, legal conclusions and scientific use blocked under `NO_RESULT`.
  The three separately named files are convenience
  copies; the independently hash-bound outer bundle is the consumer authority.
- Decision 0055 and a source-bound Go contract now freeze the CLRS-Text
  controller shakedown to six named task families, a bounded 48-example
  construction plan and explicit fixed-four-endpoint semantics for segment
  intersection. The shared registry removes the controller's parallel task
  list; no generator image, dataset, model run or scientific result is added.
- The CLRS-Text importer now admits only the exact task files and length/seed
  cells selected by that source-bound generation contract. Candidate and held-
  reference records carry versioned source-and-contract identities, remain
  separated, and must pass deterministic pairing validation before controller
  use. No dataset is generated or executed; every record remains `NO_RESULT`.
- The CLRS generator-image foundation now binds a checksum-closed official
  source archive, the newest reviewed CPython/TensorFlow/JAX wheel intersection,
  pinned resolver, exact 62-package dependency graph, shared builder identities,
  finite runtime containment and an offline Go validator. Pinned upstream
  licence material and finite SBOM retention remain mandatory admission gates.
  The state remains `NO_RESULT` and blocked: dependency resolution is closed,
  but no Dockerfile, wheelhouse, image, SBOM, runtime smoke or byte-compared
  fixture generation is claimed.
  The same slice hardens the shared renderer-authority reader against ancestor
  links, pathname replacement and same-size byte mutation without rejecting a
  valid Windows path solely because its canonical drive spelling differs. The
  CI impact map now routes the importer and all six contract-named specialist
  packages through the Go lane instead of treating each new package as an
  unknown path.
- The insertion-sort construction vertical now accepts only the validated
  candidate and held-reference sets selected by that contract. Candidate IDs
  become controller request IDs, prompt length and no-hint semantics are checked
  against the parsed input, and the exact answer stays in a separate verifier.
  Synthetic tests exercise the boundary; no dataset or scientific result is
  added.
- The binary-search construction vertical now reproduces the pinned CLRS
  lower-bound operation in Go: it returns the first index whose key is not below
  the target, clamped to the final index. A separate linear verifier checks the
  contract-selected references while candidate requests retain only source-bound
  prompts and IDs. Synthetic tests add no dataset or scientific result.
- The matrix-chain construction vertical now reproduces the pinned synchronous
  split-cost operation and the generator's full split-pointer probe matrix in
  Go. A separate interval-order verifier proves each held split is cost-minimal
  without calling the specialist solver; source-bound requests remain isolated
  from held answers, and all construction output remains `NO_RESULT`.
- The Bellman-Ford construction vertical now reproduces the pinned synchronous
  relaxation and predecessor-vector grammar in Go. A separate Dijkstra verifier
  checks each held predecessor forest against the same bounded non-negative
  graph without calling the specialist solver; source-bound requests remain
  isolated from held answers, and all construction output remains `NO_RESULT`.
- The KMP construction vertical now parses the pinned categorical string split
  and returns the first haystack match, or the haystack length when none exists.
  A separate naive matcher validates held references without calling the KMP
  solver; source-bound requests retain no answer bytes, and all construction
  output remains `NO_RESULT`.
- The segment-intersection construction vertical now reproduces the pinned
  closed-segment operation and exact no-hint scalar-mask grammar in Go. A
  separately held orientation verifier covers endpoint contact, collinear
  overlap and degenerate point-segments without calling the specialist solver.
  The sole task size remains a fixed four-endpoint geometry control, not a
  length-extrapolation probe, and all construction output remains `NO_RESULT`.
- A source-bound breadth-first-search catalogue candidate now reproduces the
  pinned unweighted-graph grammar, synchronous reachability waves and
  row-major predecessor tie rule in Go. An independently arranged shortest-hop
  verifier cross-checks deterministic synthetic graphs. BFS is not admitted to
  Decision 0055's frozen six-task fixture or controller contract, and every
  output remains `NO_RESULT`.
- A versioned PDF semantic sentinel now binds the current source, book, A4 and
  tag metadata, Poppler tool identity, separate structure and text streams,
  exact diagnostics, and six nonlinear content anchors. Atomic evidence keeps
  both validated reports and failure envelopes. Recognized structure and
  reading-order defects remain explicit `known-debt` failures; the sentinel
  makes no PDF/UA or WCAG conformance claim.
- A project-local publication-design skill now treats the continuous web book
  and generated PDF as one source-bound publication. It requires bounded
  page-class sampling, rendered PNG inspection, extracted reading-order checks,
  explicit accessibility limits, and focused generation/integrity evidence
  instead of approving print design from CSS or tag state alone.
- Decision 0047 keeps Cloudflare as the public Pages TLS authority, records the
  current automatic Full origin-mode limitation, and adds a bounded Go probe
  after every successful Pages deployment for the exact redirect, Cloudflare
  response headers, HTTPS status and trusted certificate lifetime.
- A project-local maintenance-automation skill now admits only recurring,
  machine-checkable upkeep and routes it through existing Go, manifest,
  validator, Renovate, or GitHub-workflow authorities with bounded check,
  repair, idempotence, permission, and removal contracts. Its pinned prior-art
  audit records retained patterns from `obra/superpowers` and K-Dense AI's
  `scientific-agent-skills` without importing their runtime machinery.
- The six research-roadmap stages now project into declarative GitHub
  milestones and one repository-bound issue map through a bounded
  standard-library Go command and least-privilege trusted-main workflow. The
  command preflights every remote scope before writing, validates mutation
  responses, reads the result back and resumes safely after partial transport
  failure. It does not infer pull-request assignments. GitHub counts
  coordination records; the roadmap, claim ledger and qualifying result path
  retain their separate scientific authority.
- A project-local research-design skill and design-system contract now ground
  layout, typography, colour, diagrams and visual identity in reader tasks,
  semantic ownership, accessibility and retained rendered evidence. An audited
  prior-art record preserves the useful external skill patterns without runtime
  instruction fetching, taste scores or automatic humanising.
- The Go command now exports deterministic, source-bound translation candidate
  bundles, validates returned bundles without writing, and imports structurally
  valid drafts into candidate-only working artifacts. The provider-neutral
  exchange preserves glossary choices, drafting-tool disclosure and
  language/domain review metadata, rejects stale English source, and cannot
  write to the reviewed translation tree or publication manifest. Structural
  validation does not assess translation quality or grant publication authority.
- Pull-request CI now derives a bounded Go impact plan from the exact base and
  head commits, then runs a common gate plus only the selected Go, release,
  research, site, container, and workstation lanes. Workstation artifacts use
  an allowlisted matrix; selector changes,
  unknown paths, Git-classified renames and copies, type changes, non-regular
  object modes, and invalid plans fail closed to the full gate. Mapped regular
  file deletions select their owning lanes. Pushes to `main`, manual runs, and
  release verification retain the complete repository gate.
- A standard-library-only Go scaffold encodes the six-task CLRS-Text
  development slice as a pure typed policy and a decision-record-before-effect
  runner seam. It bounds request and result bytes, requires a separate exact
  verifier, terminates unsafe states through typed refusal or abstention, and
  keeps every output at `NO_RESULT`; generator, fixture, model and resource-
  receipt identities remain unfrozen.
- A strict CLRS-Text source lock pins the inspected Apache-2.0 upstream commit,
  tree, generator and requirements file. Its standard-library Go importer
  rejects ambiguous or unbounded JSON, separates candidate-visible prompts
  from verifier-only answers, records requested length versus fixed-four-
  endpoint semantics, and emits deterministic `NO_RESULT` identities without
  selecting tasks, sizes, seeds or a generator image.

### Changed

- `AGENTS.md` carries a compiled "Text Register" section between Praetor's
  `praetor:register` markers, and the six vendor harnesses restate it. The
  block is rendered from `.standards.yaml` by `praetorctl compile-context`
  (Praetor c99f7c2, ADR-0010), so a hand edit between the markers is
  overwritten on the next compile and reported by `--verify` and `audit`. The
  repository keeps Praetor's default register rows; no `register:` section is
  written, and the effective complexity policy digest is unchanged. The
  `caveman` and `social-text` skills the block names ship with Praetor, not
  with this repository.
  The generated Lefthook Go jobs run in `tooling/`, where the Go module
  lives; the root-only commands Praetor writes fail every push otherwise
  (cordanaLLM/praetor#242).

- The Praetor bootstrap carried by `.devcontainer/` is rebuilt from the
  c99f7c2 source, so the container compiles the same harness as the
  workstation instead of rewriting it with a pre-#146 build (praetor#237).
  `Makefile` and the README governance table name `praetorctl` and resolve
  whichever binary is installed, as Praetor now generates them. `.node-version`
  pins the Node.js 26.8.1 runtime the gate already requires so version managers
  select it. The gate receipt `.standards-receipt.json` is ignored: the pre-push
  hook rewrites it on every push and this repository's pull-request template
  has no receipt fence (praetor#136). The Praetor-written `.eslintrc.json` is
  removed; ESLint 9 reads only `eslint.config.mjs`.

- Selected experiment-source provenance now has one bounded book inventory.
  Its exact CI owner selects release and site checks alongside other changed
  sources, while the parser, strict JSON helper and renderer dependencies stay
  protected. Source bytes and PDF freshness remain bound; no timing gain is
  claimed. Decision 0076 extends the private-driver split.

- Candidate 010's inline staged-verification diagram is now its sole editable
  owner; the unused standalone copy and its exact-duplicate allowance are gone
  without changing the diagram body or experiment contract.
- Candidate 014's inline observation-chain diagram is now its sole editable
  owner; the unused standalone copy and its exact-duplicate allowance are gone
  without changing either candidate diagram or the experiment contract.
- Workflow-policy checks now parse dynamic npm command prefixes with bounded,
  linear scans instead of one backtracking-prone expression. Long assignment
  and wrapper-flag prefixes remain covered, while variable arguments outside
  command position do not become false positives.
- The pinned book renderer now retries exactly once, within its existing
  300-second print budget, only when Chrome returns the terminal `Printing
  failed` result. Other protocol failures still stop immediately, diagnostics
  retain the CDP method and code, and the two-render byte comparison remains
  the publication gate.
- The reviewed patch set now uses Goldmark 2.0.1, KaTeX 0.18.5,
  `@types/node` 26.4.1, `@types/react-dom` 19.2.7, `globals` 17.12.0 and
  `typescript-eslint` 8.69.0. TypeScript remains at 6.0.3 because
  `typescript-eslint` requires a version below 6.1.0; ESLint remains at 9.39.5
  because the React and JSX accessibility plugins do not yet declare ESLint 10
  support. The exact package graphs and source-bound book provenance are
  regenerated without changing experiment or result status.
- The document reader now keeps only its section outline beside the article.
  Corpus search, filters, current-document context and native document links
  move into a keyboard-operable drawer that returns focus when it closes.
- The shared language control and no-JavaScript reading fallback now list only
  English and reviewed translations published for the current source route.
  Other EU languages use a separate source-bound contribution route instead of
  appearing as readable editions. Canonical and translated routes expose the
  same self-and-peer language metadata, and hydrated navigation retains an
  explicit Pages subpath. Schema-2 entries now also require an exact source
  commit and canonical UTC review instant, and translated pages expose those
  maintained values instead of inferring them from the build. This does not
  publish or assess a German translation; that pilot still requires the human
  language/domain review recorded in issue 51.
- Focused Pages documents now present one generated research-object header
  derived from the canonical document index, publication identity and package
  version. A Pages build records its exact `GITHUB_SHA` when available; local
  builds do not invent a revision. Source history, citation, disclosure and
  licence records remain adjacent to separate clarity and evidence-correction
  routes, with the same locator context in the no-JavaScript document.
- A failed two-builder PDF reproducibility check now retains both exact PDF and
  manifest pairs beside its comparison receipt. CI uploads the bounded mismatch
  bundle for 30 days, so a rare renderer disagreement can be byte-diffed without
  rerunning or weakening the acceptance gate.
- Public-repository workflows remain on ephemeral GitHub-hosted runners rather
  than exposing fork-controlled code to the privileged office ARC boundary.
  External-fork runs now require approval for every outside contributor.
  Exact-diff CI selection reduces unaffected test work; scheduled and manual
  runs, plus pushes without comparable ancestry, remain full. Decision 0062
  records that comparable `main` pushes use this same bounded, fail-closed
  impact plan without becoming aggregate or release evidence. Required CodeQL
  remains outside impact scoping and now emits both configured language results
  on every protected pull request and `main` commit, so code-scanning merge
  protection never waits for a skipped language.
- Documentation validation now treats byte-identical Mermaid bodies as staged
  source-ownership debt. The exact checked baseline may shrink through reviewed
  owner repairs, while unknown, changed, malformed, or stale groups fail closed.
- Every pull-request code update now uses the exact Go impact plan regardless
  of draft state, so mapped site, prose and isolated experiment changes do not
  execute unrelated workstation shards. Unknown, unsafe-shape, shared and
  loadable selector-authority changes still expand to full CI; missing or
  invalid mapping authority blocks planning, and mapped regular-file deletions
  use their former path owner. `main`, manual and exact-tag release validation
  remain complete. Workstation manifests retain their coverage, readiness and
  reader consumers, and dependency review runs only for full pull requests or
  an explicit dependency lane.
- Script impact now follows exact executable consumers instead of a blanket
  `scripts/**` full-gate rule. The browser reader regression selects the site
  lane and the checked PDF semantic baseline selects its release validation;
  shared script authorities stay explicitly full, while every unclassified or
  newly added script still expands to the full gate.
- The README, contribution guide and public help route now expose current
  status, roadmap stages, live milestone work, authority boundaries and focused
  entry checks before implementation detail. The portal overview leads with the
  research question a new reader must be able to recover.
- Full CI now runs non-workstation quality checks beside a fail-closed
  workstation matrix. After the first complete run measured one Fixture 026
  shard at eight minutes, that shard was rebalanced into two exact file-level
  jobs. The planner and workflow now dispatch seven Fixture 026 shards and two
  Fixture 029 shards, capped at eight concurrent jobs; local `npm run check`
  still runs the complete serial inventory. The new shard-duration projections
  remain planning estimates until a complete live run remeasures them, so issue
  #7 stays open.
- The contribution map and issue picker now lead readers to bounded open work
  before they open a parallel issue.
- The typed-specialist audit now separates two related engineering donors:
  VMAFx's tiny typed estimators and Pelorus's proposed non-language content
  router. Exact source snapshots, implementation status, related-party limits,
  and a non-circular applied video shakedown are recorded without promoting a
  controller result. A later source-drift recheck corrects the stale VMAFx
  runner boundary and refreshes the unchanged proposed Pelorus router without
  reassigning historical test evidence.
  Same-pool static dispatch and an offline oracle are retained only as future
  protocol comparators, not implemented arms, results, or claims.
- The `lusoris/k8s` engineering-transfer audit now binds its 503-test campaign
  and chart-harness disagreement to the exact historical source commit, then
  records a separate dated live/source observation and bounded drift at the
  later commit without presenting deployment health as a current test run or
  scientific result.
- The focused Pages reader now has one publication-owned CSS cascade. Dead
  legacy shell rules and their sticky-stack observer were removed; the
  document rail uses a two-row filter at compact desktop widths so the full
  Mathematics label remains visible without changing the 68ch prose
  measure or narrow-screen reading order.

## [0.3.0] - 2026-08-30

### Added

- The Go 1.27 `20w` command now provides bounded documentation validation,
  experiment discovery and deterministic native release construction. The
  v0.3.0 release publishes its static `scratch` image for Linux `amd64` after
  the release workflow passes; Linux `arm64` remains
  withheld until its release path is exercised. The only native file currently
  exercised and admitted is `20w-linux-amd64`; both forms bind source identity,
  checksums, a Go-module SPDX inventory, third-party notices, provenance and
  attestations.
- Experiment distribution now defines one scoped OCI image per released
  experiment. The passing v0.3.0 release publishes Fixture 007's closed Node
  image and Fixture 019's digest-pinned Node, CPython and NumPy image;
  pull-request CI executes their bounded `NO_RESULT` smoke paths without
  network access. Future static Go runners use the same per-experiment identity
  rather than a shared all-harness runtime.
- Reviewed translations now have a Git-native manifest contract, exact English
  source digests, named human review, generated static locale routes, focused
  fail-closed bounded validation, contribution guidance and a dedicated GitHub
  issue route.
- A project-local reader-editor skill now separates conservative readability
  review from claim authority. Pull requests record intended readers and
  domain/readability review, while site issues can identify the exact point and
  interpretation where a non-expert lost the argument.
- A public how-to-help map now turns reader, translation, container, evidence,
  experiment, Go and security work into bounded entry points with named
  authority limits, review evidence, focused checks and exact issue routes.
  Failed release-image launches have a separate short, redaction-aware form so
  contributors need not complete the full protocol and authority report.
  Pages generates `/help/` directly from that Markdown as a zero-client-
  JavaScript reading surface.
- An external infrastructure audit compares repository, publication and
  specification evidence from IBEX, The Turing Way, JOSS, ReScience C, Real
  World Data Science, research compendia, FAIR4RS, RO-Crate, GitHub Pages, OCI,
  Weblate, po4a and W3C guidance. A separate implementation audit records the
  old and replacement Pages renders, explicit limits and falsifiable reader-
  task hypotheses.
- A bounded architecture audit now tests an explicit non-language controller
  over task-derived small typed specialists against a capacity-matched general
  model and tuned sparse mixture of experts. Gardner's eight categories remain
  only a disputed coverage prompt, while independently demonstrated Pareto
  gains enter a trigger-gated portfolio and retest backlog rather than becoming
  a fixed eight-part architecture.
- A read-only audit of the current `lusoris/k8s` AI control surfaces separates
  reusable controller, measured-admission, readiness, queue and recovery
  mechanisms from cluster-specific plumbing and operational outcomes. It
  reproduces 503 focused tests, records one separate chart-harness disagreement
  plus non-atomic and authority gaps, and retains only dependency-light Go
  adapter and stress-fixture leads.
- The fungal-network audit now gives common mycorrhizal networks their own
  bounded section. It separates shared fungal identity, continuous paths,
  material transfer, receiver effects and community benefit, and records the
  live dispute over forest-scale inference without turning the “wood wide web”
  metaphor into an architecture claim.

### Changed

- GitHub Pages is now the sole hosted reader and local web target. The obsolete
  owner-only ChatGPT Site was deleted, and its Vinext routes, Cloudflare Worker,
  hosting metadata, private-reader code, framework dependencies, and duplicate
  build validator were removed. PDF generation now renders the same static
  Pages book entry used online.
- The language control no longer delegates research prose to Google Translate.
  It opens only reviewed, source-version-bound translations and otherwise
  routes the selected language and page into the translation contribution
  workflow.
- Publication identity now comes from one shared registry, document and book
  surfaces link directly to typed feedback routes, compact supporting text is
  more readable, and duplicate Pages checks were removed from CI and tagged
  release verification. The publication workflow now documents the single
  source-to-Pages/PDF/container/translation graph.
- Pages now opens as a research publication rather than a status dashboard: a
  source-derived research-cycle figure, neutral evidence boundary, quiet
  ordered evidence trail and manuscript-first navigation replace the oversized
  dark hero, red `NO_RESULT` alert, rainbow process cards and heavy reader
  rails. Focused documents use a wider text tier and mobile navigation retains
  the title and source context before the body.
- The repository-wide documentation validator now runs in the small Go 1.27
  module and the validation command is also available as a static container;
  portable tooling no longer depends on a platform-specific shell. Fixture
  012's development-only physical acquisition lane and its separate supervisor,
  build harness and operator surface were retired; a future physical lane must
  expose one Go command and test each admitted platform's containment contract.
- Compatible direct dependencies, scientific runtimes and GitHub Actions were
  moved to their current stable releases: Node 26.8.1, npm 12.0.2, CPython
  3.14.7, NumPy 2.5.2, TypeScript 6.0.3, Vite 8.2.2 and Go 1.27.1. ESLint 9 and
  TypeScript 6 remain at the newest versions accepted by their current plugin
  peer ranges; unsupported major upgrades are reported rather than forced.
  Because the locked Node distribution includes npm 11.19.0, workflows now
  install npm 12.0.2 from one URL-, byte-count- and SHA-256-bound archive and
  verify the installed version before `npm ci`.
- Release SBOM generation now pins BuildKit's Syft scanner by its
  multi-platform digest.
- Full-book generation now runs through the Go command in two isolated bounded
  Linux `amd64` containers. One lock binds the exact Buildx client revision,
  BuildKit image, Node and browser-environment images, Chrome for Testing
  archive and executable hashes, platform and resource limits. Go projects its
  two runtime image identities into a temporary
  Dockerfile with literal digests, so no second maintained file or build
  argument can redirect a base image. Schema-3 manifests record that renderer
  identity; two fresh renders must reproduce the same PDF and manifest bytes
  before Go installs the pair under an exclusive rollback-capable publication
  lock. The source digest covers the complete local static module graph,
  renderer Go dependency closure, translation manifest and every rendered
  local image. Release CI realizes the JavaScript lock once with exact Node and
  npm versions; the two isolated render containers share that read-only tree,
  so their comparison is conditional on one clean realization rather than two
  independent installs. The offline print surface keeps remote badge links and
  text without fetching their mutable image endpoints. A dedicated
  change-scoped CI gate now repeats the final schema-3 image and publication
  pair with two fresh no-cache builders; tagged releases always run the same
  acceptance and checksum its deterministic engineering receipt.
- GitHub immutable releases are now enabled for future publications. The
  workflow assembles and verifies the checksum-derived asset set in a draft
  before publishing its locked tag and assets; a same-tag published rerun is
  read-only, while an incomplete draft may add only missing, byte-checked
  assets. The workflow also proves that each final OCI digest can be pulled
  without registry credentials before the public release is published.
- Main ruleset `21746706` now has no bypass actor and requires pull requests,
  strict `CI success`, resolved review threads, linear history and CodeQL.
  The approval count remains zero so the one-maintainer repository is not
  deadlocked; a second-human gate waits for an actual second reviewer.
- Fixture 007 and Fixture 019 now write one shared execution receipt containing
  the image, source, runtime, platform, command and `NO_RESULT` boundary.
  Release images require the caller's exact resolved digest before any action;
  local and development runs retain typed unavailable states without changing
  the scientific `run_id`.
- Both released experiment images now build from deterministic closed contexts
  packaged by the Go command. Catalogue validation rejects missing, non-regular
  or symlink-traversed lockfiles, and release verification checks the exact Go,
  Node.js, CPython and NumPy identities from immutable image digests.
- Container release publication is now two-phase. Builds push untagged
  canonical digests; exact inspection, offline execution and provenance
  verification must pass before the workflow attaches a release tag and checks
  its final digest binding. Only current-run build outputs receive new build
  attestations. An existing digest must already have source-bound provenance;
  missing provenance fails closed instead of being attributed to a later run.
  Tag attachment is serialized and absence-checked; package writers remain
  trusted because GHCR has no documented atomic create-if-absent operation for
  this path.
- Release asset and tag admission now use the Go command as their shared
  authority. It performs bounded two-pass asset reads with directory snapshots,
  compares source and publication checksum manifests, validates downloaded
  remote bytes, and peels only a bounded remote annotated-tag chain.
- Managed GitHub issue labels now come from one closed JSON manifest. A bounded
  Go command validates and applies it from canonical `main`, creating or
  repairing managed labels without deleting repository labels outside the
  manifest. Manifest reads compare opened-descriptor size, modification time
  and change time before and after bounded duplicate reads, rejecting
  same-inode mutation as well as path replacement.
- Node-based reruns now fail before expensive work unless the process is exact
  Node.js 26.8.1 and reproduces a frozen Fixture 026 exponential-ramp numeric
  sentinel. Experiment manifests use the same exact runtime instead of a broad
  semver range that admitted numerically divergent vendor builds.
- Release-plan generation now writes inside the repository's bounded
  `build/release-inputs` directory; policy tests reject shell redirections that
  would escape it before release-asset preparation.
- The local Pages development server now renders the canonical, styled
  `/help/` contribution page. Its wide tables and receipt example scroll
  locally on mobile instead of widening the document.

## [0.2.0] - 2026-08-28

### Added

- The portal and web book now offer an explicit automatic-translation handoff
  for all 24 official EU languages while retaining one reviewed English source
  corpus, canonical route set, and PDF. Translation starts only after a reader
  follows the labelled Google Translate link; no translator script, silent
  redirect, copied translation corpus, or unreviewed `hreflang` surface was
  added.
- A project-local research-writing skill now guides direct, natural,
  evidence-aware prose. A tested canonical-Markdown tripwire catches a narrow
  set of high-confidence generated filler while protecting quotations and code
  and allowing only reasoned, line-local suppressions.
- A deduplicated research-integrity baseline now derives project rules from
  ALLEA, EU, and DFG authority and compares their implementation across major
  German, British, Swiss, and French research institutions. It closes policy
  gaps for contributor credit, funding and conflicts, material AI and external
  services, research-object stewardship, pre-start ethics and misuse review,
  collaboration, correction, formal review, and confidential concerns without
  claiming that foreign institutional rules automatically apply.

### Changed

- Repository discovery metadata now uses 20 focused topics spanning biological
  inspiration, sensing, memory, sparse and conditional computation, continual
  learning, causal inference, embodiment, energy, and the EU AI Act instead of
  a short generic topic list.

- Candidate 010 now separates its 10-second verified-handshake deadline from
  the bounded 120-second confirmation and promotion actions. The previous
  shared default reproducibly terminated a valid capsule child before the real
  action completed on both Linux CI and Windows.

- Fixture 012 now guards shared ancestor directories with stable identity
  handles while reserving namespace oplocks for the guarded leaves. Unrelated
  writes beside broad ancestors such as `C:\` no longer create false path-
  identity failures, and descendant detection excludes the already-signalled
  leader from the bounded Job process-ID list. Supervisor failures also retain
  a bounded escaped stderr diagnostic alongside its digest.

- The generated book uses a compact `20W · page` footer that remains visible on
  sparsely filled and final pages; the longer title was intermittently clipped
  by the paged-media margin box.

- The public corpus now has 49 clean document routes with static fallback
  content, unique canonical and social metadata, truthful JSON-LD, crawlable
  internal links, a generated 51-URL sitemap, and an explicit robots policy.
  Legacy `?doc=` links resolve to the corresponding canonical route, while
  root and explicit subpath builds remain validated from one route registry.

- The repository front page is now a concise public entry point instead of an
  exhaustive inventory. It exposes the portal, book, PDF, evidence, tests,
  citation, support, split licences, truthful status badges, and a separate
  durable repository map. Verified GitHub Sponsors and Ko-fi identities now
  drive the repository funding button, and issue routing includes private
  security, support, and repository/tooling paths.

- CI and release verification now provision the exact CPython 3.13.13 and
  NumPy 2.4.6 environment required by Fixture 019. The Linux wheel is also
  bound to its PyPI SHA-256 digest and installed with pip hash enforcement,
  rather than trusting a mutable package-index version lookup. Platform-specific
  environment tests no longer fail on Linux for behavior that exists only on
  Windows, and the authoritative quality job has enough bounded time to run the
  complete workstation suite on GitHub-hosted hardware.

- The code-scanning remediation replaced predictable temporary paths, removed
  quality findings, anchored URL and text processing, and hardened publication,
  release, and workstation file reads around validated opened-file identities.
  Symbolic-link, pathname-swap, incomplete-sanitization, and bounded-input
  regressions now have focused tests; the remote scan remains the authority for
  whether GitHub closes each previously reported alert.

- GitHub Pages now builds for the custom-domain root at
  `https://www.cordana.dev/`; canonical metadata, public downloads, local
  preview guidance, and regression checks no longer assume the repository-name
  subpath. Cloudflare now permanently redirects the HTTP root and deep links
  to the same HTTPS paths.

- The repository now has one deduplicated engineering and research contract,
  a root operational guide, and bounded local instructions for research,
  experiment contracts, workstation execution, the reader, generators, and
  GitHub automation. The Power of Ten is adapted to the actual Node, document,
  and scientific authority boundaries, with CI, review, guidance, and staged
  rules distinguished explicitly.

- Strict TypeScript checking and parsed repository-policy validation now join
  the aggregate local gate. The new validator rejects mutable GitHub Action
  tags, unbounded workflow jobs, malformed research issue forms, missing public
  governance surfaces, and unsafe dependency-automation drift.

- P10-4 now has a measured no-regression gate instead of an aspirational line:
  294 source files establish a 195-finding legacy baseline, while CI rejects
  new file/rule groups, higher finding counts, worse maxima, and attempts to
  reset the baseline against the previous revision. Existing debt may only
  shrink.

- Direct npm dependencies are now exact-version declarations as well as
  lockfile-resolved, and all no-isolation test commands use the spelling
  supported by the declared Node 22 baseline. Repository policy rejects a
  future range declaration or a Node-newer-only test flag.

- Full-book generation now separates continuously updated `main` snapshots
  from immutable release-tag snapshots. The manifest records that source ref,
  releases require it to match the tag, and PDF metadata plus Chromium's
  unstable tagged-structure IDs are normalized for byte-identical fixed-input
  generation.

- Tagged releases now prove that the tag commit belongs to `origin/main`, bind
  tag-push execution to the triggering event SHA, and reconfirm the tag before
  publication. This closes both unmerged-tag and moved-tag publication paths.

- The contribution workflow now treats the GitHub Pages portal as the normal
  live preview and publication path, uses Conventional Commits, documents
  breaking migrations, and requires the complete `npm run check` merge floor.

- Replaced two multi-megabyte PNG social-preview assets with one visually
  equivalent progressive JPEG, reducing the production upload without changing
  the page or book content.
- Opened every document group by default in the private reader and added
  explicit `Show all` and `Current section` controls; the previous collapsed
  default made most of the 228-file library look absent.
- Contained every Markdown table in a keyboard-accessible horizontal region,
  widened the document canvas without widening prose, and gave six-column-plus
  tables an explicit scroll cue and sticky first column.
- Repaired four exact claim-to-test gaps: contestable audits, producer-product
  locality, fuel-coupled physical leases, and correlation-qualified replica
  diversity now have explicit tracks and bidirectional traceability.
- Completed the confirmatory analysis contracts for Candidates 005–020, so all
  31 candidate and fixture artifacts now pass the same eight-facet protocol
  gate with explicit resource parity, units, uncertainty handling, and frozen
  decision rules.
- Added direct claim-range links to every fixture, exposed coverage by evidence
  status, and made documentation, mathematics, and generated coverage freshness
  mandatory parts of the normal test command.
- Strengthened the private reader's palette, text hierarchy, secondary-text
  contrast, table and equation treatment, full page outline, and mathematical
  figure presentation.
- Gave Mermaid nodes a shared high-contrast semantic palette and made wide
  diagrams fit the reading surface instead of forcing a cropped canvas.
- Extended documentation validation to four-digit claim IDs, claim-anchor
  consistency, and all bibliography keys named in primary-source fields.
- Wide Mermaid diagrams now retain their intrinsic geometry while fitting the
  available reading surface; the constitutional control diagram follows a
  horizontal reading path.
- Display-equation validation now renders canonical Markdown through KaTeX and
  flags likely missing command escapes before a commit can pass `npm test`.

- GitHub Pages now opens as a web-native research portal instead of mounting the
  entire book at the site root. The portal provides a concise thesis and live
  readiness surface, purpose-based navigation, a searchable concept and
  mathematics library, and an in-page document reader. The complete linear
  edition remains available at `/book/`, and the generated PDF remains the
  offline/print export. Routine deployment of the redundant owner-only hosted
  reader has stopped.

- The focused reader now derives sticky offsets from the rendered toolbar
  height, keeps the active library entry visible, removes the duplicate source
  title, and preserves unobscured section anchors for long document names.
  Narrow research funnels collapse before their text and link targets become
  cramped, while heading-only search matches are labelled explicitly. Direct
  Pages builds now reject a stale PDF before bundling.

- Fixture F-029 now has bounded public-development construction harnesses for
  CMB-X01 recruited maintenance and CMB-X04 phase-qualified preservation and
  release. A suite runner co-receipts both independent tracks while preserving
  their separate actionable observations, evaluator truth, append-only records,
  resume paths, recomputed analyses, and fail-closed authority checks. The
  fixture remains the eleventh `smoke-ready` artifact and remains `NO_RESULT`:
  CMB-X02/CMB-X03, scientific comparison, strongest-null selection,
  confirmation, measured energy, performance conclusions, and
  workstation-executable evidence are absent.

- An adversarial F-029 pass closed previously permissive boundaries: CMB-X01
  now gates harmful burden and terminal misses, treats an unserved backlog as a
  tail failure, charges requeues, uses an arm-independent service opportunity,
  binds all reachable retry draws, and validates a closed JSON Schema. CMB-X04
  now replays seeded record semantics and separates reconstruction writes from
  transport writes. Suite authority and subrun metadata are closed and bound to
  their receipts, while the manifest verifies the referenced seed/configuration
  hash closure. All of these remain construction checks, not research results.

- The evidence ledger now contains 1,571 claims: 1,475 have reciprocal,
  protocol-complete routes and 96 remain explicitly classified evidence inputs
  or source reproductions. All 49 written experiment artifacts pass the
  protocol gate; eleven are development-smoke-ready, while no claim is presented
  as workstation-executable or as a result.

- The full-book screen layout now constrains readiness grids to the available
  inline size, so the 390-pixel reader no longer expands to the intrinsic width
  of its 760-pixel evidence matrix. Wide Mermaid diagrams retain a readable
  760-pixel inspection canvas inside a local horizontal scroller on narrow
  screens instead of shrinking labels to near-zero height; tables, formulas and
  diagrams remain contained without page-level horizontal overflow.

- Candidate 010's seed-release boundary now binds release plans, frozen
  snapshots, runtime/configuration/design/preregistration identities,
  commitments, reveals and attestations under one schema-validated operator
  release. Confirmation and held-out partitions must be disjoint members of
  that release, and promotion evidence must consume the exact same snapshots,
  commitment, reveals, configuration and design. Symlink/reparse paths,
  independently rehashed seed pairs, and a valid operator release paired with
  evidence from a different release are rejected. The candidate remains
  honestly `smoke-ready` at 6/9 structural gates because no claim-eligible
  workstation seed release or measurement evidence exists.

- The generated shareable PDF now uses a dedicated public-link surface: links
  to claims, audits, fixtures, decisions and repository artifacts resolve to
  the public Git repository rather than the owner-only reader. Generated
  readiness copy also handles the zero proposed-family state without presenting
  an empty backlog as active work.

- Fixture F-026 now gives C-1565--C-1568 an exact, reciprocal
  `RSD-T02-POP` test route covering experimental-unit invariance, blocked
  lineage leakage, episode/parameter/lineage shift, and calibrated selective
  risk. This promotes four ledger-only records to protocol-complete and closes
  the unnumbered engineering-protocol backlog without claiming execution or a
  result; the remaining ledger-only records are evidence inputs or
  source-domain reproductions.

- Current-release documentation now describes the Google Doc and Gemini inputs
  consistently as link-only provenance records. Their origin bodies are not
  published in the current tree and cannot support or relicense a claim.

- Full-book manifest schema v2 binds the exact PDF bytes by SHA-256 and includes
  the locked renderer dependency graph in source identity. Repository and
  GitHub Pages validation now reject a stale or same-size substituted PDF.

- The web and build dependency set has been refreshed to patched compatible
  releases, including React/RSC 19.2.8, Vite 8.0.16, Vinext 1.0.0-beta.8, the
  Cloudflare Vite plugin 1.54.1, and Wrangler 4.127.0. A clean locked install
  reports no registry-audit vulnerabilities, and browser-bundle third-party
  notices have been regenerated from the updated build.

### Added

- A cross-repository adoption ledger records which conventions from
  `golusoris`, `sveltesentio`, `goenvoy`, and organization defaults were
  adopted, adapted, staged, rejected, or found inapplicable, including explicit
  exit conditions for complexity linting, repository rules, REUSE, secret-scan
  CI, dependency automerge, and attested releases.

- Decision 0028 preserves `0.1.0` as a changelog-only historical milestone and
  establishes `v0.2.0` as the first public tagged release. This avoids
  pretending that an arbitrary pre-publication commit was a frozen, tested
  release or republishing its historical source tree through a new archive.

- A tag-bound release workflow now reruns the complete repository and Pages
  gates before publishing the full-book PDF and manifest, split-licence
  material, third-party notices, a deterministic locked-graph SPDX SBOM,
  sorted SHA-256 checksums, and GitHub build-provenance attestations. The PDF
  identifies its exact edition and links repository material through the
  immutable release tag.

- Project-specific ownership, contribution, issue, conduct, governance,
  security, support, citation, dependency-management, CodeQL, Scorecard, and
  pull-request CI surfaces for the public repository. GitHub private
  vulnerability reporting is enabled and its confidential reporting route is
  verified. Repository Actions now require immutable full-SHA references, keep
  the default workflow token read-only, and cannot approve pull-request
  reviews.

- A three-frontier research cycle audits clinical biotechnology, hybrid natural
  mechanisms, and institutional information allocation against primary papers
  and European authoritative sources. Forty-one bibliography records, eight
  central claims, Decision 0026, and specification-only Fixture F-029 preserve
  the source-domain evidence while routing four new endogenous-machinery
  transfers through strong queueing, distribution, routing, and reconstruction
  nulls. Cross-field mechanisms already represented by existing principle
  families remain deduplicated instead of becoming aliases.

- The phase-selective preservation model now exposes the product of survival
  and release probabilities as an editable equation and generated SVG plot.
  Every curve is explicitly hypothetical and dimensioned; it is an
  interpretation aid for F-029, not a biological fit, benchmark, energy result,
  or claimed advantage.

- A fail-closed source-publication boundary now admits exactly 17 byte-pinned
  files: the source index, ten provenance records and six reviewed taxonomy
  files. Size and SHA-256 checks reject additions, removals, path replacement,
  taxonomy substitution and appended Google/Gemini body content; focused tests
  and the GitHub Pages workflow enforce the boundary before publication.

- The parasitology frontier audit contributes eleven primary DOI records and
  four bounded claims: observable-surface versus latent identity, costed
  lifecycle commitment, host/control-plane capture and intervention-induced
  competitive release. Decision 0025 and Fixture F-028 keep those mechanisms
  separate, deduplicate them against existing principles, and expose complete
  specification-only `PAR-X01`--`PAR-X04` tests without adding a principle,
  architecture candidate, execution result or energy claim. Source findings
  and project syntheses are explicitly separated; non-identifiable identity is
  bounded by prior-only Bayes risk and charged selective abstention, while
  witness-root compromise is an uncovered fail-closed stratum rather than an
  assurance-advantage condition.

- Decision 0024 makes the GitHub repository public, retains the interactive
  reader as owner-only, and adds a static full-book GitHub Pages release built
  from the same committed source. Split open licensing uses EUPL
  v1.2-or-later for project-authored software and technical execution material,
  and CC BY-SA 4.0 for original research
  prose, mathematical exposition, diagrams, plots, and generated presentation.
  The scope document expressly excludes imported `sources/`, official taxonomy
  snapshots, citations, and all other third-party material from accidental
  relicensing, while the package remains marked private against accidental npm
  publication independently of the public GitHub repository.

- RSD-T02 now has four adversarially hardened public-development execution
  layers. A compact population runner traverses all 20 canonical parameter
  instances and receipts 520 episodes, 799,240 transcript rows and 180 arm
  invocations without inflating the independent-system denominator. A separate
  content-addressed policy overlay uses a fresh restricted child and an owner-
  bound, synchronized, hostile-restart fixed-instance ledger. The integrated
  layer binds all 20 identity-keyed directories to one bounded durable outer
  ledger and recovers the instance-complete/outer-append crash window exactly
  once. A synthetic
  transcript calibrator invokes the exact existing bootstrap/Holm analyzer:
  the null interval spans its reference, the alternative interval misses the
  illustrative target, and both small-sample hostiles fail bootstrap resolution,
  so the current planning assumptions are rejected rather than frozen. Receipt
  forgery, workload
  contradictions, hash-chain overclaiming, role relabeling, interval
  miscoverage, identity collisions, all-refused completion, concurrent I/O,
  path aliases, mutable evidence, oversized recovery input, raw-leaf and live
  instances-directory replacement, and lock-retirement races are now explicit
  hostile tests. Verified retired
  lock artifacts are retained under randomized names instead of being
  pathname-deleted. An exact 20-member local runtime closure promotes only the
  parameterized-runner infrastructure gate. The layers remain `NO_RESULT` and
  do not create mature-model, comparison, confirmation, workstation-measurement
  or energy authority.

- The RSD-T02 fixed-instance execution foundation now materializes one exact
  26-schedule, 39,962-row causal transcript and nine append-only terminal
  response/resource records from a generated system instance. Its validator
  closes the policy view, binds full transcript receipts, charges explicit
  failures, and reproduces object-level resume. The successful executor remains
  an in-process digest abstention; the separately exact-bound overlay and
  integrated population release now supply a content-addressed 26-projection
  bundle, fresh child isolation, semantic replay, and durable disk checkpoints
  without changing the base artifact. A post-validation adapter can feed the
  transcript into deterministic learned state-space and GRU-style level-two
  prototypes without exposing schedule, identity, truth, or provenance fields.
  Every artifact remains `NO_RESULT`.

- Decision 0023 binds future power claims to the exact executable analysis law.
  A public method check now collapses hash-identical systems, preserves equal
  fixed-family weighting, retains failures at explicit penalties, performs a
  deterministic centered stratified bootstrap-$t$, and applies one Holm
  step-down family over the four registered hypotheses. It exposes the
  data-dependent $p$-value floor caused by zero-standard-error resamples. The
  companion normal/binomial calculator and editable sensitivity plot expose
  units, assumptions, inverse-square scaling and exact attrition assurance, but
  explicitly do not estimate bootstrap power or freeze a sample size until
  pilot transcripts are simulated through the released analyzer.

- Decision 0022 separates RSD-T02 fixed-instance construction from the old
  mixed-time-constant conformance runner. A versioned five-family registry and
  domain-separated HMAC-SHA-256 generator now produce four exact integer
  conformance draws per family, 20 canonical metadata artifacts, and one
  fixed-parameter 26-episode packet per artifact. Complete rational parameter,
  nuisance-interface, equation-certificate and declared equation-template
  documents enter scientific identity; draw coordinates and non-scientific
  registry metadata do not. A complete episode-protocol digest binds schedules
  and execution constants to packet identity, while population design and model
  source stay byte-exact provenance. Twelve focused generator tests now cover
  exact goldens, output schemas, rejection sampling, deduplication, identity
  separation, deterministic replay, coverage failure and hostile mutation.

- The RSD-T02 null-maturation design replaces ambiguous estimator names with a
  six-level state machine; only a level-five confirmation-frozen model
  qualifies as mature. Exact parent hashes, a common three-property
  probabilistic output interface, fit/calibration separation, abstention,
  resource ledgers and freeze order are machine-checked. Two deterministic
  trainable public prototypes now satisfy the level-two state-space and
  recurrent gates, and the exact-bound isolated durable population release now
  satisfies the parameterized-runner infrastructure gate. Calibration,
  selected-model, resource-audit, development-evaluation and confirmation gates
  remain open. Across the 20 applicable non-energy gates, five are satisfied
  and 15 remain open; affected fitting remains blocked by three explicit
  prerequisites.

- A primary-literature audit of experimental units, identifiability,
  structured holdouts, dynamical parameter shift, calibration and selective
  risk adds C-1565--C-1568, extends C-1541/C-1562, corrects the Hamadeh journal
  issue, and adds nine bibliography records. A generated lineage-coverage SVG
  shows that log-fold, feedback-present, channel-local-present and memory-
  negative remain below the two-lineage floor; parameter draws cannot repair
  those gaps.

- Decision 0021 closes the RSD-T02 population unit: structural lineage →
  family → independently drawn fixed-parameter instance → packet → episode →
  realization. Procedural seeds remain replay keys, the old mixed-time-constant
  35-projection packet is rejected as a population instance, and the first
  prospective scope is an equal-family-weighted finite panel with lineage-
  disjoint development, sealed confirmation and sealed transfer partitions.
  A hashed machine contract enforces the fixed time constant, invariant-memory
  exclusion, four-hypothesis experiment-level Holm rule, effective-$n$
  accounting by recomputing each instance ID from its family/version,
  structural lineage, parameter vector, fixed time constant, nuisance vector
  and property-certificate set; aliases and unknown instance IDs fail closed.
  Power, custody and energy authority remain blocked. The six previously
  inactive RSD-T02 policy roles now have fixed Stage-2b conformance
  implementations, bringing the ordered bank to nine active policies and zero
  inactive placeholders. A deterministic builder reproduces the 34,244-byte
  content-addressed isolated bundle, and a generated SVG plots each arm's exact
  policy-specific scalar work above the common traversal charge. These are
  public construction artifacts and remain `NO_RESULT`.

- The private research reader now preserves links to checked-in source and data
  artifacts as authenticated inert-text files generated during the site build,
  instead of silently falling back to the project README. Experiment contracts,
  JSON Schemas, research data and editable plot sources receive distinct labels;
  the generated raw-file directory stays out of Git and is rebuilt from the
  canonical Markdown link graph.

- Decision 0020 and a closed RSD-T02 Stage-3 design now separate procedural
  information cuts from scientific replication. The ordered 64-seed public
  pack is assigned once to 32 fit, 16 calibration and 16 evaluation roles with
  phase-specific allowed actions and hostile leakage checks. Because the
  current seed changes only an opaque state-handle permutation, the design
  forbids seed-level inference, declares the split unpowered and retains
  `NO_RESULT`. It also freezes the two generic-null targets, endpoint families,
  prospective Holm rule, resource obligations and the independent-system and
  outer-family holdouts required before comparison. An editable SVG generated
  from the actual initialization and permutation functions plots all 64 labels,
  their two handle maps and the three information-cut regions.

- F-026 now executes the bounded `T02-MECH` construction/conformance slice
  through the fixture runner. Each canonical seed produces 175 closed-schema
  records: three O0 episode descriptors crossed with three conditioned time
  scales for five recipes, plus an exact 26-episode O1 panel for the same
  recipes. An independent evaluator, policy firewall, canonical uint64 seed
  encoding, append-only LF JSONL ledger, semantic replay, checkpoint/resume,
  path-containment checks and an exclusive writer lease fail closed to
  `NO_RESULT`. The exact 64-seed source pack is frozen; the one- and two-seed
  prefixes are plumbing runs, not substitutes for that pack. O2, T02-FLOOR,
  mature/actionable estimator arms, comparisons, confirmation custody and
  result or energy authority remain absent. A pre-evaluator whole-system stage
  now commits all nine public-prior policy-conformance references before any
  raw evaluator ledger exists; it records exact
  acquisition, prior and inference costs without treating those fixed
  references as trained estimators or mature nulls. Each packet runs in a fresh
  permission-restricted child, with one hardened VM for the ordered policy bank
  and a reproducibly built verified SHA-named bundle; canonical request/response framing, resource caps,
  replay binding and typed fail-closed abstention replace the former
  same-process execution path. Boundary failures are atomically retained in a
  self-hashed, replay-bound abstention artifact that cannot coexist with
  evaluator-bearing state. Commitment creation is exclusive and
  file-synchronized; parsed JSON, hashes and byte counts share their input
  buffers. The remaining parent generator/evaluator static-ESM load-time
  mutation window is explicitly outside this public-development authority. The C-1561
  repeated-pulse subtrack now also has a six-world machine constructor with
  adaptive exact-edge integration, support, refractory, count, latency and
  period-skipping gates.
  Bounded positive and hostile construction cells execute as `NO_RESULT`; the
  full 229-unit schedule is now frozen in a source/runtime-bound append-only
  runner with explicit incompleteness, eight-unit invocation limits and a
  256 MiB whole-run result cap. The six-duration, robustness and mixed-window
  executions and actionable comparison remain absent. Generated coverage records 1,463 of
  1,555 claims as protocol-covered and zero as workstation-executable.

- Decision 0019 and the F-026 `RSD-T02` foundation now separate four scored
  interventional properties, exact input-output equivalence and justified
  abstention from generator-recipe names. Five initialized two-state recipes
  share one canonical fold-step trajectory before a fixed 26-episode panel;
  three observation regimes, nine ineligible actionable arms, one
  evaluator-only graph oracle, all ten recipe-pair certificates and a typed
  acquisition-cost vector were machine frozen at the foundation checkpoint. A
  separate 105-cell singular
  perturbation grid makes the source-supported fast-boundary-layer supremum
  norm primary and keeps RMS diagnostic. That checkpoint created no T02 arm,
  result artifact, confirmation custody, comparison authority or execution
  claim, and `NO_RESULT` remains mandatory. Its focused tests include
  closed-registry mutation checks and numerical reproduction of every declared
  separating episode.

- Decision 0018 and an isolated F-026 scientific-grid contract now freeze the
  prerequisite for any RSD-T01 comparator expansion. The contract enumerates
  five generator recipes × four histories × three scale roles (`2×` and `4×`
  observed-development, `8×` withheld-prospective), six valid scientific
  hostile cases, eight actionable arms, and a separate evaluator-only oracle.
  Its family-label-independent reducer classifies from the worst complete
  history × scale cell for one bound initialization, uses frozen discrepancy
  thresholds, preserves endpoint and peak matrices, and fails closed to
  abstention on missing, rejected, abstained, duplicate, or mixed-system cells.
  Scientific support is recorded on six separate axes rather than one ambiguous
  bit. Forty-seven focused F-026 tests now pass. The module remains outside the
  v2 runner; the public
  prospective role is not a private partition, no predictive information cut
  has been registered, and no comparison or result authority is created.

- The private full-book route now keeps the 49-document corpus outside the
  Cloudflare Worker render path. A lightweight server shell preserves the PDF
  download while the browser loads the complete edition after hydration, with
  an error/retry boundary. A dedicated book-only corpus reduces the lazy
  browser chunk from 14.19 MB to 1.21 MB. Source and compiled-artifact gates
  enforce a sub-100 KB server entry and loader, a dynamic-only book edition,
  and a sub-3 MB book corpus. Local production QA confirms 50 rendered book
  sections, 48 diagrams, no unresolved contents links, no wide tables and no
  horizontal overflow.

- F-026 now has a versioned generator-only public-development contract for the
  `RSD-T01` / `C-1540` slice. Thirty-seven focused tests cover canonical
  decimal-string uint64 seeds over the full unsigned range and exact
  little-endian encoding; an exact five-generator-family × four-history grid
  plus four distinct malformed sentinels per seed; shared initialization and
  distinct world identities; and replayable seed-dependent band-limited
  stochastic histories. Endpoint-return and equal-peak delayed-trajectory
  lookalikes are causal and history-responsive. Family-qualified parameters
  make unused values explicitly `null`, while the evaluator separately records
  cross-cutting per-world trace facts and leaves structural causal memory
  unassessed. System symmetry is now reduced from the maximum discrepancy over
  the complete history × scale grid; endpoint and peak matrices retain a frozen
  `all`/`partial`/`none` reducer. Directly exposed trace properties remain
  conformance-and-cost endpoints, not learned-symmetry evidence. Decision 0017
  and a new editable high-contrast property-overlap graphic preserve these
  boundaries. Resume now verifies an exact ordered prefix and semantic replay,
  repairs stale or missing final checkpoints, accepts canonical LF JSONL only,
  and closes event, run, ledger and checkpoint metadata against unknown result
  authority. The generic full-profile gate binds each artifact to its exact
  schema and per-seed cardinality contract. The full comparator and hostile
  stacks, private partitions, powered statistics, calibrated energy,
  RSD-T02--RSD-T10, and claim authority remain absent. Every event and
  successful command response is `NO_RESULT`; the repository still has ten
  smoke-ready harnesses and zero workstation-ready or workstation-executable
  scientific claims.

- A history-conditioned modular-succession package separates observed
  microbial succession, randomized ecological priority effects, continual-
  learning task order, curriculum optimization and ordinary scheduling. It
  maps the residue onto C-008/C-056/C-057/C-574, F-014 and Candidates 004/019,
  adds fourteen deduplicated source records, and freezes all 24 task orders
  plus a fresh-seed four-order × $2^6$ mechanism factorial under
  fixed-task-multiset and module-eligibility-set,
  equal-exogenous-presentation/update-ceiling/capacity/optimizer/evaluator/
  budget parity, with routed acceptance retained as a mediator and separately
  equalized in exposure-cut cells. Decision 0016 and
  the mathematical contract require canonical replay, scheduling, mature
  continual-learning, MoE, curriculum-search, PBT and QD nulls and explicit
  age, capacity, shared-state, facilitation and lock-in cuts. No claim,
  principle, candidate, protocol, fixture or result is added.

- An interface-qualified retroactivity package adds ten bounded claims
  (`C-1550`--`C-1559`) and Fixture F-027. Fourteen primary papers plus a
  published model-qualification comment-and-reply exchange separate
  direct downstream sequestration, pathway-specific substrate competition,
  generic shared-resource contention and intended feedback; operating regime,
  observation interface, delivered service, weak-coupling limits and complete
  lifecycle cost remain explicit. A mathematical contract, editable
  RK4/reduced-model plot, Decision 0015, six new child routes and three extended
  EuroSciVoc/DFG/ANZSRC routes integrate the result without promoting a new
  principle or candidate.

- F-027 includes a deterministic public-development RIN-T01 smoke harness.
  Sixteen focused tests cover the ten-track evidence/claim registry, balanced
  source--load worlds, mass closure, two edge-removal interventions, malformed
  interface rejection before simulation, closed JSON Schema coverage,
  run/profile-bound resume, observed serialized-byte accounting,
  bounded-insulation saturation, append-only integrity, byte-identical replay
  and exact resume. The smoke run returned
  `diagnostic-pass` with `NO_RESULT`; confirmation, transfer, full dimensional
  comparison, physical systems, calibrated energy and claim authority remain
  absent. Regenerated coverage records 1,458/1,550 protocol-covered claims, 92
  reviewed ledger-only claims, 47/47 complete written artifacts, nine
  smoke-ready harnesses and zero workstation-ready or workstation-executable
  research claims.

- A relative-sensing and scale-symmetry depth package adds ten bounded claims
  (`C-1540`--`C-1549`) and Fixture F-026. It distinguishes full-trajectory
  fold-change detection from adaptation, equal peaks, static normalization and
  additive-change coding; keeps every conclusion tied to its observation
  interface and validity range; and separates robust relative readout from
  recoverability of absolute scale. Twelve primary bibliography records, six
  exact ANZSRC child routes, a mathematical equivariance contract and an
  editable state-orbit/trajectory plot make the package traceable and
  falsifiable. All ten protocols are written but unexecuted, and no principle,
  architecture candidate, performance result or energy result is promoted.

- Fixture F-025 now has a deterministic public-development smoke harness for
  the `ECM-T03` validity-gate slice. Thirteen focused tests cover the frozen
  registry, binary64 generator, corruption families, gate ordering,
  append-only hash chain, byte-identical replay, resume and tamper rejection.
  A complete smoke execution returned `diagnostic-pass` with `NO_RESULT`;
  confirmation, hostile transfer, physical apparatus, calibrated energy and
  claim authority remain absent. Regenerated coverage now records 1,448/1,540
  protocol-covered claims, 92 reviewed ledger-only claims, 46/46 complete
  written artifacts, eight smoke-ready harnesses and zero workstation-ready or
  workstation-executable research claims.

- A field-gap audit adds electrochemistry as a direct research domain rather
  than a loose battery metaphor. Ten bounded claims (`C-1530`--`C-1539`) and
  Fixture F-025 separate interface kinetics from terminal command, finite
  diffusion memory from a boundary-free kernel, impedance validity from
  mechanism identification, inverse timescale resolution from visually
  persuasive peaks, driven phase regime from universal morphology,
  passivation from free protection, local depletion from mean load, parameter
  fit from identifiability, scalar occupancy from path state, and early policy
  ranking from final degradation evidence. Fifteen deduplicated primary-source
  records and six exact DFG/ANZSRC/EuroSciVoc child routes make the package
  traceable; all ten CPU-only protocols remain unexecuted and add no P-series
  principle or architecture candidate.

- Three independently reviewed depth packages add 24 bounded claims
  (`C-1506`--`C-1529`) and Fixtures F-022--F-024. Developmental and
  regenerative biology now separates positional instruction, repair workforce,
  writable state, compensating sources, finite scaling, receiver geometry,
  load-path reinforcement, boundaries, conditional redundancy, field
  composition, and organizer selection. Plant plasticity now separates digital
  population memory, lifecycle reset, writer/trace/retrieval, localized
  regenerative preparedness, common alarms and typed context, route identity,
  sense-by-growth admission, future capacity, boundary sensing, and integrated
  environmental state. Applied mathematics adds exact projection memory,
  normal-hyperbolicity limits, heterogeneous micro-query reconstruction, and
  lift--heal--evolve--restrict closure tests. Forty-four new scientific
  bibliography records were imported after key/DOI/title deduplication; the
  existing New Phytologist DOI `10.1111/nph.20418` remains a research-agenda
  Letter rather than evidence for a duplicate claim. Exact child routing now
  contains 54 assignments from these three packages across EuroSciVoc, DFG,
  and ANZSRC without inherited parent coverage or a new P-series
  principle/candidate; electrochemistry raises the repository total to 60.

- Decision 0014, a dedicated multiscale-reduction math contract, and two
  editable analytical plots make coarse-state validity visible: memory-tail
  truncation is priced against tolerance, and slow reduction is bounded by its
  spectral margin and fold sensitivity. The concept chapters now carry these
  results as architecture constraints alongside substantive developmental and
  plant-memory text. F-024 also provides a deterministic development-only
  AMR-T01 smoke harness with Markov-only, finite-memory, and exact augmented
  paths, immutable-input hashes, append-only hash chaining, checkpoint/resume,
  and nine focused tests. It explicitly forbids energy and scientific-result
  conclusions. Generated coverage now records 1,438/1,530 protocol-covered
  claims, 92 reviewed ledger-only claims, 45/45 complete written artifacts,
  seven smoke-ready harnesses, and zero workstation-executable research claims.

- Fixtures F-022 and F-023 now have deterministic development-only smoke
  harnesses. F-022 exercises balanced positional-memory corruption, explicit
  abstention, and a fully charged robust-null fallback across 24 records.
  F-023 exercises population duration memory and authenticated lifecycle reset
  across 84 records, including typed corrupt-boundary abstention. Forty-seven
  focused tests independently verify closed schemas, immutable-input hashes,
  exact regenerated work content and order, observed-versus-charged loss and
  resources, denominator-preserving cap/invalid/numerical/exception paths, generator
  cardinality, append-only chains, byte-identical replay, transient-failure
  resume, checkpoint and derived-run recovery, tamper rejection, and uniform
  `NO_RESULT` authority. The repository therefore has seven smoke-ready
  harnesses and still has zero workstation-ready or claim-eligible scientific
  executions.

- A new editable analytical hysteresis plot replaces prose-only discussion of
  binary retained state with an inspectable Schmitt-rule loop. It shows the
  two history-qualified states available inside the threshold band, defines
  every symbol, names the mature finite-state null, and keeps persistence
  mechanics separate from lifecycle reset authority. The parameter source and
  deterministic SVG generator remain versioned beside the rendered figure.

- A second editable memory figure plots the exact normalized semi-infinite,
  finite-transmissive, and finite-blocking diffusion impedances. It makes the
  boundary turnover and low-frequency disagreement visible even when all three
  laws share an apparent high-frequency $q^{-1/2}$ tail, directly supporting
  the finite-memory identification contract in C-1531.

- The independently reviewed tribology and adaptive-contact-interface audit is
  now central as Fixture F-021. Nine bounded claims (`C-1497`--`C-1505`) and
  nine reciprocal CPU-only contracts separate friction coefficient from
  transmitted work, aggregate load from contact-state distribution,
  lubrication regime from scalar friction, wear rate from cumulative damage,
  stick--slip stability from mean friction, third-body inventory from
  unobserved disturbance, texture from universal benefit, reversible adaptive
  interfaces from fixed policies, and coupon metrics from accepted-service and
  lifecycle burden. Twenty new scientific and DIN/EN/ISO bibliography records
  were added after DOI, title, and semantic deduplication; the existing DFG and
  ANZSRC taxonomy records were reused. Explicit child routing marks DFG
  4.12-01, ANZSRC 401708, and EuroSciVoc `tribology` and `lubrication` as
  dedicated, with DFG 4.12-02/4.31-03 and ANZSRC 401706 adjacent; no parent
  inheritance, new P-series principle, candidate, runner, result, or energy
  claim is introduced. Generated coverage now records 1,404/1,496
  protocol-covered claims, 92 reviewed ledger-only claims, 41/41 complete
  written artifacts, four smoke-ready harnesses, and zero
  workstation-executable research claims.

- The independently reviewed integrative comparative-physiology depth audit is
  now central: nine bounded claims (`C-1488`--`C-1496`; eight established and
  one plausible) separate aggregate supply from local delivery/utilisation,
  conditional branching from universal rules, geometry from exchanger
  effectiveness, filtration from transport/excretion/balance, mean state from
  delayed control, regional benefit from global cost, prospective regulation
  from cumulative burden, synchrony from coupling/function, and fast action
  from slow structural adaptation. Fixture F-020 preserves all nine complete
  CPU-only contracts and frozen A/B/C policies without a runner, manifest,
  output, physiological result, AI-performance result, or energy result.
  Twenty-one new scientific DOI records and two new EU/German animal-research
  applicability sentinels were added after key, DOI, and semantic deduplication.
  Explicit child routing marks DFG 2.13-05, ANZSRC 310912, and EuroSciVoc
  `physiology` as dedicated, and ANZSRC 310910/320803 as adjacent; no parent
  route, ANZSRC 310303 ecological-physiology route, new principle, or candidate
  is inferred.
  Generated coverage now records 1,395/1,487 protocol-covered claims, 92
  reviewed ledger-only claims, 40/40 complete written artifacts, four
  smoke-ready harnesses, and zero workstation-executable research claims.

- EuroSciVoc 1.6 adds an official EU concept-level discovery lens: 1,064
  English/German concepts are preserved beside 214 DFG subjects, 213 ANZSRC
  groups, and 1,967 ANZSRC fields. Generated routing pages and validators keep
  every child unassigned until an exact field audit is linked; parent coverage
  never propagates. Cross-platform generation now produces byte-stable LF
  artifacts with checked source hashes and hierarchy closure.

- Fixture F-019 implements the FM-T02 endogenous-feedback forecast as a fourth
  deterministic smoke harness. Twenty-three focused tests and 16 adversarial
  readiness tests bind its independent evaluator, exact sign enumeration,
  corruption-evident resume, staged funding fallback, uint64 seed contract,
  and fail-closed promotion validator. Development execution exposed an
  effectively seed-invariant aggregate endpoint, so Decision 0013 blocks the
  current protocol before confirmation; it is not a scientific result and
  remains 0% workstation-ready. The same decision permits a claim-bound
  non-energy test only when every energy conclusion is explicitly forbidden.

- Five editable mathematical figures now visualize Pareto dominance under
  uncertainty, active evidence pricing, recovery-time fragility, memory action
  regions, and mission-profile damage. Semantic continuous figure numbering,
  contextual Mermaid captions, stronger contrast, and bounded responsive
  layout make both the private site and full book easier to read without
  presenting illustrative curves as measurements.

- Independently reviewed environmental-engineering and finance/management
  depth audits add 17 bounded claims (`C-1470`--`C-1476`, `C-1478`--`C-1487`),
  20 CPU-only falsification protocols, and Fixtures F-018 and F-019 as complete
  pre-implementation contracts. The environmental track closes residence-time,
  coupled-control, anomaly-isolation, fouling, adsorption, anaerobic-buffering,
  transformation-product, lifecycle, and infrastructure-topology boundaries;
  the finance track closes tail-risk, endogenous-feedback, portfolio-estimation,
  attention-queue, real-option, internal-control, operational-resilience,
  queueing, transfer-price, and incentive-gaming boundaries. All 47 new
  scientific and authoritative records passed a separate metadata audit; two
  incorrect/incomplete records were corrected before release. No principle or
  architecture candidate was promoted, and neither fixture contains a
  scientific, legal-compliance, financial, or energy result. The generated
  census now records 1,386/1,478 protocol-covered claims, 92 reviewed
  ledger-only claims, 39 complete written artifacts, three smoke-ready
  harnesses, and zero workstation-executable research claims.

- Three independently reviewed depth audits add operating/distributed-system,
  geotechnical/long-life-asset, and spatial-geography boundaries. They add 23
  scoped ledger claims (`C-1440`--`C-1469`, with the existing numbering gap
  retained), 24 CPU-only falsification protocol specifications, and a
  deduplicated primary/authoritative-source bibliography without promoting a
  new universal principle or architecture candidate. Review hardened exact
  epoch activation and release, world-cluster inference, native-Linux evidence
  limits, Eurocode factor formats, rare-event uncertainty, change-of-support
  conservation, spatial transfer splits, preferential-sampling comparators,
  and protocol-versus-result wording.

- Two maintainable analytical plots now expose path-dependent internal state
  and support-width spatial filtering from editable JSON. The full A4 book now
  includes all 24 mathematical notes alongside the concept chapters and field-
  coverage appendix. Mathematical source normalization and validation reject
  unsupported delimiters, unbalanced inline notation, and multiline inline
  equations before publication.

- The Windows live-preview watcher excludes workspace `tmp/` and workstation
  `runs/` output directories and treats Markdown, Mermaid, and BibTeX inputs as
  raw assets during hot
  reload. This prevents locked F012 test DLLs from terminating Vite and prevents
  edited research documents from being reparsed as JavaScript while preserving
  immediate canonical-source updates.

- Fixture F-012 now has a claim-ineligible workstation-development acquisition
  lane with true process launch-to-exit timing, frozen executable/environment/
  workload identities, an exact counterbalanced schedule, structural layout
  proofs, exclusive locking, authoritative-ledger checkpoint recovery, closed-
  schema rejection evidence, calibrated-meter bindings, and full validation
  recomputation. Its native Windows lane uses atomic pre-resume Job Object
  assignment, `KILL_ON_JOB_CLOSE`, QPC timing, directory R oplocks, persistent
  per-file NTFS USNs, and file-ID, attribute, reparse-tag, and link-count
  validation. The 21 scoped acquisition tests cover real CLI execution, spaces,
  immediate descendants, timeout/output containment, directory and transient
  leaf mutation, multi-hardlink, reparse and SUBST refusal, supervisor-assembly
  substitution, and supervisor-host crash containment. This is a measurement
  boundary, not a security sandbox: it requires a protected Windows system-
  volume NTFS path, single-link identified files, and operator-qualified
  PowerShell/.NET trust roots. No scientific or energy result exists, readiness
  remains `smoke-ready`, and timing/energy overhead characterization remains
  pending.

- Fixtures F-015--F-017 close the remaining engineering-protocol backlog with
  bounded contracts for hidden sensorimotor transfer (`C-007`), versioned
  evidence retrieval and hostile feedback (`C-797`, `C-798`), and a matched
  ternary-model/native-hardware crossover (`C-013`). The low-bit ledger now
  distinguishes current open checkpoint/kernel evidence from this project's
  unexecuted quality, native-path, and lifecycle-energy hypotheses. The
  contracts survived a separate adversarial pass that closed chronology
  recovery, boundary-null randomization, planning-alternative, comparator-
  selection, repeated-block allocation, multiplicity, lineage, and joint-stage
  power ambiguities. The
  generated coverage answer is 1,346/1,438 protocol-covered claims (93.6%), 92
  reviewed ledger-only evidence or source-reproduction claims, 37 complete
  written artifacts, three smoke-ready harnesses, zero partial descriptions,
  zero unresolved engineering dispositions, and zero workstation-executable
  claims. Protocol numbering records a falsifiable design, not a result.

- A political science, public-administration, stratification, and media-depth
  audit adds nine bounded claims (`C-1431`--`C-1439`), nine CPU-only
  falsification protocols, and 22 deduplicated bibliography records. Independent
  review corrected a disclosed/overlapping confirmation-seed formula,
  abstention gaming, one mixed metric unit, an overbroad audience-dependency
  claim, an unsupported absolute, and an infeasible undifferentiated compute
  cap. The audit now has separate smoke/full feasibility gates, sealed disjoint
  seed bundles, answer-coverage noninferiority, and an explicit `not measured`
  energy boundary. A generated high-contrast set-union plot shows why summed
  platform account counts can overstate person-level reach without presenting
  synthetic values as audience evidence.

- Fixtures F-013 and F-014 convert 17 reviewed ledger-only claims into complete
  falsification contracts: 13 bounded immunology reproductions plus two
  immune-state systems claims, and two fast/slow-memory and offline-replay
  claims. Post-draft review tightened F-013 to 39 fixed conjunctive component
  contrasts with exact ablation signatures and separated source/AI authority;
  F-014 now isolates replay presence, offline timing, replay selection, and both
  memory tiers against frozen mature nulls, with an exact causal event order,
  deterministic numeric privacy canaries, and joint 18-entry power and Pareto
  procedures. Neither fixture contains an empirical result.

- Six bounded field-depth audits spanning analytical measurement and Earth
  observation, clinical and agricultural biotechnology, economy and education,
  computing systems, medical engineering, and atomic/molecular/condensed-matter/
  plasma science. They add 54 ledger claims (`C-1377`--`C-1430`), 55 complete
  CPU-only falsification protocols, and 212 deduplicated bibliography records.
  The updated census records 37/5/0 OECD and 42/7/0 DFG fields as
  dedicated/adjacent/unreviewed while retaining explicit subfield gaps; all 23
  ANZSRC divisions remain entry-audited. Documentation validation now also
  rejects duplicate or out-of-order claim definitions and duplicate BibTeX
  keys, after catching and correcting one misplaced integration block.

- Fixture F-012 adds a deterministic layout-population performance-inference
  smoke harness for `C-1407`. Its original sixteen tests cover a 1,536-event smoke profile
  and a frozen 27,648-event development profile, including an exact noise-free
  population-null check, equal modeled work and energy, append-only SHA-256 raw
  records, replay/corruption refusal, and byte-identical mature/operator paths.
  Its generated analytical plot makes the synthetic failure visible: selecting
  one favorable layout reports a false 7.53% speedup while the complete,
  counterbalanced layout population and its operator-qualified copy both return
  exactly 0.00%. The harness remains smoke-only and claim-ineligible.

- Decision 0012 and the second executable smoke harness: Fixture F-007 now has
  a deterministic null-space-honesty track for claims `C-970` and `C-972`.
  Eight registered tests cover the full 8,192-event development profile,
  byte-identical replay, runtime-schema validation, hash-chain corruption,
  false-specificity detection, justified abstention, active-measurement
  resource accounting, and exact parity with the complete mature active null.
  Its analytical identifiability plot exposes where information enters the
  operator. The readiness registry now validates two smoke-ready manifests;
  the new fixture output remains outside workstation promotion authority.

- Decision 0009 and a generated global field-coverage census anchored to all
  42 OECD FORD second-level fields, checked against all 49 DFG review boards
  and all 23 ANZSRC 2020 divisions. The final entry-audit census is 30
  dedicated, 12 adjacent, and 0 wholly unreviewed OECD fields; 33/16/0 across
  the DFG boards; and 23/0/0 across ANZSRC divisions. These are not completion
  claims: the 214 DFG subjects, 213 ANZSRC groups, and 1,967 ANZSRC fields
  remain explicit resolution debt. A high-contrast SVG, machine record,
  path-closure validator, anti-bias scheduler, taxonomy-disagreement probe,
  completed-wave record, and next gap wave keep subfield depth visible.

- Five field-centered audits plus a third-taxonomy control in the third breadth
  wave: residual humanities/living heritage; molecular chemistry; polymer
  research; mineralogy/petrology/geochemistry; and direct social research,
  ethnography, and media. Together they add 54 scoped central claims and 42
  exact CPU-only protocol tracks while converting the last wholly unreviewed
  OECD and DFG cells into bounded entry audits. No redundant principle or
  architecture candidate was added.

- Seven deliberately distant field audits in the second breadth wave: nursing
  and care science; animal/veterinary population health; environmental and
  industrial biotechnology; accounting/audit/actuarial/insurance; theology and
  religious practice; forestry/fisheries/aquatic food systems; and
  particle/nuclear experimentation. Together they add 57 central claims and 42
  exact synthetic protocol tracks, deepen EU/German applicability records, and
  change observation, cohort, welfare, reserve, rights, response, selection,
  lifecycle, and search-family boundaries without adding a redundant principle
  or architecture candidate.

- Four field-centered breadth audits: soil/crop multi-resource co-limitation,
  philosophy of science and theory choice, Indigenous data and knowledge
  governance, and textual criticism/variant traditions. They add scoped claims
  `C-1204`--`C-1240`, centralized scholarly or authoritative sources, hostile
  tests, and exact candidate routing without inventing another principle.
- A generated `/readiness` surface and shared book front matter separating
  1,350 claims, 1,237 protocol-covered claims, zero workstation-executable
  claims, 31 complete written protocols, one smoke harness, and zero
  workstation-ready experiments. Candidate 010 exposes nine machine-checkable
  structural promotion gates, six of which currently pass.
- Candidate 010's smoke harness now sends every arm through the same real
  stage--temporary-execution--commit/reset boundary, constructs verifier
  information only during temporary execution, includes a trace-withholding
  ablation, records a corruption-evident hash chain, and limits its execution
  scope to `C-170`. It remains smoke-ready and cannot promote that claim.
- Candidate 010 now reconstructs deterministic resume state from its
  append-only ledger, binds checkpoints to config and ordered seed identity,
  rejects changed or corrupt continuations, freezes the byte-exact executable
  source bundle and Git commit, validates a source/design/preregistration-bound
  seed-release contract without creating a real release, and validates strict external
  wall/rail-meter records without treating fixtures or telemetry as measured
  energy, and freezes bounded factorial and confirmatory-analysis contracts.
  Its full implementation test now executes all 48 scenarios through isolated
  filesystem, transactional-KV, signed-publication, and simulated-actuator
  boundaries with six registered comparator policies, one candidate arm, equal
  budgets, rollback proofs, resume mutation refusal, and no physical actuation.
  The executable source freeze now includes both the release validator and the
  strict promotion-evidence builder. Retry/rollback now executes and charges two
  real effect lifecycles, and the independent-verifier comparator uses a
  separate implementation and provenance line. A longitudinal diagnostic
  exercises persistent transactional-KV and simulated-actuator histories across
  commit, reset, later commit, stale refusal, and declared-interruption
  reconciliation, binds resume to the executable source identity, and verifies
  complete durable history against the ledger. Atomic ownership-checked leases
  reject concurrent factorial and persistent writers before mutation without
  automatically breaking stale locks. An eight-case nonphysical fault campaign actively tests reset
  leakage, incomplete rollback, precommit effects, delayed cleanup, stale or
  corrupt verification, failed finalization, and an irreversible-effect
  sentinel. Complete ledger appends and checkpoint replacements request file
  `fsync`; directory-entry persistence, torn-tail repair, arbitrary power-loss,
  concurrent shared-service contention, and external failure rates remain
  outside the contract. No real
  frozen release, interval-owned calibrated energy observation, or validated
  promotion evidence exists. The 6/9 count remains structural, and no
  experimental result is claimed.

- Candidate 010 source identity now hashes the execution manifest and discovers
  every production module, manifest-registered test, golden fixture, classified
  support file, and production/test relative import edge; an unlisted module,
  unregistered test, unclassified file, symlink, or import outside the frozen
  closure fails the build. A shared executable raw-
  event contract is named by the JSON Schema and runs before smoke/factorial
  append and before analysis, recomputing identities, interval ownership,
  privilege, finalization, byte accounting, energy separation, and nonphysical
  boundaries. Independent-verifier lineage is recomputed from frozen input and
  output; retry/rollback validates two independently observed filesystem
  lifecycles and their total paid work. Persistent identity, pending receipts,
  checkpoints, and final metadata use synced file replacement; tested receipt
  recovery begins only after destination-file `fsync` and before ledger append,
  while directory fsync and arbitrary power-loss recovery remain unclaimed. The promotion
  state remains 6/9 structural gates, zero workstation-ready experiments, and
  zero executable claims. A real confirmation remains blocked until a fresh
  immutable process binds loaded ESM code, source bytes, runtime, and installed
  dependencies to one identity.

- Decision 0010 and Candidate 010's claim-ineligible fresh-process boundary: a typed
  runtime identity for the exact Node executable, runtime fields, root lockfile,
  and installed production-dependency bytes; an isolated, practically read-
  only capsule materialized only from clean regular blobs at Git `HEAD`; a
  dependency-local execution capsule; and a fixed child that verifies those
  identities before dynamic import. A callback-scoped nonserializable
  capability is now required by confirmation run, resume, validation, and
  analysis, while release v3 separately binds source, descriptor, runtime,
  dependencies, config, design, registry, preregistration, and seed authority.
  The strict `capsule-confirmation` operator builds and destroys its owned
  capsule, accepts only release-bound config/design and disjoint seed artifacts,
  and returns a canonical child receipt. Exact launch precommits now support a
  fresh-process resume, and setup work is recorded separately without adding
  the inclusive experiment action twice. A committed execution-manifest
  projection separates mutable readiness/result metadata from frozen code,
  tests, schema, dependencies, commands, and claim scope. Promotion-evidence v2
  can be built only inside the live capsule capability, is persisted atomically
  with its validation receipt, and is later recomputed from the release-bound
  historical commit rather than trusted from stored self-hashes.
  This does not change the 6/9 structural state because no real frozen release,
  calibrated interval-owned energy data, or validated promotion bundle exists.

- Decision 0011 replaces Candidate 010's operationally infeasible per-work-unit
  energy plan with claim-ineligible paired meter blocks. Exact ordered input
  manifests, deterministic arm rotation/reversal, separate warm-up and idle
  observations, configurable sampling/clock/resolution/uncertainty thresholds,
  immutable reviewed imports, and a calculated scale plot reduce the nominal
  two-seed energy artifact count from 6,720,000 to 1,728 without pretending that
  a block is an independent replicate. A new preflight requires seed-level pilot
  variance, powered endpoint effects, complete hardware/meter/calibration/clock/
  thermal/power-plan identities, and explicit record/block/time/byte/file/disk
  ceilings before any reveal. A separate clean-freeze operator can publish
  disjoint confirmation/held-out commitments while retaining their values in
  AES-256-GCM escrow. These layers generate no real seeds, do not open Gate 3,
  and remain ineligible until seed-level block analysis, key custody, release
  binding, target-meter acquisition, and scaled rehearsal are complete.

- Candidate 010 now carries the paired design through a complete fixture
  rehearsal path: an exact-order block executor with block-boundary resume, a
  seed-level analyzer that collapses all repetitions and scenarios before
  paired inference, and a release-v4 envelope binding the seed operator,
  powered preflight, held-out evidence, acquisition policy, and schedule to the
  existing v3 source authority. The analyzer exposes Student-t and conservative
  measurement-uncertainty intervals while explicitly reporting that blocks and
  scenarios contribute zero independent replicates. All three layers remain
  non-promotable until the production entrypoint uses the block bundle and real
  calibrated target-meter evidence exists.

- Three field-depth audits add 25 bounded claims and 23 CPU-only hostile-test
  contracts across clinical intervention pathways; production, maintenance,
  nanomanufacturing, communications, and material qualification; and
  institutions, inequality, collective action, recorded crime, digital traces,
  and media systems. The audits keep measurement operators, implementation
  pathways, decision utility, authority, traceability, and EU/German normative
  applicability explicit. They deepen existing candidate protocols without
  inventing a redundant principle or architecture candidate, and they do not
  convert synthetic protocol descriptions into experimental results.

- A provenance capture and primary-source audit for empirical-versus-formal
  scientific-discovery evaluators, correcting the supplied dusty-plasma date
  and method, scoping FunSearch to executable program search, and defining
  separate observation, identification, intervention, and formal-checking
  contracts without adding another principle or architecture candidate.
- A sixth Google-Doc source capture and coupling-qualified selective-relaxation
  extension to the discovery audit. It replaces the unsupported pinned/unpinned
  terminology and fixed `99%/1%` split with typed formal, numerical, empirical,
  and heuristic assurance classes; corrects the ice-storage phase-change
  example; and adds ten hostile test regimes without adding a principle or
  candidate.
- A generated, downloadable 205-page A4 full-concept book assembled from the
  README and all nineteen concept chapters, with generated readiness front
  matter, the global-field-coverage appendix, a cover, contents page, chapter
  boundaries, print-safe tables, equations, plots, and 47 rendered Mermaid
  diagrams. A source digest makes the build reject a stale PDF.
- Exact visible-text captures of the four supplied Google Docs, retained as
  dated research leads and routed into the existing endogenous-generation,
  constraint, mathematical-practice, and verification queues without being
  promoted to evidence.
- Decision 0008 and a research-wide normative baseline that make the European
  Union and Germany the default context, distinguish binding requirements,
  conformity routes, technical practice, comparative foreign material, and
  drafts, and require exact applicability, version, date, adoption, and
  recheck metadata without invalidating existing foreign audits.
- A biomimetics transfer-method audit, provenance capture for the two supplied
  overview links, ten centralized methodology references, and a colored
  bidirectional workflow that joins phenomenon-push and problem-pull discovery
  at functional abstraction, deduplication, substrate redesign, and
  equal-budget falsification; no claim, principle, or candidate was added.

- The first executable experiment layer: a native-Node Candidate 010 smoke
  harness with deterministic correlated evidence, all declared decision arms,
  real filesystem stage/reset/commit behavior, append-only raw events,
  reproducibility digests, and raw-axis analysis. It remains explicitly
  smoke-ready rather than workstation-ready.
- A strict workstation-manifest schema and validator that checks readiness,
  commands, referenced lockfiles, seed packs, generators, output schemas,
  entrypoints, and tests before claim coverage can become executable.
- Rillig et al. (2025) on concurrent common fungal networks across fungal
  guilds, integrated as a perspective-level causal-attribution boundary with a
  guild-specific intervention refinement to the existing fungal audit; no new
  principle, central claim, or architecture candidate was promoted.
- A generated test-coverage ledger that maps all 1,350 central claims to both
  claim-side and experiment-side relations, applies an eight-facet protocol
  gate, and now separates 1,237 protocol-covered claims from zero
  workstation-ready executions.
- Reviewed, machine-validated dispositions for every remaining ledger-only
  claim and a five-family proposed-artifact backlog covering the eight genuine
  unresolved engineering hypotheses without counting them as tested.
- A workstation execution contract defining commands, frozen environments,
  hardware assumptions, seeds, data, raw outputs, smoke runs, resumability, and
  measured-energy records required before prose becomes a runnable package.
- Four deterministic mathematical SVG plots for finite-error erasure,
  finite-time adiabatic crossover, sparse/locality break-even, and lifecycle
  payback, with editable JSON parameters and explicit non-measurement labels.

- An information-thermodynamics and physical-computation audit separating
  generalized erasure bounds, finite-time/error/stability work, device and
  circuit transitions, workload/data movement, facility/cooling, and embodied
  lifecycle cost.
- Fifty-two thermodynamics claims (`C-1100`–`C-1151`), sixty-two new
  centralized references plus ten deduplicated records, Fixture F-010, its
  boundary-qualified mathematics and editable diagram, and a dedicated
  physical-computation chapter; no principle or candidate was added.
- An olfaction, chemical-sensing, and plume-tracking audit covering receptor
  and sensor operators, mixtures, temporal concentration, active sampling,
  turbulent transport, adaptation, calibration, poisoning, drift, analytical
  confirmation, exposure, and lifecycle work.
- Fifty-two chemical-sensing claims (`C-1152`–`C-1203`), seventy new
  centralized references plus three deduplicated records, Fixture F-011, its
  operator-qualified mathematics and editable diagram, and a dedicated active
  chemical-sensing chapter; no principle or candidate was added.
- A causal-inference and adaptive-experimentation audit with sixty-four scoped
  audit-local claims, sixty primary or authoritative references, thirteen
  equal-budget experiments, and exact routing across the current principles,
  candidates, and fixtures; central promotion remains pending.
- A semiconductor-device and circuit-reliability audit spanning hierarchical
  variation, yield, accelerated qualification, aging, electrothermal coupling,
  radiation, fault geometry, correction, adaptive margins, analog and
  in-memory drift, endurance, fabrication, and lifecycle burden.
- Fifty-two scoped semiconductor claims (`C-1002`–`C-1053`), sixty-five new
  centralized references plus three deduplicated records, Fixture F-008, its
  mission-profile mathematical contract and editable diagram, and a dedicated
  reliability chapter; no principle or candidate was added.
- An acoustics, hearing, auditory-scene-analysis, and echolocation audit that
  binds calibrated pressure and time, propagation, nonlinear filtering,
  binaural geometry, reverberation, grouping, masking, separation, active
  emission, receiver action, exposure, and lifecycle cost.
- Forty-six scoped acoustic claims (`C-1054`–`C-1099`), forty-seven new
  centralized references, Fixture F-009, its operator/action mathematical
  contract and editable diagram, and a dedicated active-acoustic-inference
  chapter; no principle or candidate was added.
- A sports-expertise, adaptive-performance, and team-coordination audit that
  keeps anticipation, physical interception, practice, retention, transfer,
  useful exploration, pacing, readiness, staged return, coordination, shared
  information, deception, selection, and complete cost distinct.
- Forty-four scoped sports claims (`C-926`–`C-969`), forty-seven centralized
  sources, Fixture F-006, its mathematical contract and editable diagram, and
  a dedicated representative-adaptive-performance chapter; no principle or
  candidate was added.
- An optics, photonics, and inverse-sensing audit covering finite measurement
  channels, photon budgets, inverse and computational imaging, active sensing,
  calibration, saturation, fusion, physical transforms, conversion,
  fabrication spread, thermal control, and lifecycle energy.
- Thirty-two scoped optics claims (`C-970`–`C-1001`), sixty-one new centralized
  references plus two deduplicated existing records, Fixture F-007, its
  operator-qualified mathematical contract and editable diagram, and a
  dedicated physical-inference chapter; no principle or candidate was added.
- A comparative-cognition and tool-use audit spanning manufacture, causal
  transfer, future preparation, event memory, costed uncertainty, copying,
  teaching, exploration, social acquisition, negative transfer, and
  central/local/mechanical control.
- Thirty-eight scoped comparative-cognition claims (`C-804`–`C-841`), fifty-one
  new centralized sources, an opportunity- and history-qualified action
  diagram and mathematical contract, and Fixture F-003 with eight independent
  diagnostic tracks; no principle or candidate was added.
- A visual-art and design-cognition audit covering external representations,
  epistemic action, reconstructive generation, representation change,
  expertise, analogy, fixation, parallel prototypes, material feedback,
  qualified evaluation, cultural accumulation, conservation, and provenance.
- Nineteen scoped visual/design claims (`C-842`–`C-860`) and thirty-five new
  centralized sources; no principle or candidate was added.
- Fixture F-002, its editable reconstruction/inspection/transform/evaluation
  diagram, and its mathematical contract for exposure, retrieval, relative
  novelty, fixation, constraint validity, selection regret, lineage,
  reconstructability, and lifecycle cost.
- A mathematical-practice and proof-discovery audit spanning conjecture,
  analogy, abstraction, counterexamples, proof decomposition, lemma libraries,
  notation, invariants, local/global composition, ITP/ATP, SAT/SMT, constraint
  solving, experimental mathematics, collaboration, and proof learning.
- Twenty scoped mathematical-practice claims (`C-861`–`C-880`) and twenty-eight
  new centralized sources; no principle or candidate was added.
- Fixture F-004, an editable propose/challenge/decompose/prove/check/publish/
  invalidate diagram, and a mathematical contract for immutable problem
  identity, leakage-safe splits, proof-DAG reconstruction, certificates, typed
  publication, reverse-dependency invalidation, human effort, and energy.
- A fluid-dynamics and turbulence audit spanning multiscale transfer,
  intermittency, coherent structures, closure and model-form error,
  reduced-order models, adaptive resolution, assimilation and observability,
  sensor placement, control, mixing, transition, extremes, measurement, and
  complete energy accounting.
- Forty-five scoped fluid-dynamics claims (`C-881`–`C-925`) and fifty-eight
  new centralized primary or authoritative sources; no principle or candidate
  was added.
- Fixture F-005, its editable regime-qualified flow diagram, and a mathematical
  contract for signed flux, detector/filter identity, closure support,
  reduced-state adequacy, refinement, assimilation, tail calibration,
  stability, and net lifecycle energy.
- A music-cognition and improvisation audit covering sequence expectation,
  grouping, learned tonal/rhythmic priors, phase correction, motif
  transformation, audio–motor control, expression, ensemble coordination,
  practice, improvisation, and cultural transmission.
- Thirty-six scoped music claims (`C-748`–`C-783`), forty-two new centralized
  sources, a local-clock temporal-control math note, and Fixture F-001 for
  shared-clock-free partner and phrase co-adaptation; no principle or candidate
  was added.
- A library, archival, and information-science audit covering record context,
  provenance, appraisal, retention, fixity, designated communities,
  representation dependencies, migration, authority/vocabulary drift,
  retrieval, citation limits, data curation, and institutional memory.
- Twenty scoped information-science claims (`C-784`–`C-803`), a
  query-registered preservation diagram and mathematical contract, and a
  designated-community/representation-dependency track in Candidate 017; no
  new principle was promoted.
- Decision 0007 and a dedicated `experiments/fixtures/` index separating
  reusable cross-candidate stress regimes from architecture candidates.
- A built-environment and urban-systems audit that keeps plans, sensed state,
  verified physical state, occupants, accessible and emergency routes, life
  safety, utilities, material commitments, acceptance, and recovery distinct
  through topology-changing work.
- Twenty-two scoped built-environment claims (`C-705`–`C-726`), thirty-eight
  centralized sources, an occupied-transition diagram and mathematical
  contract, and a physical stress track in Candidate 001; no new principle was
  promoted.
- An immune tolerance and trained-immunity audit that separates
  representation, recognition, permission, activation, quarantine,
  suppression, impairment, contraction, maintained memory, reactivation, and
  recovery.
- Twenty-one scoped immune claims (`C-727`–`C-747`), forty-four new centralized
  sources, and an editable typed-lifecycle diagram and math note; the result is
  an evaluation contract, not a new principle or candidate.
- A legal evidence/procedure audit that separates normative authority,
  doctrinal validity, empirical effect, formal inference, authentication,
  admissibility, weight, sufficiency, review, remedy, and finality.
- Twenty-six scoped claims (`C-679`–`C-704`), twenty-nine centralized sources,
  an editable contestable-decision diagram, a unit-bearing math note, and
  burden-qualified tracks in Candidates 009/010/011/014/015/020.
- Paired operations-research/supply-chain and learning-science audits that
  share a calibrated proxy-versus-state firewall while keeping physical
  commitment and durable skill acquisition as different transitions.
- Fifty-two deduplicated claims (`C-627`–`C-678`), sixty-nine centralized
  sources, two editable diagrams, two unit-bearing math notes, and experiment
  refinements spanning material service and horizon-qualified instruction.
- A pharmacology/toxicology audit separating commanded dose, realized
  exposure, engagement, response, benefit, harm, adaptation, dependence,
  withdrawal, interaction nulls, and population support.
- Twenty scoped intervention claims (`C-607`–`C-626`), thirty-two centralized
  sources, an editable intervention-chain diagram, unit-bearing mathematical
  notes, and a state/withdrawal-qualified track across Candidates 005/007/012/014.
- Paired animal-navigation/sensory-ecology and biomechanics/motor-control
  audits that bind evidence to the sensing action, body, controller, mechanics,
  calibration, and environment that made it valid.
- Twenty-one deduplicated sensorimotor claims (`C-586`–`C-606`), seventy-seven
  centralized sources, an editable controlled-observability/plant-binding
  diagram, and new stress tracks in Candidates 006/007/012/014.
- Paired microbial-ecology/biofilm and fungal-network audits that keep
  signaling, physiology, transport, ecology, lineage selection, symbiosis, and
  ecosystem consequences at their correct scales.
- Twenty-three deduplicated shared claims (`C-563`–`C-585`), fifty-nine new
  centralized sources, an editable transported-field diagram, and typed in-
  flight inventory tracks in Candidates 001 and 013.
- A developmental-biology and morphogenesis audit separating signal from
  competence, specification from implementation, and current causal function
  from evolutionary origin across patterning, commitment, sculpting, repair,
  metamorphosis, canalization, and plasticity.
- Twenty-four scoped developmental claims (`C-539`–`C-562`), twenty-six
  centralized sources, an editable competence-transition state machine, and a
  cross-candidate fixture spanning Candidates 002/006/009/010/014.
- A metrology and measurement-science audit separating measurand, indication,
  result, calibration, adjustment, verification, validation, traceability,
  uncertainty, reproducibility, comparison, decision, drift, and provenance.
- Twenty scoped measurement claims (`C-519`–`C-538`), twenty-four centralized
  sources, a dedicated mathematical note, an editable assurance flow, and
  dependency-invalidation gates in Candidates 009/014 and the energy chapter.
- A chemical/process-engineering audit separating conservation, nonlinear
  reaction dynamics, separation, recycle, heat integration, MPC/RTO, fault
  diagnosis, safety layers, operability, and structural reconfiguration.
- Eighteen scoped process claims (`C-501`–`C-518`), thirty centralized sources,
  an editable conservation-qualified reconfiguration diagram, and a physical
  stress track in Candidate 001 and chapter 10.
- A mechanical/civil-resilience audit separating compliant/passive physics,
  monitoring, redundancy, robustness, degradation, damage tolerance,
  fatigue/fracture, maintenance, reserve, network flow, and recovery.
- Twenty scoped mechanics/network claims (`C-481`–`C-500`), twenty-eight new
  centralized sources, an editable residual-capacity diagram, and new
  second-event/redistributed-load gates in Candidates 005, 012, and 014.
- A soft/active-matter audit separating passive relaxation, continuous fixed
  drive, external feedback, and adaptive policy across flocking, nematics,
  phase separation, jamming, granular flow, and colloidal assembly.
- Eighteen scoped physical-order claims (`C-463`–`C-480`), twenty-two
  centralized sources, and an editable phase-field compilation lifecycle;
  the only held residue becomes Track E in Candidate 006 and chapter 60.
- An aerospace, maritime, and safety-critical-autonomy audit separating
  stabilization, navigation integrity, operational envelopes, fault stages,
  degraded behavior, fallback, authority, assurance, maintenance, and inquiry.
- Eighteen scoped vehicle/autonomy claims (`C-445`–`C-462`), thirty-five new
  centralized sources, an editable asynchronous authority-transfer state
  machine, and integrity/handoff gates in Candidate 012 and chapter 20.
- A quantitative-history and demography audit separating stock, flow, cohort,
  age, period, migration, momentum, diffusion, selected archives, causal
  identification, multivariate recovery, retrospective fit, and forecasting.
- Twenty-eight scoped population/history claims (`C-417`–`C-444`), twenty-six
  centralized sources, a dedicated mathematical note, and an editable cohort-
  observation diagram; the residual contract extends Candidate 014.
- A human–computer-interaction and human-factors audit separating initiative,
  interruption, mode, automation bias, trust/reliance, explanation, shared
  control, recovery, display, cognitive load, accessibility, and adaptation.
- Twenty-one scoped HCI claims (`C-396`–`C-416`), forty-one centralized
  sources, an editable recoverable-initiative diagram, and new effective-human-
  authority test gates in Candidates 009, 011, 012, and 015.
- A social-choice and institutional-governance audit separating formal,
  empirical, and normative claims across aggregation, strategy, delegation,
  polycentricity, veto, agenda, capture, amendment, participation, and lock-in.
- Twenty-eight scoped governance claims (`C-368`–`C-395`), twenty-five new
  centralized sources, Candidate 020, and an editable multi-level authority
  lifecycle diagram with applicability, null, cost, and retirement gates.
- A cultural-evolution and archaeological-inference audit separating
  generation, transmission, evaluation, retention, governance, model access,
  path dependence, and transformed material evidence.
- Twenty-five scoped cultural-inheritance claims (`C-343`–`C-367`), thirty-two
  centralized sources, Candidate 019, and an editable turnover lifecycle
  diagram testing population inheritance against a complete centralized null.
- A databases and storage audit separating transaction, isolation, ordering,
  replication, quorum, index, cache, compaction, reclamation, event replay,
  temporal, coded repair, and tiering contracts as mature memory nulls.
- Eighteen scoped storage claims (`C-325`–`C-342`), twenty-eight new centralized
  sources, Candidates 017 and 018, and two editable diagrams for finite semantic
  compaction contracts and value/reconstructability-aware artifact placement.
- A pathology and rehabilitation audit covering somatic evolution, recurrence,
  layered tolerance, proteostasis capacity, seeded propagation, compensation,
  forced use, intervention timing, reserve, and adverse plasticity.
- Twenty-three scoped pathology/recovery claims (`C-302`–`C-324`), thirty-five
  centralized sources, and an editable compensation-aware recovery diagram;
  Candidate 005 now separates endpoint success from restored capability,
  compensator dependence, transfer, recurrence, reserve, and adverse effects.
- A paleobiology and major-transitions audit separating demographic from
  reproductive bottlenecks, survival from recovery, acquisition from
  integration, aggregation from individuality, and current utility from origin.
- Twenty scoped paleobiology claims (`C-282`–`C-301`), twenty-seven centralized
  sources, and Candidate 016 with an editable collective-lifecycle diagram,
  multilevel selection accounting, founder-risk tests, conventional modular
  nulls, ablations, and cost-adjusted conflict gates.
- A linguistics and communication-science audit separating formal composition,
  pragmatics, common ground, repair, turn timing, channel coding, compression,
  language change, iterated learning, grounding, and convention formation.
- Fourteen scoped communication claims (`C-268`–`C-281`), twenty-eight
  centralized sources, and Candidate 015 with an editable convention-lifecycle
  diagram, typed message contract, cross-play gates, mature protocol nulls,
  ablations, and equal-budget semantic-drift tests.
- A security and cryptography audit that separates authentication,
  authorization, information flow, detection, containment, revocation, and
  compromise recovery while naming adversaries, trust roots, timing, and cost.
- Eighteen security claims (`C-250`–`C-267`), twenty-two new centralized
  references, and an editable compromise-bounded authority diagram; explicit
  epoch, revocation, independence, and clean-root fields refine Candidates 009
  and 012 instead of being promoted as a redundant principle.
- A geology and geomorphology audit separating physical thresholds,
  self-organized networks, conductance, conservation, hysteresis, topology
  change, record destruction, warning rules, sparse resolution, and mixed
  observation clocks from adaptive control.
- Eighteen scoped geological claims (`C-232`–`C-249`) and thirty-three
  centralized sources; support-qualified evidence fusion is folded into
  Candidate 014 rather than duplicated as a new experiment.
- An astronomy and planetary remote-inference audit that turns calibration,
  response, selection, non-detection, association, model checking, trials,
  alerting, finite-realization uncertainty, and adaptive follow-up into an
  explicit end-to-end observation chain.
- Fourteen scoped remote-inference claims (`C-218`–`C-231`), twenty-two
  centralized sources, and Candidate 014 for versioned observation contracts
  with an editable observation-chain diagram.
- A plant distributed-control audit that keeps individual-plant signaling,
  plant–fungus exchange, and community outcomes at separate causal scales,
  including explicit rejection of generalized forest-network claims that
  outrun path-identifying evidence.
- Fourteen scoped plant claims (`C-204`–`C-217`), twenty-nine centralized
  sources, and Candidate 013 for bidirectional deficit–capability routing with
  an editable signal-and-gate diagram.
- High-reliability-organization and power-grid audits that replace vague
  reliability language with explicit observation, authority, topology,
  reserve, latency, containment, restoration, learning, and maintenance paths.
- Thirty-one scoped claims (`C-173`–`C-203`) and fifty-six centralized sources
  covering incident command, reporting bias, memory-in-use, local protection,
  adaptive relaying, state estimation, synchronization, finite reserve,
  islanding, cascades, and black-start restoration.
- Candidate 011 for dual-loop operational assurance and Candidate 012 for
  latency-qualified authority, each with a compact editable diagram, complete
  accounting vector, mature engineering nulls, ablations, and kill criteria.
- A chemistry and reaction-network audit separating equilibrium recognition,
  kinetic proofreading, nonequilibrium work, autocatalysis,
  compartmentalization, reaction–diffusion, transient assembly, molecular
  computation, oscillators, and stochastic integral control.
- Fifteen scoped chemistry claims (`C-158`–`C-172`), thirty-three centralized
  primary references, and explicit vessel-to-wall energy-accounting boundaries.
- Candidate 010 and an editable verification-loop diagram testing reversible
  execution, conditionally informative checks, reset, and commitment against
  sequential-testing, cascade, abstention, retry, redundancy, and coding nulls.
- Eight new primary-source audits spanning endocrine/circadian control,
  fault-tolerant reconstruction, cellular quality control, Earth-system
  transition signals, adaptive materials, epidemiological surveillance,
  economic incentive design, and programming-language assurance.
- Ninety-one scoped claims (`C-067`–`C-157`) with centralized bibliography
  entries, boundaries, conventional nulls, affected chapters, and open tests.
- Candidate 005 for severity-ordered containment, Candidate 006 for reversible
  physical skill compilation, Candidate 007 for endogenous observation,
  Candidate 008 for contestable modular allocation, and Candidate 009 for
  versioned graded assurance envelopes.
- Five editable candidate diagrams separating repair triage, physical
  compilation, action-altered observation, contestable allocation, and graded
  assurance; Candidate 004 also gains an editable endogenous-curriculum loop.
- Explicit distinctions among exact restoration, encoded reconstruction,
  legitimate-set convergence, and underdetermined functional repair; among
  bifurcation, noise, rate, flickering, hysteretic, hidden-mode, boundary, and
  abrupt transitions; and among proof, monitored behavior, authority,
  provenance, rollback, and empirical evidence.
- A canonical cross-domain convergence chapter that groups thirteen existing
  principles into five navigational families while preserving causal,
  topological, timescale, and failure-boundary differences.
- Experiment-facing rewrites of structural growth and routing, multimodal
  sensorimotor grounding, and hardening/factual memory.
- Five editable Mermaid figures for cross-domain solution families, structural
  growth, grounded learning, hardening paths, and the recurring research loop.
- A staged research program with explicit evidence, synthesis, decision, null-
  model, rejection, integration, and substrate gates plus an immediate field
  queue.
- Candidate 004, a two-track equal-budget contract that separates copying,
  retrieval, stochastic and evolutionary search, targeted intervention,
  independent evaluation, controlled variation, and lineage memory.
- Readable, experiment-facing rewrites of sparse adaptive compute, memory
  lifecycle, reversible structural consolidation, system synthesis, and energy
  evaluation.
- Four editable Mermaid figures for adaptive compute control, memory lifecycle,
  maturity and fragility, and the efficiency evaluation loop.
- A traceable 17–20 W whole-brain metabolic range in C-001 and its primary
  source, replacing the previously under-sourced title shorthand.
- Dimensionally closed notation for grounding, routing, adaptive compute,
  consolidation, lifecycle efficiency, and Candidate 002's control objective.
- A narrative working-architecture chapter that connects the evidence ledger
  to fast runtime, adaptation, maintenance, resource, and generative-
  recombination loops.
- Editable Mermaid diagrams for the three-loop system and the
  copy–compress–vary–test–retain cycle.
- A refreshed private-site preview image aligned with the reader's restrained
  biological-to-silicon visual language.
- Explicit unordered, ordered, and nested list markers in the rendered reader
  so Markdown structure remains visible after the CSS reset.

- An open-world discovery policy treating every empirical, formal, and
  engineering science as a potential source, organized by shared problem
  classes and constrained by evidence, deduplication, engineering null models,
  and rejection tests.
- A wider domain horizon spanning physical, earth, medical, formal,
  engineering, and social sciences without lowering the evidence bar.
- Five dated audits covering memory lifecycle, neural development and global
  control, collective/ecological resilience, engineering null models, and
  endogenous generation and creativity.
- Thirty-one scoped claims (`C-036`–`C-066`) and primary references covering
  selective replay, active forgetting, reversible plasticity, multiscale
  modulation, local resource allocation, quorum decisions, ecological
  fragility, active exploration, imitation, and regulated variability.
- Three pre-implementation experiment contracts for adaptive topology,
  multiscale context broadcast, and recovery-based fragility sensing, with
  equal budgets, conventional baselines, ablations, and hard rejection gates.
- An Experiments section in the private research reader so the contracts are
  searchable and navigable alongside the evidence and concept chapters.
- A dimensioned, constrained memory-lifecycle model separating replay, merge,
  externalization, weakening, deletion, and deferral actions.

- Canonical modular concept covering the developmental pipeline, runtime
  synthesis, energy model, and research roadmap.
- Stable evidence ledger, primary-source bibliography, mathematical notation,
  open-question register, and documentation validator.
- Editable Mermaid sources for the developmental and runtime architectures.
- Decision records establishing Git as canonical and requiring evidence before
  assertion.
- A substrate-aware chapter treating biology as a launchpad rather than a
  ceiling.
- Neuroscience and comparative-biology opportunity maps with concrete rejection
  tests.
- A deduplicated `P-` principle registry that bundles recurring solutions across
  disciplines while preserving domain-specific evidence.
- An adoption matrix, imported-source crosswalk, 19 new scoped evidence claims,
  and primary references for the initial cross-domain literature passes.
- A domain inventory that keeps audited, partial, and queued scientific fields
  visible while their recurring principles are deduplicated.
- A Mermaid source for the evidence-to-principle research workflow.
- A searchable private research edition that live-renders canonical Markdown,
  LaTeX, BibTeX, and Mermaid sources without duplicating the documents.
- A committed production build path and owner-only online publishing policy.

### Fixed

- The private reader now sends only document metadata plus the selected body to
  the browser, and renders oversized files as complete, addressable bounded
  sections. Previously every route hydrated roughly 13 MiB of canonical source
  text and a 1.5 MiB ledger still produced one enormous DOM, which could make
  content appear missing or hang navigation. Cross-document links now request
  the selected document section from the server, deep claim anchors resolve to
  their exact section, and same-section anchors remain local.
- Full-book heading anchors now clear the sticky action bar at desktop widths;
  the previous 28-pixel offset could hide the selected heading.
- Mathematical validation now excludes ephemeral workstation-test directories,
  so concurrent harness cleanup cannot invalidate a documentation scan.
- The new evidence wave now freezes all three source-audit hashes, links every
  C-1506--C-1529 record back to its audit and affected chapter, classifies the
  two composed mechanisms as plausible, and keeps the multiscale remainder,
  vector-field units, and development-runner state dimensionally and
  operationally consistent.
- Mermaid SVG decoration now parses renderer output as HTML-compatible SVG,
  eliminating the XML `<br>` parser failures that could replace diagrams with
  error boxes in the private site.
- Book-internal links no longer retain local preview origins in the exported
  PDF; included chapters use document anchors and supporting research links use
  the canonical private-site URL.
- Printed table headers repeat across page breaks and rows remain intact where
  the PDF renderer paginates long research tables.

## [0.1.0] - 2026-08-05

### Added

- Preserved captures of the starting Google Doc and two Gemini conversations.
- Explicitly classified all imported material as non-authoritative.
