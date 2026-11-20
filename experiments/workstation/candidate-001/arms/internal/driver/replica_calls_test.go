package driver

import (
	"errors"
	"fmt"
	"reflect"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
)

func beginBinding(t *testing.T, r *Replica, uid string, at time.Time) []Effect {
	t.Helper()
	reservations := reservationsFrom(t, handle(t, r, pendingPod(uid), at))
	check(t, len(reservations) == 2, "probe pair missing")
	return selectReservation(t, r, reservations, at)
}
func TestReplicaCallCapFIFO(t *testing.T) {
	cfg := replicaConfig(ArmA1)
	cfg.MaxCalls = 1
	r := testReplica(t, cfg)
	first := startBind(t, r, "first", epoch())
	check(t, first.Token == 1, "first token: %d", first.Token)
	check(t, len(beginBinding(t, r, "second", epoch().Add(time.Millisecond))) == 0, "call cap exceeded")
	check(t, len(beginBinding(t, r, "third", epoch().Add(2*time.Millisecond))) == 0, "second queued call escaped")
	effects := handle(t, r, BindDone{Token: first.Token, Outcome: bind.Outcome{Class: bind.Created}}, epoch().Add(10*time.Millisecond))
	check(t, len(effects) == 1, "FIFO dispatch: %v", effects)
	second := effects[0].(BindCall)
	check(t, second.Ref.UID == "second" && second.Token == 2, "FIFO order: %v", second)
	c := r.Counters()
	check(t, c.CallQueueMax == 2 && c.CallsWaited == 1 && c.CallWaitTotal == 9*time.Millisecond, "queue counts: %v", c)
	effects = handle(t, r, BindDone{Token: second.Token, Outcome: bind.Outcome{Class: bind.Created}}, epoch().Add(20*time.Millisecond))
	third := effects[0].(BindCall)
	check(t, third.Ref.UID == "third" && third.Token == 3, "third FIFO order: %v", third)
	check(t, r.Counters().CallWaitTotal == 27*time.Millisecond && r.Counters().CallsWaited == 2, "total FIFO wait")
}
func TestReplicaOneQueuedCall(t *testing.T) {
	cfg := replicaConfig(ArmA1)
	cfg.MaxCalls = 1
	r := testReplica(t, cfg)
	first := startBind(t, r, "first", epoch())
	check(t, len(beginBinding(t, r, "second", epoch())) == 0, "call cap exceeded")
	effects := handle(t, r, BindDone{Token: first.Token, Outcome: bind.Outcome{Class: bind.Conflict}}, epoch().Add(25*time.Millisecond))
	check(t, len(effects) == 2 && effects[1].(BindCall).Ref.UID == "second", "queued call not dispatched")
	c := r.Counters()
	check(t, c.CallQueueMax == 1 && c.CallsWaited == 1 && c.CallWaitTotal == 25*time.Millisecond, "queued-call accounting")
}
func TestReplicaHeldBound(t *testing.T) {
	r := testReplica(t, replicaConfig(ArmA1))
	call := startBind(t, r, "pod", epoch())
	event := PodChange{Kind: PodBound, Ref: call.Ref, Node: nodeIndex(r, call.Node)}
	check(t, len(handle(t, r, event, epoch())) == 0, "Bound applied before BindDone")
	check(t, r.Counters().PodsTracked == 1 && r.Counters().EventsHeld == 1 && r.Counters().BoundByOther == 0, "Bound was not held")
	effects := handle(t, r, BindDone{Token: call.Token, Outcome: bind.Outcome{Class: bind.Created}}, epoch())
	check(t, len(effects) == 0 && r.Counters().PodsTracked == 0 && r.Counters().PlacedCreated == 1, "held Bound not settled")
	check(t, r.Counters().Bind.Accepted == 1, "completion lost to watch")
}
func TestReplicaPlacedTombstone(t *testing.T) {
	r := testReplica(t, replicaConfig(ArmA1))
	call := startBind(t, r, "pod", epoch())
	handle(t, r, BindDone{Token: call.Token, Outcome: bind.Outcome{Class: bind.Created}}, epoch())
	check(t, r.Counters().PodsTracked == 1, "Placed must remain tracked")
	check(t, len(handle(t, r, pendingPod("pod"), epoch().Add(time.Second))) == 0, "stale Pending restarted Placed pod")
	check(t, r.Counters().Probes == 1 && r.Counters().Bind.Accepted == 1, "tombstone lost placement")
	handle(t, r, PodChange{Kind: PodDeleted, Ref: call.Ref}, epoch().Add(time.Second))
	check(t, r.Counters().PodsTracked == 0, "Deleted retained tombstone")
}
func TestReplicaHeldKindsAndQueued(t *testing.T) {
	cfg := replicaConfig(ArmA1)
	cfg.MaxCalls = 1
	r := testReplica(t, cfg)
	first := startBind(t, r, "first", epoch())
	beginBinding(t, r, "second", epoch())
	handle(t, r, pendingPod("second"), epoch())
	handle(t, r, PodChange{Kind: PodBound, Ref: pendingPod("second").Ref, Node: 1}, epoch())
	handle(t, r, PodChange{Kind: PodDeleted, Ref: pendingPod("second").Ref}, epoch())
	check(t, r.Counters().EventsHeld == 3 && r.Counters().PodsTracked == 2, "queued events not held")
	effects := handle(t, r, BindDone{Token: first.Token, Outcome: bind.Outcome{Class: bind.Created}}, epoch())
	second := effects[0].(BindCall)
	check(t, r.Counters().PodsTracked == 2, "queue dispatch settled before done")
	handle(t, r, BindDone{Token: second.Token, Outcome: bind.Outcome{Class: bind.Created}}, epoch())
	check(t, r.Counters().PodsTracked == 1 && r.Counters().Probes == 2, "held kinds settlement")
}
func TestReplicaStaleAndInvalidCompletions(t *testing.T) {
	r := testReplica(t, replicaConfig(ArmA1))
	handle(t, r, BindDone{Token: 999}, epoch())
	handle(t, r, ReconcileDone{Token: 999}, epoch())
	call := startBind(t, r, "pod", epoch())
	handle(t, r, ReconcileDone{Token: call.Token}, epoch())
	handle(t, r, BindDone{Token: call.Token, Outcome: bind.Outcome{Class: bind.Rejected, Code: 201}}, epoch())
	c := r.Counters()
	check(t, c.CallResultsStale == 3 && c.ProtocolFaults["bind_outcome_invalid"] == 1 && c.ParkedEntries == 1, "invalid completions: %v", c)
	handle(t, r, PodChange{Kind: PodBound, Ref: call.Ref, Node: nodeIndex(r, call.Node)}, epoch())
	check(t, r.Counters().PlacedReconciled == 1 && r.Counters().Bind.Accepted == 1, "invalid outcome did not park coordinator")
}
func TestExistingRolesRefuseCallDone(t *testing.T) {
	for _, role := range []Role{testAgent(t), testAggregator(t)} {
		for _, ev := range []Event{BindDone{}, ReconcileDone{Err: errors.New("unused")}, CommitDone{}} {
			effects, err := role.Handle(ev, epoch())
			check(t, err != nil && len(effects) == 0, "role %T accepted %T", role, ev)
		}
	}
}

