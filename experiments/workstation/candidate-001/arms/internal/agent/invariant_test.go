package agent

import (
	"fmt"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/stream"
)

func TestSeededResourceInvariant(t *testing.T) {
	a := newAgent(t)
	rng := stream.New("agent-invariant-2000")
	for step := range 2000 {
		draw, err := rng.Bounded(8)
		if err != nil {
			t.Fatal(err)
		}
		now := epoch.Add(time.Duration(step) * time.Millisecond * 20)
		r := reservation(fmt.Sprint(step), int(draw%2)*4, 1)
		cpu, err := rng.Bounded(10)
		if err != nil {
			t.Fatal(err)
		}
		mem, err := rng.Bounded(10)
		if err != nil {
			t.Fatal(err)
		}
		r.Req.CPUm, r.Req.MemMi = int64(cpu)+1, int64(mem)+1
		randomStep(t, a, int(draw), r, now)
		assertInvariant(t, a)
	}
}

func randomStep(t *testing.T, a *Agent, op int, r Reservation, now time.Time) {
	t.Helper()
	switch op {
	case 0, 1:
		enqueue(t, a, r, now)
	case 2:
		acceptOffers(t, a, now)
	case 3:
		a.Cancel(firstID(a, false), now)
	case 4:
		observeFirst(t, a, now)
	case 5:
		deleteFirst(a, now)
	case 6:
		tryAdmit(t, a, r, now)
	case 7:
		a.ReleaseOwner(2, now)
		a.Pump(now)
	}
}

func acceptOffers(t *testing.T, a *Agent, now time.Time) {
	t.Helper()
	for _, o := range a.Pump(now) {
		accept(t, a, o, now)
	}
}

func observeFirst(t *testing.T, a *Agent, now time.Time) {
	t.Helper()
	if id := firstID(a, true); id != "" {
		e := a.entries[id]
		if err := a.ObserveBound(e.reservation.PodUID, e.reservation.Node, e.reservation.Req, now); err != nil {
			t.Fatal(err)
		}
	}
}

func deleteFirst(a *Agent, now time.Time) {
	uid := ""
	for id := range a.observed {
		if uid == "" || id < uid {
			uid = id
		}
	}
	a.ObserveDeleted(uid, now)
}

func tryAdmit(t *testing.T, a *Agent, r Reservation, now time.Time) {
	t.Helper()
	if _, err := a.Admit(r, now); err != nil {
		t.Fatal(err)
	}
}

func firstID(a *Agent, accepted bool) string {
	id := ""
	for key, e := range a.entries {
		if e.accepted == accepted && (id == "" || key < id) {
			id = key
		}
	}
	return id
}

func assertInvariant(t *testing.T, a *Agent) {
	t.Helper()
	queued := 0
	for node, n := range a.nodes {
		used := consumption(t, a, node)
		if !used.Fits(n.alloc) {
			t.Fatalf("overdraw node %d: %v > %v", node, used, n.alloc)
		}
		expected, err := n.alloc.Sub(used)
		if err != nil {
			t.Fatal(err)
		}
		if residual(t, a, node) != expected {
			t.Fatal("residual mismatch")
		}
		assertQueue(t, a, n)
		queued += len(n.queue)
	}
	if queued != a.queued || queued > QueueCapacity {
		t.Fatal("queue accounting")
	}
}

func consumption(t *testing.T, a *Agent, node int) res.Resources {
	t.Helper()
	used := res.Resources{}
	for _, o := range a.observed {
		if o.node == node {
			used = addResources(t, used, o.req)
		}
	}
	for _, e := range a.entries {
		if e.accepted && e.reservation.Node == node {
			used = addResources(t, used, e.reservation.Req)
		}
	}
	return used
}

func assertQueue(t *testing.T, a *Agent, n *nodeState) {
	t.Helper()
	offered := 0
	for _, id := range n.queue {
		e := a.entries[id]
		if e == nil || e.accepted {
			t.Fatal("invalid queue entry")
		}
		if e.offer != nil {
			offered++
		}
	}
	if offered > 1 {
		t.Fatal("multiple offers")
	}
}

func addResources(t *testing.T, a, b res.Resources) res.Resources {
	t.Helper()
	sum, err := a.Add(b)
	if err != nil {
		t.Fatal(err)
	}
	return sum
}
