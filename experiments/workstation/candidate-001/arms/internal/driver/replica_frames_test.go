package driver

import (
	"encoding/json"
	"reflect"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/owner"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/sample"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/stream"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/wire"
)

func TestReplicaConstructorRefusals(t *testing.T) {
	cases := []struct {
		name   string
		change func(*ReplicaConfig)
	}{
		{"unknown_arm", func(c *ReplicaConfig) { c.Arm = 4 }},
		{"zero_arm", func(c *ReplicaConfig) { c.Arm = 0 }},
		{"negative_index", func(c *ReplicaConfig) { c.Index = -1 }},
		{"index_at_limit", func(c *ReplicaConfig) { c.Index = c.Replicas }},
		{"replicas", func(c *ReplicaConfig) { c.Replicas = 0 }},
		{"one_node", func(c *ReplicaConfig) { c.Nodes = c.Nodes[:1] }},
		{"too_many_nodes", func(c *ReplicaConfig) { c.Nodes = make([]agent.Node, sample.MaxNodes+1) }},
		{"unordered_nodes", func(c *ReplicaConfig) { c.Nodes[1].Index = 2 }},
		{"name_length", func(c *ReplicaConfig) { c.NodeNames = c.NodeNames[:1] }},
		{"empty_name", func(c *ReplicaConfig) { c.NodeNames[0] = "" }},
		{"duplicate_name", func(c *ReplicaConfig) { c.NodeNames[1] = c.NodeNames[0] }},
		{"duplicate_peer", func(c *ReplicaConfig) { c.AgentPeers[1] = c.AgentPeers[0] }},
		{"negative_peer", func(c *ReplicaConfig) { c.AgentPeers[0] = -1 }},
		{"nil_random", func(c *ReplicaConfig) { c.Random = nil }},
		{"typed_nil_random", func(c *ReplicaConfig) { c.Random = (*stream.Generator)(nil) }},
		{"A1_weights", func(c *ReplicaConfig) { c.Weights = weightParams() }},
		{"A3_weights", func(c *ReplicaConfig) { c.Arm = ArmA3 }},
		{"A3f_weights", func(c *ReplicaConfig) { c.Arm = ArmA3f }},
		{"max_pods", func(c *ReplicaConfig) { c.MaxPods = 0 }},
		{"max_calls", func(c *ReplicaConfig) { c.MaxCalls = 0 }},
		{"zero_start", func(c *ReplicaConfig) { c.CellStart = time.Time{} }},
		{"deadline_equal", func(c *ReplicaConfig) { c.CellDeadline = c.CellStart }},
		{"deadline_before", func(c *ReplicaConfig) { c.CellDeadline = c.CellStart.Add(-time.Second) }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfg := replicaConfig(ArmA1)
			tc.change(&cfg)
			r, err := NewReplica(cfg)
			check(t, err != nil && r == nil, "accepted %s", tc.name)
		})
	}
}
func TestReplicaFrameFaults(t *testing.T) {
	cases := []struct {
		name        string
		peer        Peer
		owner, node int
		reason      string
	}{
		{"foreign_peer", 99, 0, 0, "offer_peer"},
		{"foreign_owner", 10, 1, 0, "offer_foreign"},
		{"wrong_agent", 11, 0, 0, "offer_peer_mismatch"},
		{"negative_node", 10, 0, -1, "offer_peer_mismatch"},
		{"out_of_range_node", 10, 0, 8, "offer_peer_mismatch"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := testReplica(t, replicaConfig(ArmA1))
			o := agent.Offer{ID: "offer", Reservation: agent.Reservation{ID: "r", PodUID: "pod", Owner: tc.owner, Node: tc.node}}
			effects := handle(t, r, frame(t, tc.peer, "offer", wire.Offer{Offer: o}), epoch())
			check(t, len(effects) == 0 && r.Counters().ProtocolFaults[tc.reason] == 1, "offer fault: %v", r.Counters())
		})
	}
}
func TestReplicaDecodeUnexpectedAndStale(t *testing.T) {
	r := testReplica(t, replicaConfig(ArmA1))
	handle(t, r, Frame{Peer: 10, Envelope: wire.Envelope{ID: "bad", Type: "offer", Body: []byte("{")}}, epoch())
	handle(t, r, frame(t, 10, "unexpected", wire.Enqueue{}), epoch())
	handle(t, r, frame(t, 10, "stale", wire.AdmitResult{}), epoch())
	handle(t, r, frame(t, 10, "stale", wire.AcceptResult{OfferID: "stale"}), epoch())
	handle(t, r, PeerClosed{Peer: 99}, epoch())
	handle(t, r, NodeChange{}, epoch())
	handle(t, r, pendingPod("tracked"), epoch())
	handle(t, r, PodChange{Kind: PodBound, Node: 8, Ref: bind.PodRef{UID: "tracked"}}, epoch())
	c := r.Counters()
	check(t, c.ProtocolFaults["decode"] == 1 && c.ProtocolFaults["enqueue_unexpected"] == 1 && c.ProtocolFaults["peer_unknown"] == 1, "fault reasons: %v", c)
	check(t, c.ProtocolFaults["pod_node_range"] == 1 && c.AdmitResultsStale == 1 && c.AcceptResultsStale == 1 && c.NodeChangesIgnored == 1, "fault counts: %v", c)
}
func TestReplicaOrphanAndStaleOffer(t *testing.T) {
	r := testReplica(t, replicaConfig(ArmA1))
	o := agent.Offer{ID: "offer", Reservation: agent.Reservation{ID: "r", PodUID: "unknown", Owner: 0, Node: 0}}
	effects := handle(t, r, frame(t, 10, "offer", wire.Offer{Offer: o}), epoch())
	_, cancel := decoded[wire.Cancel](t, effects[0])
	check(t, cancel.ID == "r" && r.Counters().OffersOrphaned == 1, "orphan not cancelled")
	reservations := reservationsFrom(t, handle(t, r, pendingPod("pod"), epoch()))
	o = agent.Offer{ID: "expired", Reservation: reservations[0], Expires: epoch().Add(-time.Nanosecond)}
	peer := r.cfg.AgentPeers[o.Reservation.Node%4]
	effects = handle(t, r, frame(t, peer, "expired", wire.Offer{Offer: o}), epoch())
	decoded[wire.Cancel](t, effects[0])
	check(t, r.Counters().AcceptsSent == 0, "expired offer accepted")
}
func TestReplicaCopiesAndJSON(t *testing.T) {
	cfg := replicaConfig(ArmA3)
	r := testReplica(t, cfg)
	cfg.NodeNames[0], cfg.Nodes[0].Index = "changed", 55
	check(t, r.cfg.NodeNames[0] == "node-0" && r.cfg.Nodes[0].Index == 0, "configuration aliased")
	handle(t, r, PeerClosed{Peer: 99}, epoch())
	before := r.Counters()
	copy := r.Counters()
	copy.ProtocolFaults["peer_unknown"] = 99
	check(t, r.Counters().ProtocolFaults["peer_unknown"] == 1, "fault snapshot aliases role state")
	check(t, reflect.DeepEqual(before, r.Counters()), "counter fault map aliased")
	w := weightSnapshot(t, r)
	w[0] = 99
	check(t, weightSnapshot(t, r)[0] != 99, "weights aliased")
	for _, counters := range []any{r.Counters(), testAgent(t).Counters(), testAggregator(t).Counters()} {
		body, err := json.Marshal(counters)
		check(t, err == nil, "marshal counters: %v", err)
		var fields map[string]json.RawMessage
		err = json.Unmarshal(body, &fields)
		check(t, err == nil && fields["core"] != nil && fields["protocol_faults"] != nil && fields["peer_rebinds"] != nil, "flat counters: %s, %v", body, err)
		check(t, fields["RoleCounters"] == nil, "embedded counters nested")
	}
}
func TestReplicaInvalidPodsAndLeases(t *testing.T) {
	r := testReplica(t, replicaConfig(ArmA1))
	bad := pendingPod("bad")
	bad.Req.CPUm = -1
	handle(t, r, bad, epoch())
	handle(t, r, pendingPod("bad"), epoch())
	check(t, r.Counters().PodsInvalid == 1 && r.Counters().Probes == 0, "invalid pod restarted")
	leases := twoLeases()
	leases.Leases = append(leases.Leases, owner.Lease{Replica: -1}, owner.Lease{Replica: 2})
	handle(t, r, leases, epoch())
	leases.Leases[0].Replica = 1
	check(t, r.Counters().ProtocolFaults["lease_range"] == 2 && r.leases[0].Replica == 0, "lease validation/copy")
	for _, event := range []Event{nil, PodChange{Kind: 99}} {
		effects, err := r.Handle(event, epoch())
		check(t, err != nil && len(effects) == 0, "invalid event accepted: %T", event)
	}
}

