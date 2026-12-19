package agent

import (
	"fmt"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
)

var epoch = time.Date(2100, 1, 1, 0, 0, 0, 0, time.UTC)

func request(n int64) res.Resources { return res.Resources{CPUm: n, MemMi: n, Slots: 1} }
func newAgent(t *testing.T) *Agent {
	t.Helper()
	a, err := New(0, []Node{{Index: 4, Allocatable: res.Resources{CPUm: 10, MemMi: 10, Slots: 3}}, {Index: 0, Allocatable: res.Resources{CPUm: 10, MemMi: 10, Slots: 3}}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	return a
}
func reservation(id string, node int, n int64) Reservation {
	return Reservation{ID: id, PodUID: id, Owner: 1, Node: node, Req: request(n), Deadline: epoch.Add(time.Hour)}
}
func enqueue(t *testing.T, a *Agent, r Reservation, now time.Time) {
	t.Helper()
	if err := a.Enqueue(r, now); err != nil {
		t.Fatal(err)
	}
}
func admit(t *testing.T, a *Agent, r Reservation) {
	t.Helper()
	ok, err := a.Admit(r, epoch)
	if err != nil || !ok {
		t.Fatalf("admit %v %v", ok, err)
	}
}
func residual(t *testing.T, a *Agent, node int) res.Resources {
	t.Helper()
	left, err := a.Residual(node)
	if err != nil {
		t.Fatal(err)
	}
	return left
}
func accept(t *testing.T, a *Agent, o Offer, now time.Time) {
	t.Helper()
	ok, err := a.Accept(o.ID, now)
	if err != nil || !ok {
		t.Fatalf("accept %v %v", ok, err)
	}
}

func TestFIFOHeadBlocksOnlyItsNode(t *testing.T) {
	a := newAgent(t)
	if err := a.ObserveBound("occupied", 0, request(9), epoch); err != nil {
		t.Fatal(err)
	}
	enqueue(t, a, reservation("head", 0, 2), epoch)
	enqueue(t, a, reservation("fits_but_not_head", 0, 1), epoch)
	enqueue(t, a, reservation("other_node", 4, 1), epoch)
	offers := a.Pump(epoch)
	if len(offers) != 1 || offers[0].Reservation.Node != 4 {
		t.Fatalf("bypassed head: %v", offers)
	}
	if len(a.Pump(epoch)) != 0 {
		t.Fatal("two outstanding offers")
	}
	a.ObserveDeleted("occupied", epoch)
	offers = a.Pump(epoch)
	if len(offers) != 1 || offers[0].Reservation.ID != "head" {
		t.Fatalf("not FIFO %v", offers)
	}
	accept(t, a, offers[0], epoch)
	offers = a.Pump(epoch)
	if len(offers) != 1 || offers[0].Reservation.ID != "fits_but_not_head" {
		t.Fatalf("next head %v", offers)
	}
}

func TestOfferExpiryBoundary(t *testing.T) {
	for _, tc := range []struct {
		name    string
		elapsed time.Duration
		live    bool
	}{
		{name: "exact", elapsed: 2 * time.Second, live: true},
		{name: "past", elapsed: 2*time.Second + time.Nanosecond},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := newAgent(t)
			enqueue(t, a, reservation("r", 0, 1), epoch)
			offer := a.Pump(epoch)[0]
			if more := a.Pump(epoch.Add(tc.elapsed)); len(more) != 0 {
				t.Fatalf("reoffered expired reservation %v", more)
			}
			ok, err := a.Accept(offer.ID, epoch.Add(tc.elapsed))
			if err != nil || ok != tc.live {
				t.Fatalf("accept %v %v", ok, err)
			}
			want := uint64(1)
			if tc.live {
				want = 0
			}
			if a.Counters().OfferExpiries != want {
				t.Fatal("expiry count")
			}
		})
	}
}

func TestQueueCapacityAndCancel(t *testing.T) {
	a := newAgent(t)
	for i := range QueueCapacity {
		enqueue(t, a, reservation(fmt.Sprint(i), 0, 1), epoch)
	}
	if err := a.Enqueue(reservation("overflow", 4, 1), epoch); err == nil {
		t.Fatal("4097 accepted")
	}
	if a.Counters().AgentRejects["queue_full"] != 1 {
		t.Fatal("queue_full count")
	}
	offer := a.Pump(epoch)[0]
	a.Cancel(offer.Reservation.ID, epoch)
	if a.Counters().OfferCancels != 1 {
		t.Fatal("offer cancellation count")
	}
	a.Cancel(offer.Reservation.ID, epoch)
	if a.Counters().OfferCancels != 1 {
		t.Fatal("double cancellation")
	}
	enqueue(t, a, reservation("replacement", 4, 1), epoch)
	if a.queued != QueueCapacity {
		t.Fatalf("queue count %d", a.queued)
	}
	if ok, err := a.Accept(offer.ID, epoch); err != nil || ok {
		t.Fatal("cancelled offer accepted")
	}
}

