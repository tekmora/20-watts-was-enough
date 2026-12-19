# Candidate 001 cluster-placement development harness

This directory holds the measurement harness and the scheduling arms for the
[pre-registered cluster-placement track](../../candidates/001-adaptive-topology.md#cluster-placement-track).
Candidate 001 is the protocol's stable identifier for adaptive topology.
Arm A0 is the stock kube-scheduler with its default profile. Arms A1 to A4, the
frozen-weights ablation A3f and two development-only A4 ablations are Go programs
in [`arms/`](arms/), which run as out-of-tree schedulers inside the same VM.
Smoke and calibration run A0 only; development blocks run every arm.
Every output carries `NO_RESULT`. The [execution manifest](../manifests/candidate-001.json)
records `scaffold` readiness because smoke requires an Incus VM. Unit tests exercise fake transports and
fake subprocesses; they do not demonstrate that a VM run succeeds.

## Execution boundary

The host runs `vm-run.mjs`: downloads are SHA-256 checked, then copied into one
Incus **virtual machine** per `(n, heterogeneity, development seed)` block.
The frozen image fingerprint, eight vCPUs, 8 GiB memory and 20 GiB disk are in
[`harness.config.json`](harness.config.json). No kubelet or container-based
cluster runs on the host. The host's existing Kubernetes configuration is never
used. Generated cluster certificates stay inside the VM.
The pins include Node's `.tar.gz` archive and the `libjansson4`, `libnftnl11`, `libnftables1` and `nftables` Debian packages from `snapshot.debian.org`.

Inside the VM, KWOK uses its binary runtime and the pinned API server,
controller manager and etcd. `kubectlBinary` is a local pinned path in the
KWOK configuration. The harness starts each scheduler under its own UID,
`c001-s1` through `c001-s4`, with a separate UTS hostname identifying the lease
holder. Partition cells isolate one replica with an nftables output rule
matching its socket UID and dropping its outgoing TCP to the listed ports; the
rule is removed after 20 s. For A0 the isolated replica is the current lease
holder and the only port is the API server's. The overlay arms never read the
A0 lease, so they isolate the first replica, `c001-s1`, and the rule also drops
its outgoing TCP to the arm control ports (agents, aggregator), so each arm
loses the same reachability. An admitted block's VM is deleted after execution,
including on setup or cell failure.
A teardown failure names the retained VM and terminates the run.

`replay.mjs` runs under the pinned Node 26.13.0 inside that VM. It creates nodes
through the API, with at most 32 requests active, and waits for all nodes to be
Ready. KWOK maintains those nodes. The replay uses loopback HTTPS with the VM's
embedded CA and client certificate/key and a monotonic arrival clock. A pod
watch supplies observed binding targets and schedules deletion at observed bind
plus lifetime. Every request has a deadline.
After a server close, the pod watch resumes from its last seen resourceVersion at most 32 times within the cell deadline; HTTP 410 or an ERROR event still faults the cell.

In-flight and per-pod watch caps come from `bounds` in the frozen configuration.

## Development commands

Choose a new output directory for each invocation; existing evidence is refused.
These commands launch VMs and are separate from unit tests:

```bash
node experiments/workstation/candidate-001/vm-run.mjs --profile smoke --out .workingdir/c001-smoke-001
node experiments/workstation/candidate-001/calibrate.mjs --out .workingdir/c001-calibration-001
```

After reviewed arrival rates have been frozen, time one development block at
each configured node count before freezing the number of Williams cycles per
shard:

```bash
node experiments/workstation/candidate-001/vm-run.mjs --profile development --timing-n 100 --out .workingdir/c001-timing-n100
node experiments/workstation/candidate-001/vm-run.mjs --profile development --timing-n 1000 --out .workingdir/c001-timing-n1000
node experiments/workstation/candidate-001/vm-run.mjs --profile development --timing-n 5000 --out .workingdir/c001-timing-n5000
node experiments/workstation/candidate-001/vm-run.mjs --profile development --timing-n 20000 --out .workingdir/c001-timing-n20000
```

Summarise the timing invocations to check whether the bound based on the
slowest run unit at every node count fits the per-invocation wall-time budget:

```bash
node experiments/workstation/candidate-001/shard-merge.mjs timing --out .workingdir/c001-timing.json .workingdir/c001-timing-n100 .workingdir/c001-timing-n1000 .workingdir/c001-timing-n5000 .workingdir/c001-timing-n20000
```

Run one configured shard in a new output directory, preserving the frozen
block order and complete six-block Williams cycles:

```bash
node experiments/workstation/candidate-001/vm-run.mjs --profile development --shard 0 --out .workingdir/c001-development-shard0
```

Merge every shard into a new index that checks invocation identities, retains superseded wholly not-run invocations (an invocation is final when any record file or any `blocks/<ordinal>.json` unit status is not `not_run`, and a block unit and its record must agree), and reports missing unit records as `not_run/shard_incomplete`:

```bash
node experiments/workstation/candidate-001/shard-merge.mjs merge --profile development --out .workingdir/c001-development-merged.json .workingdir/c001-development-shard0 .workingdir/c001-development-shard1 .workingdir/c001-development-shard2 .workingdir/c001-development-shard3
```

`--etcd-storage disk|tmpfs` selects `cluster.etcd_storage` (default `tmpfs`); `disk` is development-only and frozen calibrations refuse it. The guest etcd tmpfs is capped by `bounds.etcd_tmpfs_MiB`; latency excludes durable-storage commit cost at this boundary.

Before each block, the harness reads host CPU pressure some avg10 and MemAvailable. The thresholds come from `bounds.block_start_psi_cpu_some_avg10_max` (30 %) and `bounds.block_start_mem_available_min_GiB` (12 GiB). Admission fails closed when either reading is unavailable, CPU pressure exceeds its maximum, or memory falls below its minimum. Every cell in a refused block records `not_run` with reason `host_contention`; no VM is launched or deleted, and the next block samples again.

Smoke uses seed 101, 100 homogeneous nodes, 25 pods/s and all five scenarios.
Calibration uses A0, one replica, 100 homogeneous nodes, and seeds 101, 202 and
303. Its grid is exactly `25 * 1.5^k <= 550`; 550 is the ceiling, not an extra
grid point. It chooses the largest grid rate whose pending count is at most
10 on all three seeds, with completed, admission-clean, lag-clean cells.
`calibrate.mjs` writes a separate `calibration.json`, bound to the execution
receipt and retained per-cell records. It never changes the source configuration.

The explicit freeze step rechecks that record against all retained calibration
cells and emits a proposed config plus a freeze record:

```bash
node experiments/workstation/candidate-001/freeze.mjs --from .workingdir/c001-calibration-001 --out .workingdir/c001-frozen.config.json
```

The manifest's `prepare` command performs this freeze using an existing calibration directory.

Only the three `lambda_pods_s` entries change: floor of 0.2, 0.5 and 0.9 times
measured mu0. Replacing the source config with that reviewed proposal is a
separate action. The shipped entries remain null. Confirmation is refused;
[`seeds/confirmation.unavailable.json`](seeds/confirmation.unavailable.json)
contains no confirmation seeds or commitment. Development and confirmation
stream phases are disjoint.

`primary.lambda_index` is 1-based: 3 = lambda_3 = floor(0.9 mu0).

The manifest's `analyze` and `validate` commands exit nonzero with
"not implemented in the harness slice" until those CLIs exist.

## Frozen workload and measurement rules

`config.mjs` rejects missing or unknown keys and any change to frozen parameters,
including units and pins; it returns a deeply frozen copy. `trace.mjs` reuses
label-seeded PCG64-DXSM, `stream-seed.mjs` and canonical JSON from the shared
library. Arms are not a trace input. Arrivals lie in `[0, 40)` s. Lifetimes use
an exponential scale of 10 s, conditioned on being below 30 s, and start at the
observed bind. The observation ends at 60 s, including a 20 s drain.

The capacity check uses the selected pod-class mixture against half the
allocatable CPU, memory and pod slots of 100 homogeneous nodes. Its untruncated
10 s lifetime factor is conservative. The homogeneous calibration permits
550 pods/s; the heterogeneous mixture exceeds its CPU bound at 550 and is
refused there. Frozen comparison rates come from calibration and stay identical
at every node count. `planCells` defines the full grid; this CLI exposes calibration, smoke, development shards and development timing blocks.

Audit acceptance uses `ResponseComplete.stageTimestamp`, preserving nanoseconds;
only code 201 accepts pod creates and Bindings. Other Binding responses count
as API rejection. Latencies use accepted create to successful accepted Binding.
The shared percentile function uses nearest rank: sorted value at index
`ceil(p * N) - 1`; empty samples yield null. Kappa divides API rejections by
accepted Bindings and multiplies by 1000.

Metadata audit events do not include Binding targets. The metrics reader joins
them to retained pod-watch targets; missing targets, duplicate accepted Bindings,
or Binding before/missing create are harness faults. Accepted replay creates
missing from the audit stream also fault the cell, including pods never bound. No timestamp is inferred
from the watch for latency measurement. The preserved
[`audit-probe-sample.jsonl`](fixtures/audit-probe-sample.jsonl) supplies the event
shape used by the tests.

Admission emulation replays accepted Bindings in timestamp order, breaking ties
by audit ID. It starts from the node set's allocatable CPU, memory and pod slots;
accepted pod deletes release consumed resources. A Binding exceeding any
remaining resource is an emulated admission rejection, consumes no resources,
and is excluded from successful placements and latency. `g_adm` counts these
rejections per 1000 accepted Bindings. This emulation is needed because the stock
API server accepts over-capacity Bindings and KWOK does not reject them. Any A0
admission rejection makes the cell `harness_fault`. Pending counts created pods
without a successful placement by 60 s, including emulated rejects.

`leaseMetrics` in [`audit-metrics.mjs`](audit-metrics.mjs) retains A0's `leader`
role: lease coverage is the union of renew-to-expiry intervals after first
acquisition, and holder changes count as losses. Missing acquisition is a
harness fault. The other arms use the `per-replica` role; no arm uses the retained
`no-leader` enum value.

`perReplicaLeaseMetrics` counts each replica lease expiry inside the measurement
window as a loss. Its `leaderless_s` is the duration in seconds of the union of
bucket recovery intervals, from expiry until the next lease write or the latest
first post-expiry exclusion recorded by the other replicas live at expiry,
whichever occurs first. Missing rehash evidence extends recovery to the window
end; dropped rehash entries cause `rehash_log_overflow`. The writer check in
`computeMetrics` rejects foreign Binding writers and every write by the agent
service account, including refused writes.

CPU accounting in [`vm-run.mjs`](vm-run.mjs) sums scheduler user/system and child
ticks using VM `CLK_TCK`. A replica supervisor retains reaped-child counters
after scheduler exit; its own CPU time is excluded. The isolated stock leader
may exit after lease loss; its exit is retained and it is not restarted within
the cell. R identifies the initially launched replicas. Unexpected replica exits
fail the cell. `c` divides scheduler CPU-seconds by successful placements; zero
placements gives null `c`.

Energy is **not measured**: the VM shares its host. `c` is a labelled CPU proxy,
never joules. No hardware energy conversion or scientific comparison follows
from these development outputs.

## Bounds and retained evidence

The `planBlocks` and `planRunUnits` functions in [`plan.mjs`](plan.mjs) schedule
full development blocks in cell-major Williams order, with six confirmatory
arms followed by the two development ablations. Calibration and smoke retain
the A0 comparator path. The development profile requires frozen arrival rates;
confirmation planning additionally requires explicitly supplied released seeds.
Confirmation execution remains unavailable in [`vm-run.mjs`](vm-run.mjs).
R48 keeps `bounds.total_wall_s` as a per-invocation bound and selects whole Williams-cycle shards through `run_order.shard_cycles`. Each receipt records the selection and whole-profile plan hash; `blocks/<ordinal>.json` retains block and run-unit wall times, including host-contention refusals.

The config freezes 180 s per cell, 1800 s setup per block, 48 h total wall time,
zero cell retries and one VM-launch retry. Subprocesses use shell-free argv,
checked exits, process-group cleanup, deadlines, and a combined 64 MiB output
cap. Each audit segment has a 4 GiB cap, 1 MiB line cap and two-million-line cap.
Trace generation caps pod count at 100,000. Pod reset uses deletecollection and
waits for zero within 60 s, followed by lease deletion and an audit byte offset.
Scheduler processes from the prior cell have already stopped.

A setup or host-bound failure records each affected cell as `not_run` with its
reason. A cell that exceeds a resource or time bound before it starts records `not_run`;
once started, any failure records `failed`, so a shard that started a cell is never rerunnable.
Other started-cell failures record `failed`; remaining cells in that VM
block become `not_run`, and teardown still runs. No failed cell is silently
retried. A p99 send lag above 100 ms sets `replay_lag` and excludes a calibration
cell from rate selection.

The output directory retains the run execution receipt, source manifest, frozen
config identity, per-cell metrics under the closed
[`output.schema.json`](output.schema.json), traces, replay observations and
compressed derived pod records. Raw audit segments are hashed, parsed and then
deleted; their digest, byte count and starting offset remain. Retained output is
exclusive and never resumed or overwritten by this slice.

Failed and harness-fault cells retain `failure-audit.jsonl.gz` (error
responses, lease writes and the last 2000 audit events) and `guest-logs.json`
(API server and etcd log tails, with any evidence step that failed) when their
bounded evidence steps succeed. Every collected cell retains `leases.jsonl.gz`
with each kube-system lease audit event. The `leaseExcerpt` function in
[`evidence.mjs`](evidence.mjs) faults the cell as `lease_excerpt_cap` above
`bounds.lease_writes_count`. Records retain the compressed excerpt digest and
line count. The `replayLeaseMetrics` function in [`lease-replay.mjs`](lease-replay.mjs)
checks the digest, decompresses within byte and line bounds, and verifies both
lease metrics against the record using the retained replica counters. Per-cell `host_context` is the recorded covariate in the
[preregistration amendment](../../candidates/001-adaptive-topology.md#cluster-placement-track), present in every cell row, including not-run cells.
It records host 1-minute load average, CPU and I/O pressure stall information avg10
(percent of wall time in the last 10 s), and MemAvailable in GiB at cell start and end,
plus the number of guest etcd slow-apply log lines written during the cell,
`etcd_db_bytes` (database bytes) and `etcd_storage` (`disk` or `tmpfs`).
Unavailable readings are null; unstarted cells use a block-start or failure-time
sample and null end readings. This covariate enters no metric or cell eligibility
rule, and is reported without adjustment until the confirmatory analysis is frozen.

## Validation and provenance

```bash
node --test --experimental-test-isolation=none --test-concurrency=1 experiments/workstation/candidate-001/*.test.mjs
```

Tests use Node built-ins and the shared workstation helpers. Schema compilation
uses `lib/ajv.mjs`; that one test reports a skip when installed npm dependencies
are absent. No test launches Incus; one HTTP framing test uses a bounded loopback socket.

CLI details were checked against the SHA-256-pinned KWOK v0.8.0 binary's help and
installed Incus help. The requested `--disable-kube-scheduler` spelling remains
accepted by that KWOK version, with a deprecation notice. Configuration fields
follow the [KWOK API reference](https://kwok.sigs.k8s.io/docs/generated/apis/),
[Kubernetes 1.36 scheduler schema](https://v1-36.docs.kubernetes.io/docs/reference/config-api/kube-scheduler-config.v1/)
and [nftables UID expression reference](https://netfilter.org/projects/nftables/manpage.html).
Downloaded tools retain their upstream licences; the harness does not redistribute
their binaries in Git. Code and documentation were prepared with Codex assistance;
repository review and the dispatching session's gates remain outstanding.
