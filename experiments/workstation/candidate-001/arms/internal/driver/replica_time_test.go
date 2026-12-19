package driver

import (
	"fmt"
	"reflect"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/owner"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/wire"
)

func TestReplicaCellStartAndCap(t *testing.T) {
	cfg := replicaConfig(ArmA1)
	cfg.MaxPods = 1
	r, err := NewReplica(cfg)
	check(t, err == nil, "new: %v", err)
	early := epoch().Add(-time.Second)
	handle(t, r, Leases{Leases: []owner.Lease{{Replica: 0, RenewTime: early, Duration: time.Hour}}}, early)
	check(t, len(handle(t, r, pendingPod("pod"), early)) == 0, "probe before cell start")
	check(t, r.Wake().Equal(cfg.CellStart), "cell-start wake: %v", r.Wake())
	handle(t, r, pendingPod("refused"), early)
	check(t, r.Counters().PodsRefused == 1 && r.Counters().PodsTrackedMax == 1, "cap counters")
	check(t, len(handle(t, r, Timer{}, cfg.CellStart)) == 2 && r.Counters().Probes == 1, "cell start did not probe")
}
func ownershipUID(t *testing.T, index int) string {
	t.Helper()
	for i := 0; i < 1000; i++ {
		uid := fmt.Sprintf("pod-%d", i)
		got, ok := owner.Owner(uid, []int{0, 1})
		if ok && got == index {
			return uid
		}
	}
	t.Fatal("no ownership fixture in 1000 UIDs")
	return ""
}
func twoLeases() Leases {
	return Leases{Leases: []owner.Lease{
		{Replica: 0, RenewTime: epoch(), Duration: time.Hour},
		{Replica: 1, RenewTime: epoch(), Duration: time.Second},
	}}
}
func TestReplicaLeaseExpiryInclusive(t *testing.T) {
	r := testReplica(t, replicaConfig(ArmA1))
	uid := ownershipUID(t, 1)
	handle(t, r, pendingPod(uid), epoch())
	effects := handle(t, r, twoLeases(), epoch())
	check(t, len(effects) == 2 && r.Counters().OwnershipLost == 1, "ownership loss: %v", effects)
	for _, effect := range effects {
		decoded[wire.Cancel](t, effect)
	}
	end := epoch().Add(time.Second)
	check(t, r.Wake().Equal(end.Add(time.Nanosecond)), "strict lease wake: %v", r.Wake())
	check(t, len(handle(t, r, Timer{}, end)) == 0 && r.Counters().OwnershipGained == 0, "lease expired at exact boundary")
	reservations := reservationsFrom(t, handle(t, r, Timer{}, end.Add(time.Nanosecond)))
	check(t, len(reservations) == 2 && reservations[0].ID == uid+"/0/1/0", "ownership gain must restart attempt 1")
	check(t, r.Counters().OwnershipGained == 1 && r.Counters().RehashPasses == 3, "lease rehash counts")
}
func TestReplicaOwnershipDeferred(t *testing.T) {
	r := testReplica(t, replicaConfig(ArmA1))
	uid := ownershipUID(t, 1)
	call := startBind(t, r, uid, epoch())
	check(t, len(handle(t, r, twoLeases(), epoch())) == 0 && r.Counters().OwnershipLost == 0, "ownership loss interrupted call")
	effects := handle(t, r, BindDone{Token: call.Token, Outcome: bind.Outcome{Class: bind.Timeout}}, epoch())
	check(t, len(effects) == 1, "reconcile not issued")
	reconcile := effects[0].(ReconcileCall)
	effects = handle(t, r, ReconcileDone{Token: reconcile.Token, Result: bind.Unresolved}, epoch())
	assertRelease(t, effects, "ownership_lost")
	check(t, r.Counters().OwnershipLost == 1 && r.Counters().PodsTracked == 1, "deferred ownership loss not applied")
}
func TestReplicaDeadlineCleanup(t *testing.T) {
	r := testReplica(t, replicaConfig(ArmA1))
	parkReplica(t, r)
	effects := handle(t, r, Timer{}, r.cfg.CellDeadline)
	assertRelease(t, effects, "cell_deadline")
	check(t, r.Counters().PendingDeadline == 1 && r.Wake().IsZero(), "deadline did not finish parked pod")
	check(t, len(handle(t, r, Timer{}, r.cfg.CellDeadline.Add(time.Second))) == 0, "deadline repeated")
}
func TestReplicaDeadlineQueuedAndOutstanding(t *testing.T) {
	cfg := replicaConfig(ArmA1)
	cfg.MaxCalls = 1
	r := testReplica(t, cfg)
	call := startBind(t, r, "first", epoch())
	beginBinding(t, r, "second", epoch())
	effects := handle(t, r, Timer{}, cfg.CellDeadline)
	assertRelease(t, effects, "cell_deadline")
	c := r.Counters()
	check(t, c.CallsDroppedAtDeadline == 1 && c.PendingDeadline == 1 && c.BindCalls == 1 && r.Wake().IsZero(), "deadline queue: %v", c)
	effects = handle(t, r, BindDone{Token: call.Token, Outcome: bind.Outcome{Class: bind.Timeout}}, cfg.CellDeadline.Add(time.Millisecond))
	assertRelease(t, effects, "cell_deadline")
	check(t, r.Counters().PendingDeadline == 2 && r.Counters().ReconcileCalls == 0, "outstanding completion did not expire")
	check(t, r.Counters().CallsDroppedAtDeadline == 1, "post-deadline continuation inflated dropped FIFO count")
}
func TestReplicaDeadlineProbing(t *testing.T) {
	r := testReplica(t, replicaConfig(ArmA1))
	handle(t, r, pendingPod("pod"), epoch())
	effects := handle(t, r, Timer{}, r.cfg.CellDeadline)
	check(t, len(effects) == 2 && r.Counters().PendingDeadline == 1, "probing deadline")
	for _, effect := range effects {
		decoded[wire.Cancel](t, effect)
	}
}
func deterministicEvents(t *testing.T) []scheduled {
	t.Helper()
	events := []scheduled{{epoch(), Leases{Leases: []owner.Lease{{Replica: 0, RenewTime: epoch(), Duration: time.Hour}}}}}
	for i := 0; i < 60; i++ {
		events = append(events, scheduled{epoch(), pendingPod(fmt.Sprintf("pod-%03d", i))})
	}
	events = append(events, scheduled{epoch(), twoLeases()}, scheduled{epoch().Add(time.Second), Timer{}},
		scheduled{epoch().Add(time.Second + time.Nanosecond), Timer{}}, scheduled{epoch().Add(time.Hour), Timer{}})
	return events
}
func TestReplicaDeterminismRehash(t *testing.T) {
	for _, arm := range []Arm{ArmA1, ArmA3, ArmA3f} {
		t.Run(fmt.Sprint(arm), func(t *testing.T) {
			a, err := NewReplica(replicaConfig(arm))
			check(t, err == nil, "first new: %v", err)
			b, err := NewReplica(replicaConfig(arm))
			check(t, err == nil, "second new: %v", err)
			for _, event := range deterministicEvents(t) {
				x := handle(t, a, event.event, event.at)
				y := handle(t, b, event.event, event.at)
				check(t, reflect.DeepEqual(x, y), "effects differ at %v", event)
				check(t, reflect.DeepEqual(a.Counters(), b.Counters()) && a.Wake().Equal(b.Wake()), "state snapshots differ")
			}
			check(t, a.Counters().PodsTrackedMax == 60 && a.Counters().OwnershipLost > 0 && a.Counters().OwnershipGained > 0, "rehash fixture incomplete")
		})
	}
}