func TestAcceptRechecksFitAndNodeOrder(t *testing.T) {
	a := newAgent(t)
	enqueue(t, a, reservation("b", 4, 5), epoch)
	enqueue(t, a, reservation("a", 0, 5), epoch)
	offers := a.Pump(epoch)
	if len(offers) != 2 || offers[0].Reservation.Node != 0 || offers[1].Reservation.Node != 4 {
		t.Fatalf("node order %v", offers)
	}
	if err := a.ObserveBound("racer", 0, request(8), epoch); err != nil {
		t.Fatal(err)
	}
	if ok, err := a.Accept(offers[0].ID, epoch); err != nil || ok {
		t.Fatal("overdraw accepted")
	}
	if a.Counters().AgentRejects["capacity"] != 1 {
		t.Fatal("capacity count")
	}
	accept(t, a, offers[1], epoch)
	if left := residual(t, a, 4); left.CPUm != 5 || left.Slots != 2 {
		t.Fatalf("provisional debit %v", left)
	}
}

func TestObserveCommitAndElsewhere(t *testing.T) {
	for _, tc := range []struct {
		name string
		node int
		want int64
	}{
		{name: "same", node: 0, want: 7}, {name: "other_owned", node: 4, want: 10}, {name: "other_agent", node: 1, want: 10},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := newAgent(t)
			r := reservation("u", 0, 3)
			admit(t, a, r)
			if err := a.ObserveBound("u", tc.node, r.Req, epoch); err != nil {
				t.Fatal(err)
			}
			if _, ok := a.entries[r.ID]; ok {
				t.Fatal("provisional not removed")
			}
			if left := residual(t, a, 0); left.CPUm != tc.want {
				t.Fatalf("residual %v", left)
			}
			if err := a.ObserveBound("u", tc.node, r.Req, epoch); err != nil {
				t.Fatal(err)
			}
			if left := residual(t, a, 0); left.CPUm != tc.want {
				t.Fatal("duplicate watch debited twice")
			}
			a.ObserveDeleted("u", epoch)
			if left := residual(t, a, 0); left.CPUm != 10 {
				t.Fatal("delete did not release")
			}
		})
	}
}

func TestReleaseOwnerAndDeadline(t *testing.T) {
	a := newAgent(t)
	own := reservation("own", 0, 1)
	admit(t, a, own)
	other := reservation("other", 4, 1)
	other.Owner = 2
	admit(t, a, other)
	enqueue(t, a, reservation("queued", 0, 1), epoch)
	q := reservation("other_queued", 4, 1)
	q.Owner = 2
	enqueue(t, a, q, epoch)
	a.Pump(epoch)
	a.ReleaseOwner(1, epoch)
	if len(a.entries) != 2 || a.queued != 1 {
		t.Fatalf("owner release %d %d", len(a.entries), a.queued)
	}
	if a.Counters().OfferCancels != 1 {
		t.Fatal("owner did not cancel live offer")
	}
	a.Release(other.ID, "authoritative_failure", epoch)
	if residual(t, a, 4).CPUm != 10 {
		t.Fatal("release failed")
	}
	a.Pump(epoch.Add(time.Hour + time.Nanosecond))
	if len(a.entries) != 0 || a.queued != 0 {
		t.Fatal("cell deadline retained entries")
	}
}

type denyGate struct{}

func (denyGate) Abstain(res.Resources, res.Resources, res.Resources) bool { return true }
func TestGateAndValidation(t *testing.T) {
	for _, nodes := range [][]Node{{{Index: 1}}, {{Index: 0}, {Index: 0}}, {{Index: -4}}, {{Index: 0, Allocatable: res.Resources{CPUm: -1}}}} {
		if _, err := New(0, nodes, nil); err == nil {
			t.Fatal("invalid nodes accepted")
		}
	}
	if _, err := New(4, nil, nil); err == nil {
		t.Fatal("invalid agent accepted")
	}
	a := newAgent(t)
	a.gate = denyGate{}
	enqueue(t, a, reservation("gated", 0, 1), epoch)
	if len(a.Pump(epoch)) != 0 {
		t.Fatal("gate ignored")
	}
}

