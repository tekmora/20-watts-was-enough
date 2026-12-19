package driver

import (
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/owner"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/wire"
)

func classReport(t *testing.T, effects []Effect, pending []uint16, seq uint64, now time.Time) {
	t.Helper()
	check(t, len(effects) == 1, "report effects: %v", effects)
	s, rep := decoded[wire.ReplicaReport](t, effects[0])
	check(t, s.Peer == 20 && s.Envelope.ID == fmt.Sprintf("replica/0/%d", seq), "report route/ID: %v", s)
	check(t, rep.Seq == seq && rep.Sender == 0 && rep.Epoch == 9 && rep.SentAt.Equal(now), "report identity: %v", rep)
	check(t, slices.Equal(rep.Pending, pending), "pending got %v want %v", rep.Pending, pending)
}
func ownedUID(t *testing.T, prefix string, index int) string {
	t.Helper()
	for n := 0; n < 1000; n++ {
		uid := fmt.Sprintf("%s-%d", prefix, n)
		got, ok := owner.Owner(uid, []int{0, 1})
		if ok && got == index {
			return uid
		}
	}
	t.Fatal("no ownership fixture in bounded search")
	return ""
}
func TestReplicaA4ReportCadence(t *testing.T) {
	r := testReplica(t, rankedConfig(ArmA4))
	handle(t, r, pendingPod("pod"), epoch())
	check(t, r.Wake().Equal(epoch().Add(time.Second)), "report wake: %v", r.Wake())
	check(t, len(handle(t, r, Timer{}, epoch().Add(999*time.Millisecond))) == 0, "early report")
	classReport(t, handle(t, r, Timer{}, epoch().Add(time.Second)), []uint16{1, 0}, 1, epoch().Add(time.Second))
	check(t, r.Wake().Equal(epoch().Add(2*time.Second)), "next report wake")
	check(t, len(handle(t, r, Timer{}, epoch().Add(1999*time.Millisecond))) == 0, "duplicate report")
	classReport(t, handle(t, r, Timer{}, epoch().Add(2*time.Second)), []uint16{1, 0}, 2, epoch().Add(2*time.Second))
	check(t, r.Counters().ReportsSent == 2, "sent count")
}
func TestReplicaA4PendingEligibility(t *testing.T) {
	r := testReplica(t, rankedConfig(ArmA4))
	handle(t, r, twoLeases(), epoch())
	uid := ownedUID(t, "eligible", 0)
	handle(t, r, pendingPod(uid), epoch())
	e := pendingPod(ownedUID(t, "class-two", 0))
	e.Req = resources(2)
	handle(t, r, e, epoch())
	handle(t, r, pendingPod(ownedUID(t, "unowned", 1)), epoch())
	parkA4(t, r, ownedUID(t, "parked", 0))
	finished := bindingA4(t, r, ownedUID(t, "finished", 0), epoch())
	handle(t, r, BindDone{Token: finished.Token, Outcome: bind.Outcome{Class: bind.Created}}, epoch())
	held := bindingA4(t, r, ownedUID(t, "bound-held", 0), epoch())
	e = pendingPod(held.Ref.UID)
	e.Kind, e.Node = PodBound, nodeIndex(r, held.Node)
	handle(t, r, e, epoch())
	classReport(t, handle(t, r, Timer{}, epoch().Add(time.Second)), []uint16{1, 1}, 1, epoch().Add(time.Second))
	check(t, r.Counters().ParkedEntries == 1 && r.Counters().EventsHeld == 1, "eligibility fixture incomplete")
	check(t, r.pods[uid].class == 0, "class identity")
}
func TestReplicaA4ReportsClosed(t *testing.T) {
	for _, arm := range []Arm{ArmA4, ArmA4NoCtx, ArmA4NoGate} {
		t.Run(fmt.Sprint(arm), func(t *testing.T) {
			r := testReplica(t, rankedConfig(arm))
			handle(t, r, PeerClosed{Peer: 20}, epoch())
			check(t, len(handle(t, r, Timer{}, epoch().Add(999*time.Millisecond))) == 0 && r.Counters().ReportsUndeliverable == 0, "early closed report")
			check(t, len(handle(t, r, Timer{}, epoch().Add(time.Second))) == 0, "closed aggregator got report")
			check(t, len(handle(t, r, Timer{}, epoch().Add(2*time.Second))) == 0, "closed report retried")
			check(t, r.Counters().ReportsUndeliverable == 2 && r.Counters().ReportsSent == 0, "undeliverable count")
		})
	}
}
func TestReplicaA4ReportDeferred(t *testing.T) {
	r := testReplica(t, rankedConfig(ArmA4))
	classReport(t, handle(t, r, Timer{}, epoch().Add(1100*time.Millisecond)), []uint16{0, 0}, 1, epoch().Add(1100*time.Millisecond))
	check(t, len(handle(t, r, Timer{}, epoch().Add(2*time.Second))) == 0, "reporter throttle ignored")
	check(t, r.Counters().ReportsDeferred == 1 && r.Counters().ReportsSent == 1, "deferred count")
	classReport(t, handle(t, r, Timer{}, epoch().Add(3*time.Second)), []uint16{0, 0}, 2, epoch().Add(3*time.Second))
	handle(t, r, Timer{}, r.cfg.CellDeadline)
	check(t, r.Wake().IsZero(), "report wake after deadline")
}

func TestReplicaA4FinalReport(t *testing.T) {
	cfg := rankedConfig(ArmA4)
	cfg.CellDeadline = epoch().Add(time.Second)
	r := testReplica(t, cfg)
	handle(t, r, pendingPod("pod"), epoch())
	effects := handle(t, r, Timer{}, cfg.CellDeadline)
	check(t, len(effects) == 4, "deadline cancellations plus report: %v", effects)
	classReport(t, effects[3:], []uint16{0, 0}, 1, cfg.CellDeadline)
	check(t, r.Wake().IsZero() && len(handle(t, r, Timer{}, cfg.CellDeadline.Add(time.Second))) == 0, "deadline report repeated")
}
