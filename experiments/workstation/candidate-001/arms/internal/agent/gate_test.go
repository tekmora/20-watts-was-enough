package agent

import (
	"math"
	"reflect"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
)

type smallGate struct{ enabled bool }

func requireNoError(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func (g *smallGate) Abstain(pod, residual, allocatable res.Resources) bool {
	return g.enabled && pod.CPUm == 1
}

func TestR13SkipsOnlyAbstainedEntries(t *testing.T) {
	a := newAgent(t)
	g := &smallGate{enabled: true}
	a.gate = g
	enqueue(t, a, reservation("small", 0, 1), epoch)
	enqueue(t, a, reservation("large", 0, 4), epoch)
	before := append([]string{}, a.nodes[0].queue...)
	offers := a.Pump(epoch)
	if len(offers) != 1 || offers[0].Reservation.ID != "large" {
		t.Fatalf("R13 selected %v", offers)
	}
	if !reflect.DeepEqual(a.nodes[0].queue, before) || a.queued != 2 {
		t.Fatal("abstention changed FIFO position")
	}
	g.enabled = false
	if len(a.Pump(epoch)) != 0 {
		t.Fatal("context change produced two offers on one node")
	}
	accept(t, a, offers[0], epoch)
	if !reflect.DeepEqual(a.nodes[0].queue, []string{"small"}) {
		t.Fatal("accept removed the abstained head")
	}
	offers = a.Pump(epoch)
	if len(offers) != 1 || offers[0].Reservation.ID != "small" {
		t.Fatal("abstained head not re-evaluated")
	}
}

func TestR13FirstNonAbstainedMustFit(t *testing.T) {
	a := newAgent(t)
	a.gate = &smallGate{enabled: true}
	enqueue(t, a, reservation("abstained", 0, 1), epoch)
	enqueue(t, a, reservation("infeasible", 0, 11), epoch)
	enqueue(t, a, reservation("fitting_later", 0, 4), epoch)
	if offers := a.Pump(epoch); len(offers) != 0 {
		t.Fatalf("R2 skipped first non-abstained entry: %v", offers)
	}
}

func TestR14AbstainedDoesNotExpireAsOffer(t *testing.T) {
	a := newAgent(t)
	a.gate = &smallGate{enabled: true}
	enqueue(t, a, reservation("small", 0, 1), epoch)
	for _, age := range []time.Duration{0, 2*time.Second + time.Nanosecond, time.Minute} {
		if len(a.Pump(epoch.Add(age))) != 0 || len(a.nodes[0].queue) != 1 {
			t.Fatal("abstained reservation offered or removed")
		}
	}
	if a.Counters().OfferExpiries != 0 || a.Counters().Offers != 0 {
		t.Fatal("abstained reservation charged as offered/expired")
	}
	a.Cancel("small", epoch.Add(time.Minute))
	if a.queued != 0 || a.Counters().OfferCancels != 0 {
		t.Fatal("abstained cancellation counted as offered")
	}
}

func TestFreeByShard(t *testing.T) {
	a, err := New(0, []Node{
		{Index: 0, Allocatable: res.Resources{CPUm: 10, MemMi: 10, Slots: 3}},
		{Index: 4, Allocatable: res.Resources{CPUm: 10, MemMi: 10, Slots: 3}},
		{Index: 100, Allocatable: res.Resources{CPUm: 10, MemMi: 10, Slots: 3}},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := a.ObserveBound("bound", 0, request(3), epoch); err != nil {
		t.Fatal(err)
	}
	admit(t, a, reservation("provisional", 4, 4))
	enqueue(t, a, reservation("queued", 100, 5), epoch)
	a.Pump(epoch)
	got, err := a.FreeByShard(100)
	requireNoError(t, err)
	want := []res.Resources{{CPUm: 13, MemMi: 13, Slots: 4}, {CPUm: 10, MemMi: 10, Slots: 3}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("free %v %v want %v", got, err, want)
	}
	if err := a.ObserveBound("provisional", 4, request(4), epoch); err != nil {
		t.Fatal(err)
	}
	again, err := a.FreeByShard(100)
	requireNoError(t, err)
	if !reflect.DeepEqual(again, want) {
		t.Fatal("watch double-debited provisional")
	}
	if err := a.ObserveBound("oversubscribed", 100, request(20), epoch); err != nil {
		t.Fatal(err)
	}
	got, err = a.FreeByShard(100)
	requireNoError(t, err)
	if got[1] != (res.Resources{Slots: 2}) {
		t.Fatal("free did not floor individual resource dimensions")
	}
}

func TestFreeByShardValidationEmptyAndOverflow(t *testing.T) {
	a := newAgent(t)
	for _, size := range []int{0, -1, math.MaxInt} {
		if _, err := a.FreeByShard(size); err == nil {
			t.Fatal("invalid shard size")
		}
	}
	empty, err := New(0, nil, nil)
	requireNoError(t, err)
	free, err := empty.FreeByShard(100)
	requireNoError(t, err)
	if len(free) != 0 {
		t.Fatal("empty agent")
	}
	large := res.Resources{CPUm: math.MaxInt64}
	a, err = New(0, []Node{{Index: 0, Allocatable: large}, {Index: 200, Allocatable: large}}, nil)
	requireNoError(t, err)
	free, err = a.FreeByShard(100)
	requireNoError(t, err)
	if len(free) != 3 || free[1] != (res.Resources{}) {
		t.Fatal("empty global shard index omitted")
	}
	if _, err := a.FreeByShard(400); err == nil {
		t.Fatal("shard sum overflow accepted")
	}
}
