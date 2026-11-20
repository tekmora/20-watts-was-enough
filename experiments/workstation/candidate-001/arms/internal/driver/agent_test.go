package driver

import (
	"fmt"
	"reflect"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/gate"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/owner"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/wire"
)

func resources(n int64) res.Resources { return res.Resources{CPUm: n, MemMi: n, Slots: 1} }
func agentConfig() AgentConfig {
	return AgentConfig{Index: 0, Nodes: []agent.Node{{Index: 0, Allocatable: res.Resources{CPUm: 10, MemMi: 10, Slots: 10}}},
		Replicas: 3, CellStart: epoch(), CellDeadline: epoch().Add(10 * time.Second)}
}
func testAgent(t *testing.T) *Agent {
	t.Helper()
	a, err := NewAgent(agentConfig())
	check(t, err == nil, "new agent: %v", err)
	return a
}
func reservation(id string, owner int, n int64) agent.Reservation {
	return agent.Reservation{ID: id, PodUID: id, Owner: owner, Node: 0, Req: resources(n), Deadline: agentConfig().CellDeadline}
}
func frame(t *testing.T, peer Peer, id string, msg any) Frame {
	t.Helper()
	env, err := wire.Encode(id, msg)
	check(t, err == nil, "encode: %v", err)
	return Frame{Peer: peer, Envelope: env}
}
func handle(t *testing.T, role Role, event Event, now time.Time) []Effect {
	t.Helper()
	effects, err := role.Handle(event, now)
	check(t, err == nil, "handle %T: %v", event, err)
	return effects
}
func decoded[T any](t *testing.T, effect Effect) (Send, T) {
	t.Helper()
	s, ok := effect.(Send)
	check(t, ok, "effect type: %T", effect)
	msg, err := wire.Decode(s.Envelope)
	check(t, err == nil, "decode: %v", err)
	value, ok := msg.(T)
	check(t, ok, "message type: %T", msg)
	return s, value
}
func enqueue(t *testing.T, a *Agent, peer Peer, r agent.Reservation, now time.Time) []Effect {
	t.Helper()
	return handle(t, a, frame(t, peer, "req/"+r.ID, wire.Enqueue{Reservation: r, Now: epoch().Add(time.Hour)}), now)
}
func acceptOffer(t *testing.T, a *Agent, peer Peer, id string, now time.Time) wire.AcceptResult {
	t.Helper()
	effects := handle(t, a, frame(t, peer, "accept/"+id, wire.Accept{OfferID: id, Now: epoch().Add(time.Hour)}), now)
	check(t, len(effects) >= 1, "accept effects: %v", effects)
	s, result := decoded[wire.AcceptResult](t, effects[0])
	check(t, s.Peer == peer && s.Envelope.ID == "accept/"+id, "accept reply routing: %v", s)
	return result
}
func firstOffer(t *testing.T, effects []Effect) agent.Offer {
	t.Helper()
	check(t, len(effects) == 2, "enqueue effects: %v", effects)
	s, msg := decoded[wire.Offer](t, effects[1])
	check(t, s.Envelope.ID == msg.Offer.ID, "offer envelope identity")
	return msg.Offer
}
func TestAgentEnqueueAndAccept(t *testing.T) {
	a := testAgent(t)
	effects := enqueue(t, a, 7, reservation("one", 1, 2), epoch())
	s, reply := decoded[wire.AdmitResult](t, effects[0])
	check(t, reply.Accepted && reply.Error == "" && s.Envelope.ID == "req/one" && s.Peer == 7, "enqueue reply: %v %v", s, reply)
	offer := firstOffer(t, effects)
	offerSend := effects[1].(Send)
	check(t, offerSend.Peer == 7 && offer.Expires.Equal(epoch().Add(2*time.Second)), "offer: %v", offerSend)
	result := acceptOffer(t, a, 7, offer.ID, epoch())
	check(t, result.Accepted && result.Error == "" && result.OfferID == offer.ID, "accept: %v", result)
	check(t, a.Counters().Core.Accepts == 1, "core accept count")
}
func TestAgentQueueCapacity(t *testing.T) {
	a := testAgent(t)
	for i := 1; i <= agent.QueueCapacity+1; i++ {
		effects := enqueue(t, a, 7, reservation(fmt.Sprint(i), 1, 11), epoch())
		check(t, len(effects) == 1, "unfit reservation offered")
		_, reply := decoded[wire.AdmitResult](t, effects[0])
		check(t, reply.Accepted == (i <= agent.QueueCapacity), "enqueue %d accepted=%v error=%s", i, reply.Accepted, reply.Error)
		if i > agent.QueueCapacity {
			check(t, reply.Error != "", "queue rejection lacks error")
		}
	}
	check(t, a.Counters().Core.AgentRejects["queue_full"] == 1, "queue_full counter")
}
func TestAgentAcceptForeign(t *testing.T) {
	a := testAgent(t)
	offer := firstOffer(t, enqueue(t, a, 7, reservation("one", 1, 2), epoch()))
	enqueue(t, a, 8, reservation("other", 0, 11), epoch())
	before := a.Counters().Core
	result := acceptOffer(t, a, 8, offer.ID, epoch())
	check(t, !result.Accepted && result.Error != "", "foreign accept: %v", result)
	check(t, a.Counters().ProtocolFaults["accept_foreign"] == 1 && reflect.DeepEqual(before, a.Counters().Core), "foreign accept touched core")
	check(t, acceptOffer(t, a, 7, offer.ID, epoch()).Accepted, "owner offer was consumed")
}
func TestAgentAcceptStale(t *testing.T) {
	a := testAgent(t)
	enqueue(t, a, 7, reservation("blocked", 1, 11), epoch())
	result := acceptOffer(t, a, 7, "unknown", epoch())
	c := a.Counters()
	check(t, !result.Accepted && c.AcceptsStale == 1 && len(c.ProtocolFaults) == 0, "stale acceptance: %v %v", result, c)
}
func TestAgentUnboundRequests(t *testing.T) {
	cases := []struct {
		name    string
		msg     any
		replies int
	}{
		{"accept", wire.Accept{OfferID: "unknown"}, 1}, {"cancel", wire.Cancel{ID: "one"}, 0}, {"release", wire.Release{ID: "one"}, 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			a := testAgent(t)
			offer := firstOffer(t, enqueue(t, a, 7, reservation("one", 1, 2), epoch()))
			before := a.Counters().Core
			effects := handle(t, a, frame(t, 8, "unbound", tc.msg), epoch())
			check(t, len(effects) == tc.replies && a.Counters().ProtocolFaults[tc.name+"_unbound"] == 1, "unbound result: %v", effects)
			check(t, reflect.DeepEqual(before, a.Counters().Core), "unbound request touched core")
			check(t, acceptOffer(t, a, 7, offer.ID, epoch()).Accepted, "unbound request consumed offer")
		})
	}
}
func TestAgentIdentityFaults(t *testing.T) {
	cases := []struct {
		name  string
		peer  Peer
		owner int
	}{{"owner_mismatch", 7, 2}, {"owner_range", 8, 3}, {"owner_range", 8, -1}}
	for i, tc := range cases {
		t.Run(fmt.Sprintf("%s/%d", tc.name, i), func(t *testing.T) {
			a := testAgent(t)
			enqueue(t, a, 7, reservation("first", 1, 11), epoch())
			effects := enqueue(t, a, tc.peer, reservation("bad", tc.owner, 1), epoch())
			_, reply := decoded[wire.AdmitResult](t, effects[0])
			check(t, !reply.Accepted && reply.Error != "" && a.Counters().ProtocolFaults[tc.name] == 1, "identity refusal: %v", reply)
			check(t, a.Counters().Core.Offers == 0, "fault reached core")
		})
	}
}
func TestAgentAdmit(t *testing.T) {
	a := testAgent(t)
	for i, n := range []int64{9, 2} {
		effects := handle(t, a, frame(t, 7, fmt.Sprint(i), wire.Admit{Reservation: reservation(fmt.Sprint(i), 1, n)}), epoch())
		check(t, len(effects) == 1, "admit emitted offer")
		s, reply := decoded[wire.AdmitResult](t, effects[0])
		check(t, reply.Accepted == (i == 0) && s.Envelope.ID == fmt.Sprint(i), "admit reply: %v", reply)
	}
	check(t, a.Counters().Core.Accepts == 1, "admit core count")
}
func TestAgentLeaseExpiry(t *testing.T) {
	a := testAgent(t)
	end := epoch().Add(time.Second)
	leases := []owner.Lease{{Replica: 1, RenewTime: epoch(), Duration: time.Second}, {Replica: 3}, {Replica: -1}}
	handle(t, a, Leases{Leases: leases}, epoch())
	enqueue(t, a, 7, reservation("blocked", 1, 11), epoch())
	check(t, a.Wake().Equal(end.Add(time.Nanosecond)), "lease wake: %v", a.Wake())
	leases[0].Duration = time.Hour
	handle(t, a, Timer{}, end)
	check(t, a.Counters().OwnerReleases == 0, "lease expired at exact boundary")
	handle(t, a, Timer{}, end.Add(time.Nanosecond))
	check(t, a.Counters().OwnerReleases == 1 && a.Counters().ProtocolFaults["lease_range"] == 2, "lease counters: %v", a.Counters())
	effects := enqueue(t, a, 7, reservation("next", 1, 1), end.Add(time.Nanosecond))
	check(t, firstOffer(t, effects).Reservation.ID == "next", "expired owner queue survived")
	handle(t, a, Timer{}, end.Add(2*time.Nanosecond))
	check(t, a.Counters().OwnerReleases == 1, "duplicate owner release")
}
func TestAgentOfferBoundary(t *testing.T) {
	for _, expired := range []bool{false, true} {
		t.Run(fmt.Sprint(expired), func(t *testing.T) { testOfferBoundary(t, expired) })
	}
}
func testOfferBoundary(t *testing.T, expired bool) {
	t.Helper()
	a := testAgent(t)
	offer := firstOffer(t, enqueue(t, a, 7, reservation("one", 1, 2), epoch()))
	check(t, a.Wake().Equal(offer.Expires.Add(time.Nanosecond)), "offer wake: %v", a.Wake())
	effects := enqueue(t, a, 7, reservation("two", 1, 2), epoch())
	check(t, len(effects) == 1, "second live offer")
	if !expired {
		check(t, acceptOffer(t, a, 7, offer.ID, offer.Expires).Accepted, "exact expiry refused")
		return
	}
	effects = handle(t, a, Timer{}, offer.Expires.Add(time.Nanosecond))
	check(t, len(effects) == 1, "next offer missing: %v", effects)
	_, next := decoded[wire.Offer](t, effects[0])
	check(t, next.Offer.Reservation.ID == "two", "expired head retained")
	check(t, a.Counters().Core.OfferExpiries == 1, "expiry count")
	check(t, !acceptOffer(t, a, 7, offer.ID, offer.Expires.Add(time.Nanosecond)).Accepted && a.Counters().AcceptsStale == 1, "expired offer not stale")
}
func TestAgentPeerReplacementAndClose(t *testing.T) {
	a := testAgent(t)
	offer := firstOffer(t, enqueue(t, a, 7, reservation("one", 1, 2), epoch()))
	enqueue(t, a, 9, reservation("two", 1, 2), epoch())
	check(t, a.Counters().PeerRebinds == 1, "rebind not counted")
	handle(t, a, PeerClosed{Peer: 7}, epoch())
	check(t, acceptOffer(t, a, 9, offer.ID, epoch()).Accepted, "old close erased replacement")
	handle(t, a, PeerClosed{Peer: 9}, epoch())
	enqueue(t, a, 8, reservation("foreign", 0, 11), epoch())
	handle(t, a, Timer{}, epoch().Add(3*time.Second))
	check(t, a.Counters().OffersUndeliverable == 0, "unexpected undeliverable before next queue")
	// Release the second offer via its strict expiry, then pump a queued successor.
	a = testAgent(t)
	firstOffer(t, enqueue(t, a, 7, reservation("one", 1, 2), epoch()))
	enqueue(t, a, 7, reservation("two", 1, 2), epoch())
	handle(t, a, PeerClosed{Peer: 7}, epoch())
	effects := handle(t, a, Timer{}, epoch().Add(2*time.Second+time.Nanosecond))
	check(t, len(effects) == 0 && a.Counters().OffersUndeliverable == 1, "lost owner offer: %v", a.Counters())
}
func TestAgentPodObservations(t *testing.T) {
	for _, node := range []int{0, 1} {
		t.Run(fmt.Sprint(node), func(t *testing.T) {
			a := testAgent(t)
			firstOffer(t, enqueue(t, a, 7, reservation("pod", 1, 2), epoch()))
			handle(t, a, PodChange{Kind: PodPending}, epoch())
			handle(t, a, NodeChange{Deleted: true, Node: agent.Node{Index: 0}}, epoch())
			handle(t, a, PodChange{Kind: PodBound, Ref: bind.PodRef{UID: "pod"}, Node: node, Req: resources(2)}, epoch())
			left, err := a.core.Residual(0)
			check(t, err == nil, "residual: %v", err)
			want := int64(10)
			if node == 0 {
				want = 8
			}
			check(t, left.CPUm == want && a.Counters().PodBoundForeign == uint64(node), "bound debit: %v %v", left, a.Counters())
			check(t, a.Counters().NodeChangesIgnored == 1, "node change not counted")
			effects := enqueue(t, a, 7, reservation("pod", 1, 1), epoch())
			_, reply := decoded[wire.AdmitResult](t, effects[0])
			check(t, reply.Accepted, "UID reservation not removed")
			handle(t, a, PodChange{Kind: PodDeleted, Ref: bind.PodRef{UID: "pod"}}, epoch())
			left, err = a.core.Residual(0)
			check(t, err == nil && left.CPUm == 10, "delete residual: %v %v", left, err)
		})
	}
}
func TestAgentWakeAndCountersCopy(t *testing.T) {
	a := testAgent(t)
	check(t, a.Wake().Equal(agentConfig().CellDeadline), "idle wake")
	enqueue(t, a, 7, reservation("first", 1, 11), epoch())
	enqueue(t, a, 7, reservation("first", 1, 11), epoch())
	enqueue(t, a, 7, reservation("bad", 2, 11), epoch())
	before := a.Counters()
	copy := a.Counters()
	copy.ProtocolFaults["owner_mismatch"] = 99
	copy.Core.AgentRejects["test"] = 99
	check(t, a.Counters().ProtocolFaults["owner_mismatch"] == 1, "fault snapshot aliases role state")
	check(t, reflect.DeepEqual(before, a.Counters()), "counter maps aliased")
	handle(t, a, Timer{}, agentConfig().CellDeadline)
	check(t, a.Wake().IsZero(), "deadline wake nonzero")
}
func TestAgentConstructorRefusals(t *testing.T) {
	cases := []struct {
		name   string
		change func(*AgentConfig)
	}{
		{"index_low", func(c *AgentConfig) { c.Index = -1 }}, {"index_high", func(c *AgentConfig) { c.Index = 4 }},
		{"foreign", func(c *AgentConfig) { c.Nodes[0].Index = 1 }}, {"duplicate", func(c *AgentConfig) { c.Nodes = append(c.Nodes, c.Nodes[0]) }},
		{"replicas", func(c *AgentConfig) { c.Replicas = 0 }}, {"zero_start", func(c *AgentConfig) { c.CellStart = time.Time{} }},
		{"deadline_equal", func(c *AgentConfig) { c.CellDeadline = c.CellStart }}, {"deadline_before", func(c *AgentConfig) { c.CellDeadline = c.CellStart.Add(-time.Second) }},
		{"a4_empty", func(c *AgentConfig) { c.A4 = &AgentA4{Variant: gate.A4} }},
		{"a4_variant", func(c *AgentConfig) { c.A4 = &AgentA4{Classes: []res.Resources{resources(1)}, Variant: "bad"} }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfg := agentConfig()
			tc.change(&cfg)
			a, err := NewAgent(cfg)
			check(t, err != nil && a == nil, "constructor accepted %s", tc.name)
		})
	}
}
