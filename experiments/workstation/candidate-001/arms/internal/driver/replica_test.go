package driver

import (
	"errors"
	"fmt"
	"reflect"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/owner"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/sample"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/stream"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/weights"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/wire"
)

func replicaConfig(arm Arm) ReplicaConfig {
	c := ReplicaConfig{Arm: arm, Replicas: 2, MaxPods: 100, MaxCalls: 2, RehashLogMax: 64, Random: stream.New("replica-test"),
		AgentPeers: [4]Peer{10, 11, 12, 13}, CellStart: epoch(), CellDeadline: epoch().Add(time.Hour)}
	for i := 0; i < 8; i++ {
		c.Nodes = append(c.Nodes, agent.Node{Index: i, Allocatable: resources(10)})
		c.NodeNames = append(c.NodeNames, fmt.Sprintf("node-%d", i))
	}
	if arm != ArmA1 {
		c.Weights = weightParams()
	}
	return c
}
func weightParams() weights.Params {
	return weights.Params{Eta: .2, Rho: .1, WindowS: 10, W0: .5, ThetaW: .3, WarmupS: 1}
}
func testReplica(t *testing.T, cfg ReplicaConfig) *Replica {
	t.Helper()
	r, err := NewReplica(cfg)
	check(t, err == nil, "new replica: %v", err)
	handle(t, r, Leases{Leases: []owner.Lease{{Replica: cfg.Index, RenewTime: cfg.CellStart, Duration: 2 * time.Hour}}}, cfg.CellStart)
	return r
}
func pendingPod(uid string) PodChange {
	return PodChange{Kind: PodPending, Ref: bind.PodRef{UID: uid, Namespace: "cell", Name: uid}, Req: resources(1)}
}
func reservationsFrom(t *testing.T, effects []Effect) []agent.Reservation {
	t.Helper()
	result := make([]agent.Reservation, len(effects))
	for i, effect := range effects {
		s, msg := decoded[wire.Enqueue](t, effect)
		check(t, s.Envelope.ID == msg.Reservation.ID && s.Peer == Peer(10+msg.Reservation.Node%4), "enqueue route: %v", s)
		result[i] = msg.Reservation
	}
	return result
}
func replicaOffer(reservation agent.Reservation, now time.Time) agent.Offer {
	return agent.Offer{ID: reservation.ID + "/offer/1", Reservation: reservation, Expires: now.Add(2 * time.Second)}
}
func selectReservation(t *testing.T, r *Replica, reservations []agent.Reservation, at time.Time) []Effect {
	t.Helper()
	o := replicaOffer(reservations[0], at)
	peer := r.cfg.AgentPeers[o.Reservation.Node%4]
	effects := handle(t, r, frame(t, peer, o.ID, wire.Offer{Offer: o}), at)
	check(t, len(effects) == 2, "select effects: %v", effects)
	s, accept := decoded[wire.Accept](t, effects[0])
	check(t, s.Peer == peer && accept.OfferID == o.ID && s.Envelope.ID == o.ID, "accept: %v", effects)
	_, cancel := decoded[wire.Cancel](t, effects[1])
	check(t, cancel.ID == reservations[1].ID, "loser cancel: %v", cancel)
	return handle(t, r, frame(t, peer, o.ID, wire.AcceptResult{OfferID: o.ID, Accepted: true}), at)
}
func startBind(t *testing.T, r *Replica, uid string, at time.Time) BindCall {
	t.Helper()
	reservations := reservationsFrom(t, handle(t, r, pendingPod(uid), at))
	effects := selectReservation(t, r, reservations, at)
	check(t, len(effects) == 1, "Binding effects: %v", effects)
	call, ok := effects[0].(BindCall)
	check(t, ok && call.Node == r.cfg.NodeNames[reservations[0].Node] && call.Ref == pendingPod(uid).Ref, "Binding route: %v", effects)
	return call
}
func weightSnapshot(t *testing.T, r *Replica) []float64 {
	t.Helper()
	w, err := r.Weights()
	check(t, err == nil, "weights: %v", err)
	return w
}
func assertRelease(t *testing.T, effects []Effect, reason string) {
	t.Helper()
	check(t, len(effects) == 1, "release effects: %v", effects)
	s, release := decoded[wire.Release](t, effects[0])
	check(t, release.Reason == reason && s.Envelope.ID == release.ID, "release: %v", release)
}
func TestReplicaSamples(t *testing.T) {
	for _, arm := range []Arm{ArmA1, ArmA3, ArmA3f} {
		t.Run(fmt.Sprint(arm), func(t *testing.T) {
			cfg := replicaConfig(arm)
			cfg.Index = 1
			r := testReplica(t, cfg)
			got := reservationsFrom(t, handle(t, r, pendingPod("pod"), epoch()))
			var want []int
			var err error
			if arm == ArmA1 {
				want, err = sample.Uniform(stream.New("replica-test"), 8, 2)
			} else {
				table, tableErr := weights.New(8, cfg.Weights, arm == ArmA3f)
				check(t, tableErr == nil, "reference weights: %v", tableErr)
				want, err = table.Sample(stream.New("replica-test"), 2)
			}
			check(t, err == nil && len(got) == 2, "sample: %v %v", got, err)
			for i, reservation := range got {
				check(t, reservation.ID == fmt.Sprintf("pod/1/1/%d", i) && reservation.Node == want[i], "reservation: %v", reservation)
				check(t, reservation.Deadline.Equal(cfg.CellDeadline) && reservation.Owner == 1, "reservation contract")
			}
		})
	}
}
func TestReplicaUnownedTracked(t *testing.T) {
	r, err := NewReplica(replicaConfig(ArmA1))
	check(t, err == nil, "new: %v", err)
	check(t, len(handle(t, r, pendingPod("unowned"), epoch())) == 0, "unowned probed")
	check(t, r.Counters().PodsTracked == 1 && r.Counters().Probes == 0, "unowned tracking")
}
func TestReplicaCreatedWeights(t *testing.T) {
	for _, arm := range []Arm{ArmA1, ArmA3, ArmA3f} {
		t.Run(fmt.Sprint(arm), func(t *testing.T) {
			r := testReplica(t, replicaConfig(arm))
			at := epoch()
			if arm == ArmA3f {
				at = at.Add(time.Second)
			}
			call := startBind(t, r, "pod", at)
			before := weightSnapshot(t, r)
			effects := handle(t, r, BindDone{Token: call.Token, Outcome: bind.Outcome{Class: bind.Created}}, at)
			c := r.Counters()
			check(t, len(effects) == 0 && c.PlacedCreated == 1 && c.Bind.Accepted == 1 && c.ReleasesSent == 0, "Created: %v", c)
			after := weightSnapshot(t, r)
			if arm == ArmA3 {
				check(t, after[nodeIndex(r, call.Node)] > before[nodeIndex(r, call.Node)], "Created did not reinforce")
			} else {
				check(t, reflect.DeepEqual(before, after), "A1/frozen changed weights")
			}
			check(t, arm != ArmA1 || after == nil, "A1 weights non-nil")
		})
	}
}
func nodeIndex(r *Replica, name string) int {
	for i, node := range r.cfg.NodeNames {
		if node == name {
			return i
		}
	}
	return -1
}
func TestReplicaAuthoritativeOutcomes(t *testing.T) {
	for _, class := range []bind.Class{bind.Conflict, bind.NotFound, bind.Rejected} {
		t.Run(fmt.Sprint(class), func(t *testing.T) {
			r := testReplica(t, replicaConfig(ArmA1))
			call := startBind(t, r, "pod", epoch())
			effects := handle(t, r, BindDone{Token: call.Token, Outcome: bind.Outcome{Class: class, Code: 500}}, epoch())
			assertRelease(t, effects, "binding_completion")
			c := r.Counters()
			check(t, c.Bind.APIRejected == 1 && c.Bind.Accepted == 0, "API rejection: %v", c)
			check(t, (c.Stopped409 == 1) == (class == bind.Conflict), "409 count")
			check(t, (c.Dropped == 1) == (class == bind.NotFound), "404 count")
			check(t, (c.Requeues == 1) == (class == bind.Rejected), "rejected retry count")
		})
	}
}
func timeoutBind(t *testing.T, r *Replica, uid string) (ReconcileCall, int) {
	t.Helper()
	call := startBind(t, r, uid, epoch())
	effects := handle(t, r, BindDone{Token: call.Token, Outcome: bind.Outcome{Class: bind.Timeout}}, epoch())
	check(t, len(effects) == 1, "timeout effects: %v", effects)
	reconcile, ok := effects[0].(ReconcileCall)
	check(t, ok && reconcile.Token > call.Token && reconcile.Node == call.Node && reconcile.Ref == call.Ref, "reconcile route: %v", effects)
	return reconcile, nodeIndex(r, call.Node)
}
func TestReplicaReconcileReinforcement(t *testing.T) {
	r := testReplica(t, replicaConfig(ArmA3))
	call, node := timeoutBind(t, r, "pod")
	before := weightSnapshot(t, r)
	effects := handle(t, r, ReconcileDone{Token: call.Token, Result: bind.BoundHere}, epoch())
	check(t, len(effects) == 0 && r.Counters().PlacedReconciled == 1 && r.Counters().Bind.Accepted == 1, "reconciled placement: %v", r.Counters())
	check(t, weightSnapshot(t, r)[node] > before[node], "reconciled placement did not reinforce")
}
func parkReplica(t *testing.T, r *Replica) int {
	t.Helper()
	call, node := timeoutBind(t, r, "pod")
	effects := handle(t, r, ReconcileDone{Token: call.Token, Result: bind.BoundHere, Err: errors.New("GET failed")}, epoch())
	check(t, len(effects) == 0 && r.Counters().ParkedEntries == 1 && r.Counters().ReconcileErrors == 1, "GET error did not park")
	check(t, r.Counters().Bind.AmbiguousParked == 1, "parked Binding count")
	return node
}
func TestReplicaParkedWatch(t *testing.T) {
	for _, name := range []string{"here", "elsewhere", "pending", "deleted"} {
		t.Run(name, func(t *testing.T) { testParkedWatch(t, name) })
	}
}
func testParkedWatch(t *testing.T, name string) {
	t.Helper()
	r := testReplica(t, replicaConfig(ArmA3))
	node := parkReplica(t, r)
	before := weightSnapshot(t, r)
	event := PodChange{Kind: PodBound, Ref: pendingPod("pod").Ref, Node: node}
	switch name {
	case "elsewhere":
		event.Node = (node + 1) % 8
	case "pending":
		event = pendingPod("pod")
	case "deleted":
		event.Kind = PodDeleted
	}
	effects := handle(t, r, event, epoch())
	c := r.Counters()
	if name == "here" {
		check(t, c.PlacedReconciled == 1 && c.Bind.Accepted == 1 && len(effects) == 0, "parked bound: %v", c)
		check(t, weightSnapshot(t, r)[node] > before[node], "watch placement did not reinforce")
		return
	}
	reason := "binding_completion"
	if name == "deleted" {
		reason = "pod_deleted"
	}
	assertRelease(t, effects, reason)
	check(t, (c.Elsewhere == 1) == (name == "elsewhere"), "elsewhere count")
	check(t, (c.Bind.AmbiguousUnbound == 1 && c.Requeues == 1) == (name == "pending"), "unbound retry")
	check(t, (c.Deleted == 1) == (name == "deleted"), "deleted count")
}
func TestReplicaBinderErrorFinishes(t *testing.T) {
	r := testReplica(t, replicaConfig(ArmA1))
	uid := ownershipUID(t, 0)
	call := startBind(t, r, uid, epoch())
	effects := handle(t, r, BindDone{Token: call.Token, Err: errors.New("broken Binder")}, epoch())
	assertRelease(t, effects, "binder_error")
	check(t, len(handle(t, r, Timer{}, epoch().Add(time.Second))) == 0, "Binder error retried")
	check(t, len(handle(t, r, pendingPod(uid), epoch().Add(time.Second))) == 0, "Binder error restarted")
	index, ok := owner.Owner(uid, []int{0, 1})
	check(t, ok && index == 0, "ownership precondition")
	check(t, len(handle(t, r, twoLeases(), epoch().Add(time.Second))) == 0, "Binder error restarted on rehash")
	c := r.Counters()
	check(t, c.PendingBinderError == 1 && c.InternalErrors == 1 && c.Probes == 1 && c.Bind == (bind.Counters{}), "Binder error counts: %v", c)
}
func refuseReservations(t *testing.T, r *Replica, reservations []agent.Reservation, at time.Time) {
	t.Helper()
	for _, reservation := range reservations {
		peer := r.cfg.AgentPeers[reservation.Node%4]
		check(t, len(handle(t, r, frame(t, peer, reservation.ID, wire.AdmitResult{}), at)) == 0, "refusal emitted a message")
	}
}
func TestReplicaRetriesExhausted(t *testing.T) {
	r := testReplica(t, replicaConfig(ArmA1))
	at := epoch()
	reservations := reservationsFrom(t, handle(t, r, pendingPod("pod"), at))
	for attempt := 1; attempt <= 10; attempt++ {
		refuseReservations(t, r, reservations, at)
		if attempt == 10 {
			break
		}
		next := r.Wake()
		if attempt == 1 {
			check(t, next.Equal(at.Add(100*time.Millisecond)), "first retry wake: %v", next)
		}
		check(t, len(handle(t, r, Timer{}, next.Add(-time.Nanosecond))) == 0, "early retry")
		at = next
		reservations = reservationsFrom(t, handle(t, r, Timer{}, at))
		check(t, len(reservations) == 2 && reservations[0].ID == fmt.Sprintf("pod/0/%d/0", attempt+1), "retry IDs: %v", reservations)
	}
	c := r.Counters()
	check(t, c.PendingRetries == 1 && c.Probes == 10 && c.EnqueuesRefused == 20 && c.Requeues == 9, "exhaustion counts: %v", c)
}

