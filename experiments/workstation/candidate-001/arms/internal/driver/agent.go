package driver

import (
	"fmt"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/a4"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/aggregator"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/gate"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/owner"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/twolevel"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/wire"
)

// AgentConfig freezes node ownership, replica range, and the cell interval.
type AgentConfig struct {
	// Index identifies this agent in [0, agent.AgentsPerCell).
	Index int
	// Nodes contains only synced nodes owned by Index.
	Nodes []agent.Node
	// Replicas bounds valid reservation owners and replica lease indices.
	Replicas int
	// CellStart anchors the cell report boundaries.
	CellStart time.Time
	// CellDeadline must follow CellStart and bounds the final wake.
	CellDeadline time.Time
	// A4 enables context gating and reporting when non-nil.
	A4 *AgentA4
}

// AgentA4 configures context gating and the upward report channel.
type AgentA4 struct {
	// Classes contains the frozen resource class table.
	Classes []res.Resources
	// Variant selects A4 or a gate-supported development ablation.
	Variant gate.Variant
	// Aggregator identifies the aggregator connection.
	Aggregator Peer
	// Epoch identifies this reporter lifetime.
	Epoch uint64
}

// AgentCounters is an independent snapshot of local driver and core counts.
type AgentCounters struct {
	// Core contains the underlying core counters.
	Core agent.Counters `json:"core"`
	// ProtocolFaults counts dropped frames by fixed protocol reason.
	ProtocolFaults map[string]uint64 `json:"protocol_faults"`
	// OffersSent counts offers addressed to a bound owner.
	OffersSent uint64 `json:"offers_sent"`
	// OffersUndeliverable counts offers without a bound owner peer.
	OffersUndeliverable uint64 `json:"offers_undeliverable"`
	// AcceptsStale counts Accept races for untracked offer IDs.
	AcceptsStale uint64 `json:"accepts_stale"`
	// PodBoundForeign counts bound observations outside the owned node set.
	PodBoundForeign uint64 `json:"pod_bound_foreign"`
	// PeerRebinds counts replacement connections for an established identity.
	PeerRebinds uint64 `json:"peer_rebinds"`
	// NodeChangesIgnored counts changes to the frozen node set.
	NodeChangesIgnored uint64 `json:"node_changes_ignored"`
	// OwnerReleases counts formerly live replicas released after lease loss.
	OwnerReleases uint64 `json:"owner_releases"`
	// ContextAccepted counts applied context versions.
	ContextAccepted uint64 `json:"context_accepted"`
	// ContextRefused counts context versions refused by the receiver.
	ContextRefused uint64 `json:"context_refused"`
	// ReportsSent counts emitted upward free reports.
	ReportsSent uint64 `json:"reports_sent"`
	// ReportsDeferred counts due reports refused by reporter cadence.
	ReportsDeferred uint64 `json:"reports_deferred"`
}

// Agent owns a node-agent state machine; callers serialize all method calls.
type Agent struct {
	core            *agent.Agent
	context         *a4.Agent
	reporter        *aggregator.Reporter
	index, replicas int
	aggregator      Peer
	deadline, now   time.Time
	cadence         cadence
	peers           map[Peer]int
	owners          map[int]Peer
	nodes           map[int]bool
	leases          []owner.Lease
	live            map[int]bool
	offers          offerBook
	counts          AgentCounters
}

// NewAgent validates the frozen configuration and constructs the core role.
func NewAgent(cfg AgentConfig) (*Agent, error) {
	if err := validateCell(cfg.CellStart, cfg.CellDeadline); err != nil {
		return nil, fmt.Errorf("driver agent: %w", err)
	}
	if cfg.Replicas < 1 {
		return nil, fmt.Errorf("driver agent: invalid replica count")
	}
	a := &Agent{index: cfg.Index, replicas: cfg.Replicas, deadline: cfg.CellDeadline, now: cfg.CellStart,
		cadence: newCadence(cfg.CellStart, cfg.CellDeadline), peers: make(map[Peer]int), owners: make(map[int]Peer),
		nodes: make(map[int]bool), live: make(map[int]bool), offers: newOfferBook(), counts: AgentCounters{ProtocolFaults: make(map[string]uint64)}}
	if err := a.newCore(cfg); err != nil {
		return nil, fmt.Errorf("driver agent: %w", err)
	}
	// The core constructor has bounded and validated cfg.Nodes.
	for _, n := range cfg.Nodes {
		a.nodes[n.Index] = true
	}
	return a, nil
}
func (a *Agent) newCore(cfg AgentConfig) error {
	var err error
	if cfg.A4 == nil {
		a.core, err = agent.New(cfg.Index, cfg.Nodes, nil)
	} else {
		if cfg.A4.Aggregator < 0 {
			return fmt.Errorf("negative aggregator peer")
		}
		a.context, err = a4.NewAgent(cfg.Index, cfg.Nodes, cfg.A4.Classes, cfg.A4.Variant)
		if err == nil {
			a.core = a.context.Agent
			a.aggregator = cfg.A4.Aggregator
			a.reporter, err = aggregator.NewReporter(cfg.Index, cfg.A4.Epoch)
		}
	}
	if err != nil {
		return fmt.Errorf("construct core: %w", err)
	}
	return nil
}

