package driver

import (
	"fmt"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/sample"
	"reflect"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/wire"
)

func aggregatorConfig() AggregatorConfig {
	return AggregatorConfig{Classes: []res.Resources{resources(1)}, CellStart: epoch(), CellDeadline: epoch().Add(10 * time.Second)}
}
func testAggregator(t *testing.T) *Aggregator {
	t.Helper()
	g, err := NewAggregator(aggregatorConfig())
	check(t, err == nil, "new aggregator: %v", err)
	return g
}
func agentReport(sender int, seq uint64) wire.AgentReport {
	return wire.AgentReport{Sender: sender, Epoch: 1, Seq: seq, SentAt: epoch(), Free: []res.Resources{resources(10)}}
}
func observeAgent(t *testing.T, g *Aggregator, peer Peer, sender int, seq uint64, now time.Time) []Effect {
	t.Helper()
	return handle(t, g, frame(t, peer, fmt.Sprintf("report/%d/%d", sender, seq), agentReport(sender, seq)), now)
}
func TestAggregatorBindingAndCode(t *testing.T) {
	g := testAggregator(t)
	observeAgent(t, g, 3, 2, 1, epoch())
	effects := handle(t, g, Timer{}, epoch().Add(time.Second))
	check(t, len(effects) == 1, "code effects: %v", effects)
	s, code := decoded[wire.VersionedCode](t, effects[0])
	v, err := code.Versioned()
	check(t, err == nil && v.Version == 1 && s.Peer == 3 && s.Envelope.ID == "agg/2/1", "code round trip: %v %v %v", s, v, err)
	c := g.Counters()
	check(t, c.Observed == 1 && c.CodesSent == 1 && c.CodesUndeliverable == 3 && c.Core.AggregatorToAgent.Count == 1, "code counters: %v", c)
}
func TestAggregatorUnboundDoesNotSend(t *testing.T) {
	g := testAggregator(t)
	before := g.Counters().Core
	effects := handle(t, g, Timer{}, epoch().Add(time.Second))
	check(t, len(effects) == 0 && g.Counters().CodesUndeliverable == 4, "unbound sends: %v", effects)
	check(t, reflect.DeepEqual(before, g.Counters().Core), "core.Send called without peer: %v", g.Counters().Core)
	observeAgent(t, g, 3, 2, 1, epoch().Add(1500*time.Millisecond))
	effects = handle(t, g, Timer{}, epoch().Add(2*time.Second))
	_, code := decoded[wire.VersionedCode](t, effects[0])
	v, err := code.Versioned()
	check(t, err == nil && v.Version == 1, "undeliverable context advanced version: %v %v", v, err)
}
func TestAggregatorIdentityFaults(t *testing.T) {
	g := testAggregator(t)
	observeAgent(t, g, 3, 2, 1, epoch())
	observeAgent(t, g, 3, 1, 2, epoch())
	observeAgent(t, g, 4, 4, 1, epoch())
	observeAgent(t, g, 4, -1, 1, epoch())
	c := g.Counters()
	check(t, c.ProtocolFaults["sender_mismatch"] == 1 && c.ProtocolFaults["sender_range"] == 2 && c.Observed == 1, "identity faults: %v", c)
}
func TestAggregatorInvalidReportsAndUnexpected(t *testing.T) {
	g := testAggregator(t)
	handle(t, g, frame(t, 7, "invalid", wire.ReplicaReport{Sender: 0, Pending: []uint16{1, 2}}), epoch())
	handle(t, g, frame(t, 7, "unexpected", wire.Enqueue{}), epoch())
	handle(t, g, Frame{Peer: 7, Envelope: wire.Envelope{ID: "bad", Type: "agent_report", Body: []byte("{")}}, epoch())
	bad := agentReport(2, 1)
	bad.Free[0].CPUm = -1
	handle(t, g, frame(t, 3, "bad-free", bad), epoch())
	c := g.Counters()
	check(t, c.ProtocolFaults["replica_report_invalid"] == 1 && c.ProtocolFaults["enqueue_unexpected"] == 1, "report faults: %v", c)
	check(t, c.ProtocolFaults["decode"] == 1 && c.ProtocolFaults["agent_report_invalid"] == 1 && c.Observed == 0, "invalid reports observed: %v", c)
}
func TestAggregatorObservedAndIgnored(t *testing.T) {
	g := testAggregator(t)
	for _, seq := range []uint64{1, 1, 0, 2} {
		observeAgent(t, g, 3, 2, seq, epoch())
	}
	report := wire.ReplicaReport{Sender: 0, Epoch: 1, Seq: 1, Pending: []uint16{2}, SentAt: epoch()}
	for i := 0; i < 2; i++ {
		handle(t, g, frame(t, 8, fmt.Sprint(i), report), epoch())
	}
	c := g.Counters()
	check(t, c.Observed == 3 && c.Ignored == 3 && c.Core.AgentToAggregator.Count == 4 && c.Core.ReplicaToAggregator.Count == 2, "observation accounting: %v", c)
}
func TestAggregatorRebindAndClose(t *testing.T) {
	g := testAggregator(t)
	observeAgent(t, g, 3, 2, 1, epoch())
	observeAgent(t, g, 7, 2, 2, epoch())
	handle(t, g, PeerClosed{Peer: 3}, epoch())
	effects := handle(t, g, Timer{}, epoch().Add(time.Second))
	s, _ := decoded[wire.VersionedCode](t, effects[0])
	check(t, s.Peer == 7 && g.Counters().PeerRebinds == 1, "rebind lost: %v", s)
	handle(t, g, PeerClosed{Peer: 7}, epoch())
	effects = handle(t, g, Timer{}, epoch().Add(2*time.Second))
	check(t, len(effects) == 0 && g.Counters().CodesUndeliverable == 7, "closed peer retained")
}
func TestAggregatorBoundariesAndOrder(t *testing.T) {
	g := testAggregator(t)
	check(t, g.Wake().Equal(epoch().Add(time.Second)), "initial boundary")
	for dest := 0; dest < 4; dest++ {
		observeAgent(t, g, Peer(10+dest), dest, 1, epoch())
	}
	check(t, len(handle(t, g, Timer{}, epoch().Add(999*time.Millisecond))) == 0, "early code")
	effects := handle(t, g, Timer{}, epoch().Add(2500*time.Millisecond))
	check(t, len(effects) == 4 && g.Wake().Equal(epoch().Add(3*time.Second)), "missed boundary burst: %v", effects)
	for dest, effect := range effects {
		s, code := decoded[wire.VersionedCode](t, effect)
		v, err := code.Versioned()
		check(t, err == nil && v.Version == 1 && s.Peer == Peer(10+dest), "destination order: %v %v", s, v)
	}
	check(t, len(handle(t, g, Timer{}, epoch().Add(3*time.Second))) == 0 && g.Counters().CodesDenied == 4, "core cadence denial")
	handle(t, g, Timer{}, aggregatorConfig().CellDeadline)
	check(t, g.Wake().IsZero(), "deadline wake")
	sent := g.Counters().CodesSent
	check(t, len(handle(t, g, Timer{}, aggregatorConfig().CellDeadline.Add(time.Second))) == 0 && g.Counters().CodesSent == sent, "post-cell codes")
}
func TestAggregatorConstructorRefusals(t *testing.T) {
	cases := []struct {
		name   string
		change func(*AggregatorConfig)
	}{
		{"empty", func(c *AggregatorConfig) { c.Classes = nil }},
		{"invalid_class", func(c *AggregatorConfig) { c.Classes[0].CPUm = -1 }},
		{"zero_start", func(c *AggregatorConfig) { c.CellStart = time.Time{} }},
		{"deadline_equal", func(c *AggregatorConfig) { c.CellDeadline = c.CellStart }},
		{"deadline_before", func(c *AggregatorConfig) { c.CellDeadline = c.CellStart.Add(-time.Second) }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfg := aggregatorConfig()
			tc.change(&cfg)
			g, err := NewAggregator(cfg)
			check(t, err != nil && g == nil, "constructor accepted %s", tc.name)
		})
	}
}
func TestAggregatorCountersCopy(t *testing.T) {
	g := testAggregator(t)
	observeAgent(t, g, 3, 4, 1, epoch())
	before := g.Counters()
	copy := g.Counters()
	copy.ProtocolFaults["sender_range"] = 99
	check(t, g.Counters().ProtocolFaults["sender_range"] == 1, "fault snapshot aliases role state")
	check(t, reflect.DeepEqual(before, g.Counters()), "fault map aliased")
}

