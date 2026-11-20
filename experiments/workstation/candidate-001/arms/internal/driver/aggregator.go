package driver

import (
	"fmt"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/aggregator"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/wire"
)

// AggregatorConfig freezes the class table and cell interval.
type AggregatorConfig struct {
	// Classes contains the frozen resource class table.
	Classes []res.Resources
	// CellStart anchors the cell report boundaries.
	CellStart time.Time
	// CellDeadline must follow CellStart and bounds the final wake.
	CellDeadline time.Time
}

// AggregatorCounters snapshots driver observations and core traffic accounting.
type AggregatorCounters struct {
	// Core contains the underlying core counters.
	Core aggregator.Counters `json:"core"`
	// ProtocolFaults counts dropped frames by fixed protocol reason.
	ProtocolFaults map[string]uint64 `json:"protocol_faults"`
	// Observed counts reports accepted by the core.
	Observed uint64 `json:"observed"`
	// Ignored counts duplicate or older reports ignored by the core.
	Ignored uint64 `json:"ignored"`
	// CodesSent counts downward context frames emitted.
	CodesSent uint64 `json:"codes_sent"`
	// CodesDenied counts bound destinations refused by the core cadence or limiter.
	CodesDenied uint64 `json:"codes_denied"`
	// CodesUndeliverable counts destinations without a bound peer.
	CodesUndeliverable uint64 `json:"codes_undeliverable"`
	// PeerRebinds counts replacement connections for an established identity.
	PeerRebinds uint64 `json:"peer_rebinds"`
}

// Aggregator owns the upward reports and downward context state machine.
type Aggregator struct {
	core          *aggregator.Aggregator
	cadence       cadence
	deadline, now time.Time
	peers         map[Peer]int
	agents        map[int]Peer
	counts        AggregatorCounters
}

// NewAggregator validates and copies the cell mixture through the core.
func NewAggregator(cfg AggregatorConfig) (*Aggregator, error) {
	if err := validateCell(cfg.CellStart, cfg.CellDeadline); err != nil {
		return nil, fmt.Errorf("driver aggregator: %w", err)
	}
	core, err := aggregator.New(cfg.Classes)
	if err != nil {
		return nil, fmt.Errorf("driver aggregator core: %w", err)
	}
	return &Aggregator{core: core, cadence: newCadence(cfg.CellStart, cfg.CellDeadline), deadline: cfg.CellDeadline, now: cfg.CellStart,
		peers: make(map[Peer]int), agents: make(map[int]Peer), counts: AggregatorCounters{ProtocolFaults: make(map[string]uint64)}}, nil
}

// Handle observes one frame or connection event and emits due context in order.
func (g *Aggregator) Handle(ev Event, now time.Time) ([]Effect, error) {
	g.now = now
	switch e := ev.(type) {
	case Frame:
		g.frame(e)
	case PeerClosed:
		g.closePeer(e.Peer)
	case Timer, PodChange, NodeChange, Leases:
	default:
		return nil, fmt.Errorf("driver aggregator: unsupported event %T", ev)
	}
	if !g.cadence.due(now) {
		return nil, nil
	}
	var effects []Effect
	for dest := 0; dest < agent.AgentsPerCell; dest++ {
		peer, bound := g.agents[dest]
		if !bound {
			g.counts.CodesUndeliverable++
			continue
		}
		output, err := g.code(dest, peer, now)
		if err != nil {
			return nil, fmt.Errorf("driver aggregator destination %d: %w", dest, err)
		}
		effects = append(effects, output...)
	}
	return effects, nil
}
func (g *Aggregator) code(dest int, peer Peer, now time.Time) ([]Effect, error) {
	v, ok, err := g.core.Send(dest, now)
	if err != nil {
		return nil, fmt.Errorf("core send: %w", err)
	}
	if !ok {
		g.counts.CodesDenied++
		return nil, nil
	}
	msg, err := wire.EncodeVersioned(v)
	if err != nil {
		return nil, fmt.Errorf("versioned encode: %w", err)
	}
	effects, err := send(peer, fmt.Sprintf("agg/%d/%d", dest, v.Version), msg)
	if err != nil {
		return nil, fmt.Errorf("code encode: %w", err)
	}
	g.counts.CodesSent++
	return effects, nil
}
func (g *Aggregator) frame(f Frame) {
	msg, err := wire.Decode(f.Envelope)
	if err != nil {
		g.fault("decode")
		return
	}
	var report any
	switch m := msg.(type) {
	case wire.ReplicaReport:
		report = aggregator.ReplicaReport(m)
	case wire.AgentReport:
		if !g.identity(f.Peer, m.Sender) {
			return
		}
		report = aggregator.AgentReport(m)
	default:
		g.fault(f.Envelope.Type + "_unexpected")
		return
	}
	ok, err := g.core.Observe(report)
	if err != nil {
		g.fault(f.Envelope.Type + "_invalid")
		return
	}
	if ok {
		g.counts.Observed++
	} else {
		g.counts.Ignored++
	}
}
func (g *Aggregator) identity(peer Peer, sender int) bool {
	if sender < 0 || sender >= agent.AgentsPerCell {
		g.fault("sender_range")
		return false
	}
	if old, ok := g.peers[peer]; peer < 0 || (ok && old != sender) {
		g.fault("sender_mismatch")
		return false
	}
	if old, ok := g.agents[sender]; ok && old != peer {
		delete(g.peers, old)
		g.counts.PeerRebinds++
	}
	g.peers[peer], g.agents[sender] = sender, peer
	return true
}
func (g *Aggregator) closePeer(peer Peer) {
	if sender, ok := g.peers[peer]; ok {
		delete(g.agents, sender)
		delete(g.peers, peer)
	}
}
func (g *Aggregator) fault(reason string) { g.counts.ProtocolFaults[reason]++ }

// Wake returns the next boundary or deadline, and zero after the cell ends.
func (g *Aggregator) Wake() time.Time {
	if !g.now.Before(g.deadline) {
		return time.Time{}
	}
	return g.cadence.wake()
}

// Counters returns an independent copy, including the fault map.
func (g *Aggregator) Counters() AggregatorCounters {
	c := g.counts
	c.Core = g.core.Counters()
	c.ProtocolFaults = copyFaults(c.ProtocolFaults)
	return c
}