func TestReplicaAcceptRefused(t *testing.T) {
	r := testReplica(t, replicaConfig(ArmA1))
	reservations := reservationsFrom(t, handle(t, r, pendingPod("pod"), epoch()))
	o := agent.Offer{ID: "refused", Reservation: reservations[0], Expires: epoch().Add(time.Second)}
	peer := r.cfg.AgentPeers[o.Reservation.Node%4]
	handle(t, r, frame(t, peer, "offer", wire.Offer{Offer: o}), epoch())
	handle(t, r, frame(t, peer, "refused", wire.AcceptResult{OfferID: o.ID}), epoch())
	check(t, r.Counters().Requeues == 1 && r.Counters().BindCalls == 0 && r.Wake().Equal(epoch().Add(100*time.Millisecond)), "refused accept did not retry")
}

func TestReplicaAdmitAcknowledgements(t *testing.T) {
	r := testReplica(t, replicaConfig(ArmA1))
	reservations := reservationsFrom(t, handle(t, r, pendingPod("pod"), epoch()))
	first := reservations[0]
	peer := r.cfg.AgentPeers[first.Node%4]
	handle(t, r, frame(t, peer, first.ID, wire.AdmitResult{Accepted: true}), epoch())
	handle(t, r, frame(t, peer, first.ID, wire.AdmitResult{Accepted: false}), epoch())
	check(t, r.Counters().AdmitResultsStale == 1 && r.Counters().EnqueuesRefused == 0, "duplicate acknowledgement changed coordinator")
	second := reservations[1]
	peer = r.cfg.AgentPeers[second.Node%4]
	handle(t, r, frame(t, peer, second.ID, wire.AdmitResult{Accepted: false}), epoch())
	check(t, r.Counters().Requeues == 0 && r.Wake().Equal(r.cfg.CellDeadline), "one refused reservation retried live sibling")
	selectReservationAfterRefusal(t, r, first)
}
func selectReservationAfterRefusal(t *testing.T, r *Replica, reservation agent.Reservation) {
	t.Helper()
	o := replicaOffer(reservation, epoch())
	peer := r.cfg.AgentPeers[reservation.Node%4]
	effects := handle(t, r, frame(t, peer, o.ID, wire.Offer{Offer: o}), epoch())
	check(t, len(effects) == 1, "surviving reservation did not accept")
	decoded[wire.Accept](t, effects[0])
}
