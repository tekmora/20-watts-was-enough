package driver

import (
	"fmt"
	"reflect"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/gate"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/scarcity"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/wire"
)

func testA4(t *testing.T) *Agent {
	t.Helper()
	cfg := agentConfig()
	cfg.A4 = &AgentA4{Classes: []res.Resources{resources(1)}, Variant: gate.A4, Aggregator: 20, Epoch: 3}
	a, err := NewAgent(cfg)
	check(t, err == nil, "new A4: %v", err)
	return a
}
func TestAgentA4ReportBoundaries(t *testing.T) {
	a := testA4(t)
	check(t, a.Wake().Equal(epoch().Add(time.Second)), "initial A4 wake: %v", a.Wake())
	check(t, len(handle(t, a, Timer{}, epoch())) == 0, "report at k=0")
	check(t, len(handle(t, a, Timer{}, epoch().Add(999*time.Millisecond))) == 0, "early report")
	effects := handle(t, a, Timer{}, epoch().Add(time.Second))
	check(t, len(effects) == 1, "first report: %v", effects)
	s, rep := decoded[wire.AgentReport](t, effects[0])
	check(t, s.Peer == 20 && s.Envelope.ID == "agent/0/1" && rep.Sender == 0 && rep.Epoch == 3 && rep.Seq == 1, "report routing: %v %v", s, rep)
	check(t, rep.SentAt.Equal(epoch().Add(time.Second)) && len(rep.Free) == 1 && rep.Free[0].CPUm == 10, "report free/time: %v", rep)
	check(t, a.Wake().Equal(epoch().Add(2*time.Second)) && a.Counters().ReportsSent == 1, "next boundary")
}
func TestAgentA4MissedBoundaries(t *testing.T) {
	a := testA4(t)
	at := epoch().Add(2500 * time.Millisecond)
	effects := handle(t, a, NodeChange{}, at)
	check(t, len(effects) == 1 && a.Counters().ReportsSent == 1, "missed boundaries burst: %v", effects)
	_, rep := decoded[wire.AgentReport](t, effects[0])
	check(t, rep.SentAt.Equal(at), "report sender time")
	check(t, a.Wake().Equal(epoch().Add(3*time.Second)), "missed boundary wake: %v", a.Wake())
	check(t, len(handle(t, a, Timer{}, epoch().Add(3*time.Second))) == 0 && a.Counters().ReportsDeferred == 1, "report cadence refusal")
	check(t, len(handle(t, a, Timer{}, epoch().Add(4*time.Second))) == 1, "cadence did not resume")
}
func TestAgentA4Context(t *testing.T) {
	a := testA4(t)
	v := scarcity.Versioned{Version: 1, Code: scarcity.Code{CPU: 3}}
	msg, err := wire.EncodeVersioned(v)
	check(t, err == nil, "version encode: %v", err)
	handle(t, a, frame(t, 20, "context", msg), epoch())
	handle(t, a, frame(t, 20, "duplicate", msg), epoch().Add(time.Millisecond))
	handle(t, a, frame(t, 7, "foreign", msg), epoch())
	check(t, a.Counters().ContextAccepted == 1 && a.Counters().ContextRefused == 1 && a.Counters().ProtocolFaults["context_foreign"] == 1, "context counters: %v", a.Counters())
	check(t, a.context.Context(epoch()) == v.Code && a.context.Context(epoch().Add(3*time.Second)) == v.Code, "receiver clock/context")
	check(t, a.context.Context(epoch().Add(3*time.Second+time.Nanosecond)) == (scarcity.Code{}), "context expiry")
	effects := enqueue(t, a, 20, reservation("bad", 1, 1), epoch())
	_, reply := decoded[wire.AdmitResult](t, effects[0])
	check(t, !reply.Accepted && a.Counters().ProtocolFaults["owner_mismatch"] == 1, "aggregator bound as owner")
	plain := testAgent(t)
	handle(t, plain, frame(t, 20, "context", msg), epoch())
	check(t, plain.Counters().ProtocolFaults["context_foreign"] == 1, "non-A4 accepted context")
}
func TestAgentProtocolDecodeAndUnexpected(t *testing.T) {
	a := testAgent(t)
	handle(t, a, Frame{Peer: 7, Envelope: wire.Envelope{ID: "bad", Type: "enqueue", Body: []byte("{")}}, epoch())
	handle(t, a, frame(t, 7, "unexpected", wire.AdmitResult{}), epoch())
	check(t, a.Counters().ProtocolFaults["decode"] == 1 && a.Counters().ProtocolFaults["admit_result_unexpected"] == 1, "fault vocabulary: %v", a.Counters())
}
func TestAgentWithdrawBound(t *testing.T) {
	for _, name := range []string{"cancel", "release"} {
		t.Run(name, func(t *testing.T) {
			a := testAgent(t)
			offer := firstOffer(t, enqueue(t, a, 7, reservation("one", 1, 2), epoch()))
			var msg any = wire.Cancel{ID: "one", Now: epoch().Add(time.Hour)}
			if name == "release" {
				msg = wire.Release{ID: "one", Reason: "binding rejected", Now: epoch().Add(time.Hour)}
			}
			effects := handle(t, a, frame(t, 7, "withdraw", msg), epoch())
			check(t, len(effects) == 0, "withdraw replied")
			check(t, !acceptOffer(t, a, 7, offer.ID, epoch()).Accepted && a.Counters().AcceptsStale == 1, "withdraw tracking retained")
			next := enqueue(t, a, 7, reservation("one", 1, 2), epoch())
			firstOffer(t, next)
		})
	}
}
func TestAgentHandleInvariantErrors(t *testing.T) {
	a := testAgent(t)
	effects, err := a.Handle(PodChange{Kind: PodBound}, epoch())
	check(t, err != nil && len(effects) == 0, "invalid observation accepted")
	effects, err = a.Handle(nil, epoch())
	check(t, err != nil && len(effects) == 0, "nil event accepted")
}

