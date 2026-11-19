package a4

import (
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/aggregator"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/gate"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/scarcity"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/twolevel"
)

func contextAgent(t *testing.T, variant gate.Variant) (*Agent, []res.Resources) {
	t.Helper()
	classes := []res.Resources{unit, {CPUm: 4, MemMi: 4, Slots: 1}}
	a, err := NewAgent(0, []agent.Node{{Index: 0, Allocatable: snapshot{}.Allocatable(0)}}, classes, variant)
	if err != nil {
		t.Fatal(err)
	}
	if err := a.ObserveBound("occupied", 0, classes[1], epoch); err != nil {
		t.Fatal(err)
	}
	return a, classes
}

func enqueueClass(t *testing.T, a *Agent, id string, req res.Resources) {
	t.Helper()
	if err := a.Enqueue(agent.Reservation{ID: id, PodUID: id, Node: 0, Req: req, Deadline: epoch.Add(time.Hour)}, epoch); err != nil {
		t.Fatal(err)
	}
}

func sendContext(t *testing.T, a *Agent, classes []res.Resources) (*aggregator.Aggregator, scarcity.Versioned) {
	t.Helper()
	up, err := aggregator.NewReporter(0, 1)
	requireNoError(t, err)
	pending, err := Pending(0, []int{0}, []PodState{{UID: "small"}, {UID: "large", Class: 1}}, 2)
	requireNoError(t, err)
	replica, ok, err := up.Replica(pending, epoch)
	requireSuccess(t, ok, err)
	free, err := a.FreeByShard(twolevel.ShardSize)
	requireNoError(t, err)
	agentReport, ok, err := up.Agent(free, epoch)
	requireSuccess(t, ok, err)
	agg, err := aggregator.New(classes)
	requireNoError(t, err)
	for _, report := range []any{replica, agentReport} {
		ok, err := agg.Observe(report)
		requireSuccess(t, ok, err)
	}
	v, ok, err := agg.Send(0, epoch)
	requireSuccess(t, ok, err)
	if !a.AcceptContext(v, epoch) {
		t.Fatal("downward context")
	}
	return agg, v
}

func TestLoopVariantsAndAccounting(t *testing.T) {
	for _, tc := range []struct {
		name    string
		variant gate.Variant
		winner  string
	}{
		{name: "A4", variant: gate.A4, winner: "large"},
		{name: "A4-noctx", variant: gate.NoContext, winner: "small"},
		{name: "A4-nogate", variant: gate.NoGate, winner: "small"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a, classes := contextAgent(t, tc.variant)
			agg, v := sendContext(t, a, classes)
			if v.Code != (scarcity.Code{CPU: 3, Mem: 3, Slots: 2}) {
				t.Fatalf("context %v", v)
			}
			enqueueClass(t, a, "small", classes[0])
			enqueueClass(t, a, "large", classes[1])
			offers := a.Pump(epoch)
			if len(offers) != 1 || offers[0].Reservation.ID != tc.winner {
				t.Fatalf("variant winner %v", offers)
			}
			wantContext := v.Code
			if tc.variant == gate.NoContext {
				wantContext = scarcity.Code{}
			}
			if a.Context(epoch) != wantContext || a.AcceptContext(v, epoch.Add(time.Second)) {
				t.Fatal("context variant/duplicate acceptance")
			}
			want := aggregator.Counters{ReplicaToAggregator: scarcity.Traffic{Count: 1, Bytes: 4},
				AgentToAggregator: scarcity.Traffic{Count: 1, Bytes: 24}, AggregatorToAgent: scarcity.Traffic{Count: 1, Bytes: 3}}
			if agg.Counters() != want {
				t.Fatalf("variant failed to charge context %v", agg.Counters())
			}
		})
	}
}

func TestAgentContextExpiryReevaluatesAbstainedHead(t *testing.T) {
	a, classes := contextAgent(t, gate.A4)
	if a.Context(epoch) != (scarcity.Code{}) {
		t.Fatal("missing context was not zero")
	}
	if !a.AcceptContext(scarcity.Versioned{Code: scarcity.Code{CPU: 3}, Version: 1}, epoch) {
		t.Fatal("context refused")
	}
	enqueueClass(t, a, "small", classes[0])
	if offers := a.Pump(epoch.Add(3 * time.Second)); len(offers) != 0 {
		t.Fatal("context expired at exactly three seconds")
	}
	offers := a.Pump(epoch.Add(3*time.Second + time.Nanosecond))
	if len(offers) != 1 || offers[0].Reservation.ID != "small" || a.Counters().OfferExpiries != 0 {
		t.Fatalf("expired context failed to release gate %v", offers)
	}
}

func TestNewAgentValidation(t *testing.T) {
	for _, tc := range []struct {
		name    string
		index   int
		classes []res.Resources
		variant gate.Variant
	}{
		{name: "unknown_variant", classes: []res.Resources{unit}, variant: "invalid"},
		{name: "bad_mixture", variant: gate.A4},
		{name: "bad_agent", index: 4, classes: []res.Resources{unit}, variant: gate.A4},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := NewAgent(tc.index, nil, tc.classes, tc.variant); err == nil {
				t.Fatal("invalid agent accepted")
			}
		})
	}
}
