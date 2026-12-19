package driver

import (
	"errors"
	"fmt"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/a4"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/owner"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/stream"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/wire"
)

func acceptA4(t *testing.T, r *Replica, reservations []agent.Reservation, now time.Time) []Effect {
	t.Helper()
	o := replicaOffer(reservations[len(reservations)-1], now)
	peer := r.cfg.AgentPeers[o.Reservation.Node%4]
	effects := handle(t, r, frame(t, peer, o.ID, wire.Offer{Offer: o}), now)
	check(t, len(effects) == len(reservations), "offer action count: %v", effects)
	_, accepted := decoded[wire.Accept](t, effects[0])
	check(t, accepted.OfferID == o.ID, "accept identity")
	for _, effect := range effects[1:] {
		decoded[wire.Cancel](t, effect)
	}
	return handle(t, r, frame(t, peer, o.ID, wire.AcceptResult{OfferID: o.ID, Accepted: true}), now)
}
func bindingA4(t *testing.T, r *Replica, uid string, now time.Time) BindCall {
	t.Helper()
	reservations := reservationsFrom(t, handle(t, r, pendingPod(uid), now))
	effects := acceptA4(t, r, reservations, now)
	check(t, len(effects) == 1, "A4 binding effects: %v", effects)
	call, ok := effects[0].(BindCall)
	check(t, ok && call.Node == r.cfg.NodeNames[reservations[len(reservations)-1].Node], "A4 binding route: %v", effects)
	return call
}
func parkA4(t *testing.T, r *Replica, uid string) {
	t.Helper()
	call := bindingA4(t, r, uid, epoch())
	effects := handle(t, r, BindDone{Token: call.Token, Outcome: bind.Outcome{Class: bind.Timeout}}, epoch())
	check(t, len(effects) == 1, "A4 reconcile request")
	reconcile, ok := effects[0].(ReconcileCall)
	check(t, ok, "A4 reconcile effect: %v", effects)
	check(t, len(handle(t, r, ReconcileDone{Token: reconcile.Token, Result: bind.Unresolved}, epoch())) == 0, "A4 park release")
}
func TestReplicaA4SelectionAssumption(t *testing.T) {
	cfg := rankedConfig(ArmA4)
	r := testReplica(t, cfg)
	reservations := reservationsFrom(t, handle(t, r, pendingPod("pod"), epoch()))
	want, err := a4.Candidates(stream.New("replica-test"), newReplicaView(cfg.Nodes, cfg.MaxPods), resources(1), cfg.Cp, cfg.Np, 3)
	check(t, err == nil && len(reservations) == len(want), "A4 reference: %v", err)
	for i, reservation := range reservations {
		check(t, reservation.Node == want[i] && reservation.ID == fmt.Sprintf("pod/0/1/%d", i), "A4 ranked enqueue: %v", reservation)
	}
	chosen := reservations[len(reservations)-1].Node
	check(t, r.view.Allocated(chosen) == (res.Resources{}), "assumed before Accept")
	call := acceptA4(t, r, reservations, epoch())[0].(BindCall)
	check(t, r.view.Allocated(chosen) == resources(1), "accepted offer missing assumption")
	handle(t, r, BindDone{Token: call.Token, Outcome: bind.Outcome{Class: bind.Created}}, epoch())
	check(t, r.view.Allocated(chosen) == resources(1) && r.Counters().PlacedCreated == 1, "A4 success lost assumption")
	e := pendingPod("pod")
	e.Kind, e.Node = PodBound, chosen
	handle(t, r, e, epoch())
	check(t, r.view.Allocated(chosen) == resources(1), "A4 watch double counted assumption")
	handle(t, r, PodChange{Kind: PodDeleted, Ref: e.Ref}, epoch())
	check(t, r.view.Allocated(chosen) == (res.Resources{}), "A4 Deleted retained allocation")
}
func TestReplicaA4TerminalAssumption(t *testing.T) {
	for _, class := range []bind.Class{bind.Rejected, bind.NotFound, bind.Conflict} {
		t.Run(fmt.Sprint(class), func(t *testing.T) {
			r := testReplica(t, rankedConfig(ArmA4))
			call := bindingA4(t, r, "pod", epoch())
			node := nodeIndex(r, call.Node)
			assertRelease(t, handle(t, r, BindDone{Token: call.Token, Outcome: bind.Outcome{Class: class, Code: 500}}, epoch()), "binding_completion")
			check(t, r.view.Allocated(node) == (res.Resources{}), "A4 failure retained assumption")
		})
	}
}
func TestReplicaA4VariantsIdentical(t *testing.T) {
	var reference [][]Effect
	for _, arm := range []Arm{ArmA4, ArmA4NoCtx, ArmA4NoGate} {
		r := testReplica(t, rankedConfig(arm))
		effects := handle(t, r, pendingPod("pod"), epoch())
		reservations := reservationsFrom(t, effects)
		o := replicaOffer(reservations[0], epoch())
		peer := r.cfg.AgentPeers[o.Reservation.Node%4]
		sequence := [][]Effect{effects}
		sequence = append(sequence, handle(t, r, frame(t, peer, o.ID, wire.Offer{Offer: o}), epoch()))
		sequence = append(sequence, handle(t, r, frame(t, peer, o.ID, wire.AcceptResult{OfferID: o.ID, Accepted: true}), epoch()))
		sequence = append(sequence, handle(t, r, BindDone{Token: 1, Outcome: bind.Outcome{Class: bind.Created}}, epoch()))
		sequence = append(sequence, handle(t, r, Timer{}, epoch().Add(time.Second)))
		sequence = append(sequence, handle(t, r, Timer{}, epoch().Add(2*time.Second)))
		if reference == nil {
			reference = sequence
		} else {
			check(t, reflect.DeepEqual(reference, sequence), "variant %d effects differ", arm)
		}
	}
}
func TestReplicaRankedEmptyCandidates(t *testing.T) {
	for _, arm := range []Arm{ArmA2, ArmA4} {
		t.Run(fmt.Sprint(arm), func(t *testing.T) {
			cfg := rankedConfig(arm)
			for i := range cfg.Nodes {
				cfg.Nodes[i].Allocatable = res.Resources{}
			}
			r := testReplica(t, cfg)
			effects := handle(t, r, pendingPod("pod"), epoch())
			if arm == ArmA2 {
				c := commitFrom(t, effects)
				check(t, len(c.Ranked) == 0, "nonempty candidates")
				fake := &commitExecutor{}
				done := fake.execute(c)
				check(t, done.Err == nil && len(fake.admitted) == 0, "empty sample called API")
				handle(t, r, done, epoch())
			} else {
				check(t, len(effects) == 0 && r.Counters().Probes == 1, "A4 empty did not use NoCandidates")
			}
			check(t, r.Counters().Requeues == 1 && r.Wake().Equal(epoch().Add(100*time.Millisecond)), "empty sample retry")
		})
	}
}
func TestReplicaRankedDeterminismRehash(t *testing.T) {
	for _, arm := range []Arm{ArmA2, ArmA4} {
		t.Run(fmt.Sprint(arm), func(t *testing.T) {
			a, err := NewReplica(rankedConfig(arm))
			check(t, err == nil, "first: %v", err)
			b, err := NewReplica(rankedConfig(arm))
			check(t, err == nil, "second: %v", err)
			for _, event := range deterministicEvents(t) {
				x, y := handle(t, a, event.event, event.at), handle(t, b, event.event, event.at)
				check(t, reflect.DeepEqual(x, y), "arm %d effects differ at %v", arm, event)
				check(t, reflect.DeepEqual(a.Counters(), b.Counters()) && a.Wake().Equal(b.Wake()), "deterministic state differs")
			}
			check(t, a.Counters().PodsTrackedMax == 60 && a.Counters().RehashPasses >= 2, "determinism fixture incomplete")
		})
	}
}
func TestReplicaA4BinderErrorRehash(t *testing.T) {
	r := testReplica(t, rankedConfig(ArmA4))
	uid := ownershipUID(t, 0)
	call := bindingA4(t, r, uid, epoch())
	assertRelease(t, handle(t, r, BindDone{Token: call.Token, Err: errors.New("broken Binder")}, epoch()), "binder_error")
	index, ok := owner.Owner(uid, []int{0, 1})
	check(t, ok && index == 0, "ownership precondition")
	check(t, len(handle(t, r, twoLeases(), epoch())) == 0, "A4 Binder error restarted on rehash")
	check(t, r.Counters().Probes == 1 && r.Counters().PendingBinderError == 1, "A4 binder error counts")
}
func TestReplicaA4ClassEquality(t *testing.T) {
	cfg := rankedConfig(ArmA4)
	cfg.Classes = []res.Resources{resources(2)}
	r := testReplica(t, cfg)
	check(t, len(handle(t, r, pendingPod("small"), epoch())) == 0, "Fits accepted as equality")
	check(t, r.Counters().PodsUnclassed == 1 && r.Counters().PodsTracked == 0, "unclassed tracking")
	e := pendingPod("exact")
	e.Req = resources(2)
	reservations := reservationsFrom(t, handle(t, r, e, epoch()))
	check(t, len(reservations) == 3 && r.pods["exact"].class == 0, "exact match refused")
	check(t, slices.Equal(r.cfg.Classes, cfg.Classes), "class copy changed")
}