type fixedRandom struct {
	values []uint64
	index  int
}

func (s *fixedRandom) Bounded(n uint64) (uint64, error) {
	if n == 0 || s.index >= len(s.values) {
		return 0, fmt.Errorf("fixed random exhausted")
	}
	value := s.values[s.index]
	s.index++
	return value, nil
}
func (s *fixedRandom) Uniform() float64 { return .5 }
func sameAgentConfig() ReplicaConfig {
	c := replicaConfig(ArmA1)
	c.Random = &fixedRandom{values: []uint64{0, 3, 0, 3}}
	return c // Sparse Fisher-Yates selects nodes 0 and 4 twice.
}
func TestReplicaClosedAgent(t *testing.T) {
	r := testReplica(t, sameAgentConfig())
	reservations := reservationsFrom(t, handle(t, r, pendingPod("pod"), epoch()))
	check(t, reservations[0].Node == 0 && reservations[1].Node == 4, "same-agent fixture: %v", reservations)
	check(t, len(handle(t, r, PeerClosed{Peer: 10}, epoch())) == 0, "close emitted effects")
	check(t, r.Counters().Requeues == 1, "close did not exhaust reservations")
	check(t, len(handle(t, r, Timer{}, epoch().Add(100*time.Millisecond))) == 0, "closed agent got enqueue")
	check(t, r.Counters().EnqueuesUndeliverable == 2 && r.Counters().Requeues == 2, "undeliverable accounting")
	handle(t, r, frame(t, 11, reservations[0].ID, wire.AdmitResult{}), epoch().Add(100*time.Millisecond))
	check(t, r.Counters().AdmitResultsStale == 1, "closed enqueue retained")
}
func TestReplicaClosedAgentRelease(t *testing.T) {
	r := testReplica(t, sameAgentConfig())
	call := startBind(t, r, "pod", epoch())
	handle(t, r, PeerClosed{Peer: 10}, epoch())
	effects := handle(t, r, BindDone{Token: call.Token, Outcome: bind.Outcome{Class: bind.Conflict}}, epoch())
	check(t, len(effects) == 0 && r.Counters().MessagesUndeliverable == 1 && r.Counters().Stopped409 == 1, "closed release: %v", r.Counters())
}
func TestReplicaDeletedAndBoundByOther(t *testing.T) {
	for _, kind := range []PodKind{PodDeleted, PodBound} {
		t.Run(fmt.Sprint(kind), func(t *testing.T) {
			r := testReplica(t, replicaConfig(ArmA1))
			handle(t, r, pendingPod("pod"), epoch())
			effects := handle(t, r, PodChange{Kind: kind, Ref: pendingPod("pod").Ref, Node: 1}, epoch())
			check(t, len(effects) == 2 && r.Counters().PodsTracked == 0, "watch cleanup")
			for _, effect := range effects {
				decoded[wire.Cancel](t, effect)
			}
			c := r.Counters()
			check(t, (c.Deleted == 1) == (kind == PodDeleted) && (c.BoundByOther == 1) == (kind == PodBound), "watch counts")
			check(t, c.Bind.APIRejected == 0 && c.Bind.Accepted == 0, "watch cleanup entered kappa")
		})
	}
}