func TestReplicaWeightedAdvanceBeforeProbe(t *testing.T) {
	cfg := replicaConfig(ArmA3)
	r := testReplica(t, cfg)
	at := epoch().Add(10 * time.Second)
	got := reservationsFrom(t, handle(t, r, pendingPod("pod"), at))
	table, err := weights.New(8, cfg.Weights, false)
	check(t, err == nil, "reference weights: %v", err)
	err = table.Advance(10)
	check(t, err == nil, "reference advance: %v", err)
	want, err := table.Sample(stream.New("replica-test"), 2)
	check(t, err == nil && got[0].Node == want[0] && got[1].Node == want[1], "advanced weighted sample")
	check(t, weightSnapshot(t, r)[0] == cfg.Weights.W0*(1-cfg.Weights.Rho), "weights did not advance before sampling")
}

func TestReplicaIdentityStorageBounds(t *testing.T) {
	for _, field := range []string{"MaxPods", "Replicas"} {
		for _, value := range []int{sample.MaxNodes, sample.MaxNodes + 1} {
			t.Run(fmt.Sprintf("%s/%d", field, value), func(t *testing.T) {
				cfg := replicaConfig(ArmA1)
				if field == "MaxPods" {
					cfg.MaxPods = value
				} else {
					cfg.Replicas = value
				}
				_, err := NewReplica(cfg)
				if (err != nil) != (value > sample.MaxNodes) {
					t.Fatalf("%s=%d: %v", field, value, err)
				}
			})
		}
	}
}

func TestReplicaRehashLogBounds(t *testing.T) {
	for _, tc := range []struct {
		max   int
		valid bool
	}{{0, false}, {1, true}, {4096, true}, {4097, false}} {
		t.Run(fmt.Sprint(tc.max), func(t *testing.T) {
			cfg := replicaConfig(ArmA1)
			cfg.RehashLogMax = tc.max
			r, err := NewReplica(cfg)
			if !tc.valid {
				check(t, err != nil && r == nil, "rehash bound %d accepted", tc.max)
				return
			}
			check(t, err == nil, "rehash bound %d refused: %v", tc.max, err)
			check(t, cap(r.counts.RehashLog) == tc.max, "rehash allocation: %d", cap(r.counts.RehashLog))
		})
	}
}