func TestAgentWithdrawForeign(t *testing.T) {
	for _, kind := range []string{"cancel", "release"} {
		for _, accepted := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/%v", kind, accepted), func(t *testing.T) {
				testWithdrawForeign(t, kind, accepted)
			})
		}
	}
}
func testWithdrawForeign(t *testing.T, kind string, accepted bool) {
	t.Helper()
	a := testAgent(t)
	o := firstOffer(t, enqueue(t, a, 7, reservation("owned", 1, 2), epoch()))
	enqueue(t, a, 8, reservation("blocked", 0, 11), epoch())
	if accepted {
		check(t, acceptOffer(t, a, 7, o.ID, epoch()).Accepted, "initial accept")
	}
	var msg any = wire.Cancel{ID: "owned"}
	if kind == "release" {
		msg = wire.Release{ID: "owned", Reason: "binding_completion"}
	}
	before := a.Counters().Core
	handle(t, a, frame(t, 8, "foreign", msg), epoch())
	owner, ok := a.core.Owner("owned")
	check(t, ok && owner == 1 && reflect.DeepEqual(before, a.Counters().Core), "foreign withdrawal touched core")
	check(t, a.Counters().ProtocolFaults["withdraw_foreign"] == 1, "missing foreign fault")
	if !accepted {
		check(t, acceptOffer(t, a, 7, o.ID, epoch()).Accepted, "foreign withdrawal consumed offer")
	}
	handle(t, a, frame(t, 7, "owner", msg), epoch())
	_, ok = a.core.Owner("owned")
	check(t, !ok, "owner withdrawal retained reservation")
	handle(t, a, frame(t, 8, "unknown", msg), epoch())
	check(t, a.Counters().ProtocolFaults["withdraw_foreign"] == 1, "unknown ID faulted")
}