var _ RandomSource = (*fixedRandom)(nil)

func TestReplicaAcceptAtDeadline(t *testing.T) {
	r := testReplica(t, replicaConfig(ArmA1))
	reservations := reservationsFrom(t, handle(t, r, pendingPod("pod"), epoch()))
	o := replicaOffer(reservations[0], epoch())
	peer := r.cfg.AgentPeers[o.Reservation.Node%4]
	handle(t, r, frame(t, peer, o.ID, wire.Offer{Offer: o}), epoch())
	effects := handle(t, r, frame(t, peer, o.ID, wire.AcceptResult{OfferID: o.ID, Accepted: true}), r.cfg.CellDeadline)
	assertRelease(t, effects, "cell_deadline")
	check(t, r.Counters().PendingDeadline == 1 && r.Counters().PendingRetries == 0 && r.Counters().BindCalls == 0, "late accept did not expire")
}
func TestReplicaDeadlineSettlesDroppedQueue(t *testing.T) {
	cfg := replicaConfig(ArmA1)
	cfg.MaxCalls = 1
	r := testReplica(t, cfg)
	startBind(t, r, "first", epoch())
	beginBinding(t, r, "second", epoch())
	handle(t, r, PodChange{Kind: PodDeleted, Ref: pendingPod("second").Ref}, epoch())
	effects := handle(t, r, Timer{}, cfg.CellDeadline)
	assertRelease(t, effects, "cell_deadline")
	check(t, r.Counters().PodsTracked == 1 && r.Counters().CallsDroppedAtDeadline == 1, "dropped queue retained held delete")
}