func TestReplicaReconcileResults(t *testing.T) {
	for _, result := range []bind.ReconcileResult{bind.BoundHere, bind.BoundElsewhere, bind.Unbound, bind.Gone, bind.Unresolved} {
		t.Run(fmt.Sprint(result), func(t *testing.T) {
			r := testReplica(t, replicaConfig(ArmA1))
			call, node := timeoutBind(t, r, "pod")
			effects := handle(t, r, ReconcileDone{Token: call.Token, Result: result}, epoch())
			c := r.Counters()
			check(t, (c.PlacedReconciled == 1) == (result == bind.BoundHere), "placed count")
			check(t, (c.Elsewhere == 1) == (result == bind.BoundElsewhere), "elsewhere count")
			check(t, (c.Dropped == 1) == (result == bind.Gone), "gone count")
			check(t, (c.Requeues == 1) == (result == bind.Unbound), "unbound retry count")
			check(t, (c.ParkedEntries == 1) == (result == bind.Unresolved), "parked count")
			if result != bind.BoundHere && result != bind.Unresolved {
				assertRelease(t, effects, "binding_completion")
			}
			check(t, node >= 0 && c.ReconcileCalls == 1, "reconcile accounting")
		})
	}
}

func TestReplicaUntrackedAndHeldInvalidBound(t *testing.T) {
	r := testReplica(t, replicaConfig(ArmA1))
	before := r.Counters()
	handle(t, r, PodChange{Kind: PodBound, Ref: pendingPod("unknown").Ref, Node: -1}, epoch())
	handle(t, r, PodChange{Kind: PodDeleted, Ref: pendingPod("unknown").Ref}, epoch())
	check(t, reflect.DeepEqual(before, r.Counters()), "untracked observations changed counters")
	call := startBind(t, r, "tracked", epoch())
	handle(t, r, PodChange{Kind: PodBound, Ref: call.Ref, Node: -1}, epoch())
	check(t, r.Counters().EventsHeld == 1 && r.Counters().ProtocolFaults["pod_node_range"] == 0, "invalid Bound bypassed holding")
	handle(t, r, BindDone{Token: call.Token, Outcome: bind.Outcome{Class: bind.Created}}, epoch())
	check(t, r.Counters().ProtocolFaults["pod_node_range"] == 1 && r.Counters().Bind.Accepted == 1, "held invalid Bound did not settle")
}
