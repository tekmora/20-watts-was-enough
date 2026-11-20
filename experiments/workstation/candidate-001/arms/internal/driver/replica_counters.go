package driver

import (
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
)

// RehashEntry records one R38 receiver-wall-clock live-set transition.
type RehashEntry struct {
	At   time.Time `json:"at"`   // At is the loop clock used by the audit comparison.
	Live []int     `json:"live"` // Live copies the sorted replica set.
}

// ReplicaCounters snapshots bounded coordination, traffic and call accounting.
// Bind sums every coordinator, including finished and discarded coordinators.
// CallWaitTotal measures receiver-local time spent in the API-call FIFO.
type ReplicaCounters struct {
	RehashLog        []RehashEntry `json:"rehash_log"`         // RehashLog retains at most RehashLogMax entries.
	RehashLogDropped uint64        `json:"rehash_log_dropped"` // RehashLogDropped counts overflow.
	RoleCounters[bind.Counters]
	// PlacedA2 counts successful A2 commit or watch completions.
	PlacedA2 uint64 `json:"placed_a2"`
	// CommitCalls counts dispatched multibind jobs.
	CommitCalls uint64 `json:"commit_calls"`
	// ReportsSent counts upward pending reports.
	ReportsSent uint64 `json:"reports_sent"`
	// ReportsDeferred counts reporter cadence refusals.
	ReportsDeferred uint64 `json:"reports_deferred"`
	// ReportsUndeliverable counts due reports after aggregator closure.
	ReportsUndeliverable uint64 `json:"reports_undeliverable"`
	// PodsUnclassed counts requests absent from the frozen A4 mixture.
	PodsUnclassed uint64 `json:"pods_unclassed"`
	// ViewRefused counts new observed UIDs refused at the view cap.
	ViewRefused uint64 `json:"view_refused"`
	// Bind sums every live or retired coordinator's Binding decisions.
	Bind bind.Counters `json:"bind"`
	// PlacedCreated counts authoritative Created placements.
	PlacedCreated uint64 `json:"placed_created"`
	// PlacedReconciled counts accepted placements resolved by GET or watch.
	PlacedReconciled uint64 `json:"placed_reconciled"`
	// Stopped409 counts authoritative Binding conflicts.
	Stopped409 uint64 `json:"stopped_409"`
	// Dropped counts terminal NotFound or reconciled Gone completions.
	Dropped uint64 `json:"dropped"`
	// Elsewhere counts ambiguous Bindings resolved on another node.
	Elsewhere uint64 `json:"elsewhere"`
	// PendingRetries counts coordinators stopped by the retry schedule.
	PendingRetries uint64 `json:"pending_retries"`
	// PendingDeadline counts coordinators expired at the cell deadline.
	PendingDeadline uint64 `json:"pending_deadline"`
	// PendingBinderError counts terminal internal Binder errors.
	PendingBinderError uint64 `json:"pending_binder_error"`
	// Deleted counts active coordinators cleaned up by deletion.
	Deleted uint64 `json:"deleted"`
	// BoundByOther counts Bound observations during probing, accepting or retrying.
	BoundByOther uint64 `json:"bound_by_other"`
	// OwnershipLost counts active coordinators discarded after a rehash.
	OwnershipLost uint64 `json:"ownership_lost"`
	// OwnershipGained counts unowned records started by a rehash.
	OwnershipGained uint64 `json:"ownership_gained"`
	// ParkedEntries counts transitions to unresolved Binding state.
	ParkedEntries uint64 `json:"parked_entries"`
	// Probes counts sampled two-reservation attempts.
	Probes uint64 `json:"probes"`
	// EnqueuesSent counts emitted Enqueue frames.
	EnqueuesSent uint64 `json:"enqueues_sent"`
	// EnqueuesUndeliverable counts reservations sampled on permanently closed agents.
	EnqueuesUndeliverable uint64 `json:"enqueues_undeliverable"`
	// EnqueuesRefused counts negative Enqueue acknowledgements.
	EnqueuesRefused uint64 `json:"enqueues_refused"`
	// AdmitResultsStale counts acknowledgements without a matching in-flight Enqueue.
	AdmitResultsStale uint64 `json:"admit_results_stale"`
	// OffersReceived counts offers received from configured open agents.
	OffersReceived uint64 `json:"offers_received"`
	// OffersOrphaned counts offers without an active coordinator.
	OffersOrphaned uint64 `json:"offers_orphaned"`
	// AcceptsSent counts emitted Accept frames.
	AcceptsSent uint64 `json:"accepts_sent"`
	// AcceptResultsStale counts acknowledgements without a matching active Accept.
	AcceptResultsStale uint64 `json:"accept_results_stale"`
	// CancelsSent counts emitted Cancel frames.
	CancelsSent uint64 `json:"cancels_sent"`
	// ReleasesSent counts emitted Release frames.
	ReleasesSent uint64 `json:"releases_sent"`
	// MessagesUndeliverable counts non-Enqueue frames addressed to closed agents.
	MessagesUndeliverable uint64 `json:"messages_undeliverable"`
	// Requeues counts scheduled coordinator retries.
	Requeues uint64 `json:"requeues"`
	// BindCalls counts dispatched Binding POST effects.
	BindCalls uint64 `json:"bind_calls"`
	// ReconcileCalls counts dispatched reconcile GET effects.
	ReconcileCalls uint64 `json:"reconcile_calls"`
	// ReconcileErrors counts GET errors treated as Unresolved.
	ReconcileErrors uint64 `json:"reconcile_errors"`
	// CallsWaited counts FIFO calls dispatched after waiting.
	CallsWaited uint64 `json:"calls_waited"`
	// CallQueueMax records the largest FIFO depth.
	CallQueueMax uint64 `json:"call_queue_max"`
	// CallWaitTotal sums receiver-local durations spent in the FIFO.
	CallWaitTotal time.Duration `json:"call_wait_total"`
	// CallsDroppedAtDeadline counts queued calls discarded at the deadline.
	CallsDroppedAtDeadline uint64 `json:"calls_dropped_at_deadline"`
	// CallResultsStale counts unknown tokens or mismatched completion kinds.
	CallResultsStale uint64 `json:"call_results_stale"`
	// PodsTracked is the current number of retained UIDs.
	PodsTracked uint64 `json:"pods_tracked"`
	// PodsTrackedMax records the largest tracked UID count.
	PodsTrackedMax uint64 `json:"pods_tracked_max"`
	// PodsRefused counts new UIDs dropped at MaxPods.
	PodsRefused uint64 `json:"pods_refused"`
	// PodsInvalid counts requests refused by coordinator construction.
	PodsInvalid uint64 `json:"pods_invalid"`
	// EventsHeld counts pod events retained during queued or outstanding calls.
	EventsHeld uint64 `json:"events_held"`
	// InternalErrors counts broken Binder completions.
	InternalErrors uint64 `json:"internal_errors"`
	// NodeChangesIgnored counts observations of the frozen node set.
	NodeChangesIgnored uint64 `json:"node_changes_ignored"`
	// RehashPasses counts changes to the inclusive-expiry live replica set.
	RehashPasses uint64 `json:"rehash_passes"`
}
