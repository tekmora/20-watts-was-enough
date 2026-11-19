package aggregator

import (
	"math"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/scarcity"
)

func requireNoError(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func requireSuccess(t *testing.T, ok bool, err error) {
	t.Helper()
	requireNoError(t, err)
	if !ok {
		t.Fatal("expected successful operation")
	}
}

func send(t *testing.T, a *Aggregator, destination int, now time.Time) scarcity.Versioned {
	t.Helper()
	v, ok, err := a.Send(destination, now)
	requireSuccess(t, ok, err)
	return v
}

func TestSendCadenceAndVersion(t *testing.T) {
	a := newAggregator(t)
	observe(t, a, ReplicaReport{SentAt: epoch, Pending: []uint16{1}})
	first := send(t, a, 0, epoch)
	if first.Version != 1 || first.Code != (scarcity.Code{CPU: 3, Mem: 3, Slots: 3}) {
		t.Fatalf("first frame %v", first)
	}
	for _, age := range []time.Duration{0, time.Second - time.Nanosecond} {
		if _, ok, err := a.Send(0, epoch.Add(age)); err != nil || ok {
			t.Fatal("cadence bypass")
		}
	}
	if other := send(t, a, 1, epoch); other != first {
		t.Fatal("destinations did not share frame")
	}
	if next := send(t, a, 0, epoch.Add(time.Second)); next.Version != 2 {
		t.Fatalf("next frame %v", next)
	}
	if a.Counters().AggregatorToAgent != (scarcity.Traffic{Count: 3, Bytes: 9}) {
		t.Fatal("downward charge")
	}
}

func TestSendValidation(t *testing.T) {
	a := newAggregator(t)
	send(t, a, 0, epoch.Add(time.Second))
	for _, tc := range []struct {
		name        string
		destination int
	}{
		{name: "negative", destination: -1},
		{name: "too_large", destination: 4},
		{name: "backward", destination: 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, ok, err := a.Send(tc.destination, epoch); ok || err == nil {
				t.Fatal("invalid send accepted")
			}
		})
	}
}

func TestSendDefersWithoutQueue(t *testing.T) {
	a := newAggregator(t)
	if !a.destinations[0].limiter.Allow(epoch) {
		t.Fatal("fixture token debit")
	}
	for _, at := range []time.Duration{0, time.Second - time.Nanosecond} {
		if _, ok, err := a.Send(0, epoch.Add(at)); ok || err != nil {
			t.Fatal("send without tokens/outside cadence")
		}
	}
	send(t, a, 0, epoch.Add(time.Second))
	if a.Counters().AggregatorToAgent.Count != 1 {
		t.Fatal("deferred message counted twice")
	}
}

func TestSendVersionExhaustion(t *testing.T) {
	a := newAggregator(t)
	a.frame.Version = math.MaxUint16
	if _, ok, err := a.Send(0, epoch); ok || err == nil {
		t.Fatal("version wrapped")
	}
	if a.frame.Version != math.MaxUint16 || a.Counters().AggregatorToAgent.Count != 0 {
		t.Fatal("exhausted version mutated/sent")
	}
}

func initialReports(t *testing.T, r *Reporter, pending []uint16, free []res.Resources) (ReplicaReport, AgentReport) {
	t.Helper()
	first, ok, err := r.Replica(pending, epoch)
	requireSuccess(t, ok, err)
	if first.Epoch != 7 || first.Seq != 1 || first.SentAt != epoch {
		t.Fatal("replica first report")
	}
	up, ok, err := r.Agent(free, epoch)
	requireSuccess(t, ok, err)
	if up.Epoch != 7 || up.Seq != 1 || up.Sender != 0 {
		t.Fatal("agent first report")
	}
	return first, up
}

func TestReporter(t *testing.T) {
	r, err := NewReporter(0, 7)
	requireNoError(t, err)
	pending, free := []uint16{1}, []res.Resources{unit}
	first, up := initialReports(t, r, pending, free)
	pending[0], free[0].CPUm = 2, 2
	if first.Pending[0] != 1 || up.Free[0] != unit {
		t.Fatal("report aliases driver state")
	}
	if _, ok, err := r.Replica(pending, epoch.Add(time.Second-time.Nanosecond)); ok || err != nil {
		t.Fatal("replica cadence")
	}
	if _, ok, err := r.Agent(free, epoch); ok || err != nil {
		t.Fatal("agent cadence")
	}
	next, ok, err := r.Replica(pending, epoch.Add(time.Second))
	requireSuccess(t, ok, err)
	if next.Seq != 2 {
		t.Fatal("next sequence")
	}
	_, ok, err = r.Agent(free, epoch.Add(time.Second))
	requireSuccess(t, ok, err)
	want := Counters{ReplicaToAggregator: scarcity.Traffic{Count: 2, Bytes: 4},
		AgentToAggregator: scarcity.Traffic{Count: 2, Bytes: 48}}
	if c := r.Counters(); c != want {
		t.Fatalf("reporter counts %v", c)
	}
}

func TestReporterValidation(t *testing.T) {
	if _, err := NewReporter(-1, 0); err == nil {
		t.Fatal("negative sender")
	}
	r, err := NewReporter(0, 0)
	requireNoError(t, err)
	if _, ok, err := r.Replica(nil, epoch); ok || err == nil {
		t.Fatal("empty pending table")
	}
	if _, ok, err := r.Agent([]res.Resources{{MemMi: -1}}, epoch); ok || err == nil {
		t.Fatal("negative free")
	}
	if r.Counters() != (Counters{}) {
		t.Fatal("invalid reports charged")
	}
}

func TestReporterSequenceBound(t *testing.T) {
	r, err := NewReporter(0, 0)
	requireNoError(t, err)
	r.replica.seq, r.agent.seq = math.MaxUint64, math.MaxUint64
	if _, ok, err := r.Replica([]uint16{1}, epoch); ok || err == nil {
		t.Fatal("replica sequence wrapped")
	}
	if _, ok, err := r.Agent(nil, epoch); ok || err == nil {
		t.Fatal("agent sequence wrapped")
	}
	if r.Counters() != (Counters{}) {
		t.Fatal("exhausted reports charged")
	}
}