func TestInvalidReservationsAndWatch(t *testing.T) {
	a := newAgent(t)
	enqueue(t, a, reservation("gated", 0, 1), epoch)
	for _, r := range []Reservation{reservation("foreign", 1, 1), reservation("zero", 0, 0), {}} {
		if err := a.Enqueue(r, epoch); err == nil {
			t.Fatal("invalid enqueue")
		}
		if _, err := a.Admit(r, epoch); err == nil {
			t.Fatal("invalid admit")
		}
	}
	if err := a.Enqueue(reservation("gated", 0, 1), epoch); err == nil {
		t.Fatal("duplicate id")
	}
	if _, err := a.Residual(1); err == nil {
		t.Fatal("foreign residual")
	}
	if err := a.ObserveBound("", 0, request(1), epoch); err == nil {
		t.Fatal("missing uid")
	}
	if err := a.ObserveBound("u", 0, request(0), epoch); err == nil {
		t.Fatal("invalid watch")
	}
}

func TestAdmitJointAndNoQueue(t *testing.T) {
	a := newAgent(t)
	for i := range 3 {
		admit(t, a, reservation(fmt.Sprint(i), 0, 1))
	}
	if ok, err := a.Admit(reservation("no_slots", 0, 1), epoch); err != nil || ok {
		t.Fatal("slot overdraw")
	}
	if a.queued != 0 || len(a.Pump(epoch)) != 0 {
		t.Fatal("admit queued")
	}
	if ok, err := a.Admit(reservation("0", 4, 1), epoch); err == nil || ok {
		t.Fatal("duplicate id")
	}
	duplicate := reservation("dup_pod", 4, 1)
	duplicate.PodUID = "0"
	if ok, err := a.Admit(duplicate, epoch); err != nil || ok {
		t.Fatal("duplicate debit")
	}
}

func TestCounterSnapshot(t *testing.T) {
	a := newAgent(t)
	a.counts.AgentRejects["capacity"] = 2
	c := a.Counters()
	c.AgentRejects["capacity"] = 100
	if a.Counters().AgentRejects["capacity"] != 2 {
		t.Fatal("counter snapshot aliased")
	}
}

func TestReservationDeadlinePrecedesOfferExpiry(t *testing.T) {
	a := newAgent(t)
	r := reservation("short_cell", 0, 1)
	r.Deadline = epoch.Add(time.Second)
	enqueue(t, a, r, epoch)
	a.Pump(epoch)
	a.Pump(epoch.Add(3 * time.Second))
	if a.queued != 0 || a.Counters().OfferExpiries != 0 {
		t.Fatal("cell expiry counted as an unanswered offer")
	}
}

func TestAdmitEachResourceBoundary(t *testing.T) {
	for _, tc := range []struct {
		name string
		req  res.Resources
	}{
		{name: "cpu", req: res.Resources{CPUm: 11, MemMi: 1, Slots: 1}},
		{name: "memory", req: res.Resources{CPUm: 1, MemMi: 11, Slots: 1}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := newAgent(t)
			r := reservation("too_large", 0, 1)
			r.Req = tc.req
			ok, err := a.Admit(r, epoch)
			if err != nil || ok {
				t.Fatalf("joint admission %v %v", ok, err)
			}
			if a.Counters().AgentRejects["capacity"] != 1 {
				t.Fatal("capacity count")
			}
		})
	}
}

func TestDeleteProvisionalAndOfferIDReuse(t *testing.T) {
	a := newAgent(t)
	r := reservation("reused", 0, 1)
	enqueue(t, a, r, epoch)
	old := a.Pump(epoch)[0]
	now := epoch.Add(2*time.Second + time.Nanosecond)
	a.Pump(now)
	enqueue(t, a, r, now)
	fresh := a.Pump(now)[0]
	if old.ID == fresh.ID {
		t.Fatal("offer ID reused")
	}
	if ok, err := a.Accept(old.ID, now); err != nil || ok {
		t.Fatal("stale accept reached reused reservation")
	}
	accept(t, a, fresh, now)
	a.ObserveDeleted(r.PodUID, now)
	if residual(t, a, 0).CPUm != 10 || len(a.entries) != 0 {
		t.Fatal("delete retained provisional")
	}
}

func TestReservationIDOwners(t *testing.T) {
	a := newAgent(t)
	for _, owner := range []int{0, 9} {
		id := ReservationID("pod", owner, 10, 1)
		if id != fmt.Sprintf("pod/%d/10/1", owner) {
			t.Fatalf("reservation ID: %s", id)
		}
		r := reservation(id, 0, 1)
		r.Owner, r.PodUID = owner, "pod"
		enqueue(t, a, r, epoch)
		if got, ok := a.Owner(id); !ok || got != owner {
			t.Fatalf("tracked owner: %d %v", got, ok)
		}
	}
	if len(a.entries) != 2 {
		t.Fatal("owners collided")
	}
	for _, id := range []string{"missing", ReservationID("pod", 0, 10, 1)} {
		a.Cancel(id, epoch)
		if _, ok := a.Owner(id); ok {
			t.Fatalf("untracked owner: %s", id)
		}
	}
}