func replicaReport(sender int) wire.ReplicaReport {
	return wire.ReplicaReport{Sender: sender, Epoch: 1, Seq: 1, Pending: []uint16{1}, SentAt: epoch()}
}
func TestAggregatorReplicaIdentity(t *testing.T) {
	cases := []struct {
		name   string
		peer   Peer
		msg    any
		reason string
	}{
		{"negative", 9, replicaReport(-1), "replica_range"},
		{"too_large", 9, replicaReport(sample.MaxNodes), "replica_range"},
		{"negative_peer", -1, replicaReport(0), "replica_mismatch"},
		{"agent_peer", 3, replicaReport(0), "replica_mismatch"},
		{"another_replica", 8, replicaReport(1), "replica_mismatch"},
		{"replica_as_agent", 8, wire.AgentReport{Sender: 0}, "sender_mismatch"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			g := testAggregator(t)
			observeAgent(t, g, 3, 2, 1, epoch())
			handle(t, g, frame(t, 8, "replica", replicaReport(0)), epoch())
			before := g.Counters()
			handle(t, g, frame(t, tc.peer, "bad", tc.msg), epoch())
			after := g.Counters()
			check(t, after.ProtocolFaults[tc.reason] == 1, "fault: %v", after)
			check(t, after.Observed == before.Observed && reflect.DeepEqual(before.Core, after.Core), "fault reached core")
		})
	}
}
func TestAggregatorReplicaRebindClose(t *testing.T) {
	g := testAggregator(t)
	handle(t, g, frame(t, 8, "first", replicaReport(0)), epoch())
	handle(t, g, frame(t, 9, "second", replicaReport(0)), epoch())
	check(t, g.Counters().PeerRebinds == 1, "replica rebind not counted")
	handle(t, g, PeerClosed{Peer: 8}, epoch())
	handle(t, g, frame(t, 9, "wrong", replicaReport(1)), epoch())
	check(t, g.Counters().ProtocolFaults["replica_mismatch"] == 1, "old close erased replacement")
	handle(t, g, PeerClosed{Peer: 9}, epoch())
	handle(t, g, frame(t, 10, "new", replicaReport(0)), epoch())
	check(t, g.Counters().PeerRebinds == 1, "closed binding counted rebind")
	handle(t, g, frame(t, 9, "reuse", wire.AgentReport{Sender: 0, Free: []res.Resources{resources(1)}}), epoch())
	check(t, g.Counters().ProtocolFaults["sender_mismatch"] == 0, "closed replica peer remained bound")
}
