// Package aggregator implements A4 upward demand/free reports and downward
// context. See experiments/candidates/001-adaptive-topology.md (Cluster-placement
// track, Arms, A4) and experiments/candidates/013-deficit-capability-routing.md
// (State and units). NO_RESULT development code; no scientific evidence.
package aggregator

import (
	"fmt"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/sample"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/scarcity"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/twolevel"
)

// ReplicaReport contains saturating counts in cell-class-table order.
type ReplicaReport struct {
	Sender     int
	Epoch, Seq uint64
	SentAt     time.Time
	Pending    []uint16
}

// AgentReport contains residual sums in global 100-node shard-index order.
type AgentReport struct {
	Sender     int
	Epoch, Seq uint64
	SentAt     time.Time
	Free       []res.Resources
}

// Counters measures each logical channel once at this aggregator boundary.
// Bytes are typed payload only: 2/class, 24/shard and 3/downward message.
// No upward transport envelope has been frozen by the development contract.
type Counters struct {
	ReplicaToAggregator, AgentToAggregator, AggregatorToAgent scarcity.Traffic
}

type destination struct {
	limiter *scarcity.Limiter
	next    time.Time
	set     bool
}

// Aggregator is serialized by its driver and belongs to one aggregator epoch.
// Retaining stale high-water marks prevents replay after expiry. Sender IDs
// bound replica storage to sample.MaxNodes and agent storage to AgentsPerCell.
type Aggregator struct {
	classes      []res.Resources
	replicas     map[int]ReplicaReport
	agents       map[int]AgentReport
	destinations [agent.AgentsPerCell]destination
	frame        scarcity.Versioned
	frameAt      time.Time
	framed       bool
	counts       Counters
}

// New validates and copies the cell mixture; a new epoch needs a new instance.
func New(classes []res.Resources) (*Aggregator, error) {
	if _, err := res.ClassMax(classes); err != nil {
		return nil, fmt.Errorf("aggregator new: %w", err)
	}
	a := &Aggregator{classes: append([]res.Resources{}, classes...),
		replicas: make(map[int]ReplicaReport), agents: make(map[int]AgentReport)}
	for i := range a.destinations {
		limiter, err := scarcity.NewLimiter(scarcity.MessageBits, scarcity.RateBits)
		if err != nil {
			return nil, fmt.Errorf("aggregator destination %d: %w", i, err)
		}
		a.destinations[i].limiter = limiter
	}
	return a, nil
}

// Observe accepts only typed reports, retaining the largest (epoch, seq) per
// sender. Ignored duplicate/old transmissions still incur payload accounting.
func (a *Aggregator) Observe(report any) (bool, error) {
	switch r := report.(type) {
	case ReplicaReport:
		return a.observeReplica(r)
	case AgentReport:
		return a.observeAgent(r)
	default:
		return false, fmt.Errorf("aggregator observe: unsupported report type %T", report)
	}
}

func (a *Aggregator) observeReplica(r ReplicaReport) (bool, error) {
	if r.Sender < 0 || r.Sender >= sample.MaxNodes || len(r.Pending) != len(a.classes) {
		return false, fmt.Errorf("aggregator replica report: invalid sender or class count")
	}
	a.counts.ReplicaToAggregator.Count++
	a.counts.ReplicaToAggregator.Bytes += uint64(2 * len(r.Pending))
	old, exists := a.replicas[r.Sender]
	if exists && !newer(r.Epoch, r.Seq, old.Epoch, old.Seq) {
		return false, nil
	}
	r.Pending = append([]uint16{}, r.Pending...)
	a.replicas[r.Sender] = r
	return true, nil
}

func (a *Aggregator) observeAgent(r AgentReport) (bool, error) {
	if err := validateFree(r.Sender, r.Free); err != nil {
		return false, fmt.Errorf("aggregator agent report: %w", err)
	}
	a.counts.AgentToAggregator.Count++
	a.counts.AgentToAggregator.Bytes += uint64(24 * len(r.Free))
	old, exists := a.agents[r.Sender]
	if exists && !newer(r.Epoch, r.Seq, old.Epoch, old.Seq) {
		return false, nil
	}
	r.Free = append([]res.Resources{}, r.Free...)
	a.agents[r.Sender] = r
	return true, nil
}

func validateFree(sender int, free []res.Resources) error {
	maxShards := (sample.MaxNodes + twolevel.ShardSize - 1) / twolevel.ShardSize
	if sender < 0 || sender >= agent.AgentsPerCell || len(free) > maxShards {
		return fmt.Errorf("free report: invalid sender or shard count")
	}
	for i, r := range free {
		if err := r.Validate(); err != nil {
			return fmt.Errorf("free report shard %d: %w", i, err)
		}
	}
	return nil
}

func newer(epoch, seq, oldEpoch, oldSeq uint64) bool {
	return epoch > oldEpoch || epoch == oldEpoch && seq > oldSeq
}

func live(sent, now time.Time) bool {
	return !now.Before(sent) && now.Sub(sent) <= scarcity.Lifetime
}

// Counters returns a value snapshot; no report slices are exposed.
func (a *Aggregator) Counters() Counters { return a.counts }