// Handle applies one receiver-timed event, then reports and pumps offers.
func (a *Agent) Handle(ev Event, now time.Time) ([]Effect, error) {
	a.now = now
	a.offers.expire(now)
	effects, err := a.event(ev, now)
	if err != nil {
		return nil, fmt.Errorf("driver agent event: %w", err)
	}
	reports, err := a.report(now)
	if err != nil {
		return nil, fmt.Errorf("driver agent report: %w", err)
	}
	offers, err := a.pump(now)
	if err != nil {
		return nil, fmt.Errorf("driver agent pump: %w", err)
	}
	return append(append(effects, reports...), offers...), nil
}
func (a *Agent) event(ev Event, now time.Time) ([]Effect, error) {
	switch e := ev.(type) {
	case Frame:
		return a.frame(e, now)
	case PeerClosed:
		a.closePeer(e.Peer)
	case PodChange:
		return nil, a.pod(e, now)
	case NodeChange:
		a.counts.NodeChangesIgnored++
	case Leases:
		a.snapshot(e.Leases)
		a.expireOwners(now)
	case Timer:
		a.expireOwners(now)
	default:
		return nil, fmt.Errorf("unsupported event %T", ev)
	}
	return nil, nil
}
func (a *Agent) pod(e PodChange, now time.Time) error {
	switch e.Kind {
	case PodBound:
		if !a.nodes[e.Node] {
			a.counts.PodBoundForeign++
		}
		if err := a.core.ObserveBound(e.Ref.UID, e.Node, e.Req, now); err != nil {
			return fmt.Errorf("observe bound: %w", err)
		}
		a.offers.removeSet(a.offers.byUID[e.Ref.UID])
	case PodDeleted:
		a.core.ObserveDeleted(e.Ref.UID, now)
		a.offers.removeSet(a.offers.byUID[e.Ref.UID])
	case PodPending:
	default:
		return fmt.Errorf("unknown pod kind %d", e.Kind)
	}
	return nil
}
func (a *Agent) snapshot(leases []owner.Lease) {
	a.leases = make([]owner.Lease, 0, len(leases))
	// Input snapshot length bounds validation; only in-range entries are retained.
	for _, lease := range leases {
		if lease.Replica < 0 || lease.Replica >= a.replicas {
			a.fault("lease_range")
			continue
		}
		a.leases = append(a.leases, lease)
	}
}
func (a *Agent) expireOwners(now time.Time) {
	live := make(map[int]bool)
	// owner.Live returns no more entries than the retained snapshot.
	for _, replica := range owner.Live(a.leases, now) {
		live[replica] = true
	}
	// Replica index range bounds live state. Ascending order is deterministic.
	for replica := 0; replica < a.replicas; replica++ {
		if a.live[replica] && !live[replica] {
			a.core.ReleaseOwner(replica, now)
			a.offers.removeSet(a.offers.byOwner[replica])
			a.counts.OwnerReleases++
		}
	}
	a.live = live
}
func (a *Agent) report(now time.Time) ([]Effect, error) {
	if a.reporter == nil || !a.cadence.due(now) {
		return nil, nil
	}
	free, err := a.core.FreeByShard(twolevel.ShardSize)
	if err != nil {
		return nil, fmt.Errorf("free by shard: %w", err)
	}
	rep, ok, err := a.reporter.Agent(free, now)
	if err != nil {
		return nil, fmt.Errorf("reporter agent: %w", err)
	}
	if !ok {
		a.counts.ReportsDeferred++
		return nil, nil
	}
	effects, err := send(a.aggregator, fmt.Sprintf("agent/%d/%d", a.index, rep.Seq), wire.AgentReport(rep))
	if err != nil {
		return nil, fmt.Errorf("report encode: %w", err)
	}
	a.counts.ReportsSent++
	return effects, nil
}
func (a *Agent) pump(now time.Time) ([]Effect, error) {
	var offers []agent.Offer
	if a.context != nil {
		offers = a.context.Pump(now)
	} else {
		offers = a.core.Pump(now)
	}
	var effects []Effect
	// Pump returns at most one offer per owned node.
	for _, offer := range offers {
		a.offers.track(offer)
		peer, ok := a.owners[offer.Reservation.Owner]
		if !ok {
			a.counts.OffersUndeliverable++
			continue
		}
		output, err := send(peer, offer.ID, wire.Offer{Offer: offer})
		if err != nil {
			return nil, fmt.Errorf("offer encode: %w", err)
		}
		effects = append(effects, output...)
		a.counts.OffersSent++
	}
	return effects, nil
}

// Wake returns the earliest strict expiry, report boundary, or cell deadline.
func (a *Agent) Wake() time.Time {
	if !a.now.Before(a.deadline) {
		return time.Time{}
	}
	wake := earlier(a.deadline, a.offers.wake())
	// The retained snapshot length bounds lease traversal.
	for _, lease := range a.leases {
		expiry := lease.RenewTime.Add(lease.Duration)
		if a.live[lease.Replica] && !expiry.Before(a.now) {
			wake = earlier(wake, expiry.Add(time.Nanosecond))
		}
	}
	if a.reporter != nil {
		wake = earlier(wake, a.cadence.wake())
	}
	return wake
}

// Counters copies maps as well as the core's independent counters.
func (a *Agent) Counters() AgentCounters {
	c := a.counts
	c.Core = a.core.Counters()
	c.ProtocolFaults = copyFaults(c.ProtocolFaults)
	return c
}
func (a *Agent) fault(reason string) { a.counts.ProtocolFaults[reason]++ }
func (a *Agent) closePeer(peer Peer) {
	if owner, ok := a.peers[peer]; ok {
		delete(a.owners, owner)
		delete(a.peers, peer)
	}
}
