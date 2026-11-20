package driver

import (
	"fmt"
	"slices"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/a4"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/aggregator"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/latebind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/multibind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/owner"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/sample"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/weights"
)

// Arm selects a frozen candidate-001 placement mechanism.
type Arm uint8

const (
	// ArmA1 uses uniform late-binding probes.
	ArmA1 Arm = iota + 1
	// ArmA3 reinforces replica-local weights on accepted Bindings.
	ArmA3
	// ArmA3f freezes A3 weights after warm-up.
	ArmA3f
)

const (
	// ArmA2 uses ranked multibind commits.
	ArmA2 Arm = iota + 4
	// ArmA4 uses ranked late binding with agent context and gating.
	ArmA4
	// ArmA4NoCtx disables context at the agent only.
	ArmA4NoCtx
	// ArmA4NoGate disables gating at the agent only.
	ArmA4NoGate
)

// RandomSource supplies both uniform and bounded probe-stream draws.
type RandomSource interface {
	sample.BoundedSource
	sample.UniformSource
}

// ReplicaConfig freezes identity, node routing, bounds and cell time.
type ReplicaConfig struct {
	// Arm selects the frozen placement mechanism.
	Arm Arm
	// Index is this replica's Binding owner and lease index.
	Index int
	// Replicas bounds valid lease indices; Index must be smaller.
	Replicas int
	// Nodes contains the dense frozen cell node indices, with at least two nodes.
	Nodes []agent.Node
	// NodeNames maps each node index to a unique nonempty Binding target.
	NodeNames []string
	// AgentPeers routes node i to agent i modulo AgentsPerCell.
	AgentPeers [agent.AgentsPerCell]Peer
	// Random is the exclusively owned F3 probe stream.
	Random RandomSource
	// Weights configures A3/A3f; A1 requires zero parameters.
	Weights weights.Params
	// Cp is the sampled shard fraction for A2/A4; other arms require zero.
	Cp float64
	// Np is the sampled node fraction for A2/A4; other arms require zero.
	Np float64
	// Classes is the exact frozen A4 pod mixture; other arms require none.
	Classes []res.Resources
	// Aggregator is the distinct A4 report destination; other arms require zero.
	Aggregator Peer
	// Epoch identifies the A4 reporter lifetime; other arms require zero.
	Epoch uint64
	// RehashLogMax caps R38 live-set evidence entries (1..4096).
	RehashLogMax int
	// MaxPods bounds all tracked UIDs, including unowned records and tombstones.
	MaxPods int
	// MaxCalls caps outstanding Binding, reconcile and commit calls jointly.
	MaxCalls int
	// CellStart is the earliest permitted probe time.
	CellStart time.Time
	// CellDeadline bounds every pod and reservation; it must follow CellStart.
	CellDeadline time.Time
}

type replicaPhase uint8

const (
	replicaProbing replicaPhase = iota + 1
	replicaAccepting
	replicaBinding
	replicaReconciling
	replicaParked
	replicaRetrying
	replicaCommitting
)

type replicaPod struct {
	observation  PodChange
	latest       PodChange
	a2           *multibind.Pod
	a2Cached     bind.Counters
	a2Result     multibind.Result
	a4           *a4.Replica
	class        int
	coordinator  *latebind.Coordinator
	phase        replicaPhase
	tombstone    bool
	attempt      int
	reservations []agent.Reservation
	acceptID     string
	call         *replicaCall
	held         [3]*PodChange
	accounted    bind.Counters
	reconciled   bool
}

// Replica serializes multibind and late-binding coordination; time and I/O are injected.
type Replica struct {
	cfg                  ReplicaConfig
	view                 *replicaView
	reporter             *aggregator.Reporter
	cadence              cadence
	aggregatorClosed     bool
	table                *weights.Table
	pods                 map[string]*replicaPod
	enqueues             map[string]*replicaPod
	closed               [agent.AgentsPerCell]bool
	leases               []owner.Lease
	live                 []int
	now                  time.Time
	started, deadlineRan bool
	retries              retryBook
	calls                map[uint64]*replicaCall
	queue                []*replicaCall
	token                uint64
	counts               ReplicaCounters
}

// NewReplica validates and copies configuration without drawing random values.
func NewReplica(cfg ReplicaConfig) (*Replica, error) {
	if err := validateRehashLog(cfg); err != nil {
		return nil, fmt.Errorf("driver replica: %w", err)
	}
	if err := validateReplica(cfg); err != nil {
		return nil, fmt.Errorf("driver replica: %w", err)
	}
	r := &Replica{cfg: cfg, now: cfg.CellStart, pods: make(map[string]*replicaPod),
		enqueues: make(map[string]*replicaPod), calls: make(map[uint64]*replicaCall), retries: newRetryBook()}
	r.counts.RehashLog = make([]RehashEntry, 0, cfg.RehashLogMax)
	r.cfg.Nodes = slices.Clone(cfg.Nodes)
	r.cfg.NodeNames = slices.Clone(cfg.NodeNames)
	if cfg.Arm == ArmA3 || cfg.Arm == ArmA3f {
		var err error
		r.table, err = weights.New(len(cfg.Nodes), cfg.Weights, cfg.Arm == ArmA3f)
		if err != nil {
			return nil, fmt.Errorf("driver replica weights: %w", err)
		}
	}
	if err := r.initRanked(); err != nil {
		return nil, fmt.Errorf("driver replica ranked: %w", err)
	}
	return r, nil
}

func validateReplica(c ReplicaConfig) error {
	if err := validateCell(c.CellStart, c.CellDeadline); err != nil {
		return fmt.Errorf("replica cell: %w", err)
	}
	if c.Arm < ArmA1 || c.Arm > ArmA4NoGate {
		return fmt.Errorf("unknown arm %d", c.Arm)
	}
	if err := validateReplicaIdentity(c); err != nil {
		return fmt.Errorf("replica identity: %w", err)
	}
	if c.Arm != ArmA3 && c.Arm != ArmA3f && c.Weights != (weights.Params{}) {
		return fmt.Errorf("unweighted arm has weight parameters")
	}
	if err := validateReplicaNodes(c); err != nil {
		return fmt.Errorf("replica nodes: %w", err)
	}
	return validateRanked(c)
}
func validateRehashLog(c ReplicaConfig) error {
	if c.RehashLogMax < 1 || c.RehashLogMax > 4096 {
		return fmt.Errorf("invalid rehash log bound")
	}
	return nil
}
func validateReplicaIdentity(c ReplicaConfig) error {
	if c.Replicas < 1 || c.Replicas > sample.MaxNodes || c.Index < 0 || c.Index >= c.Replicas {
		return fmt.Errorf("invalid replica identity")
	}
	if c.MaxPods < 1 || c.MaxPods > sample.MaxNodes || c.MaxCalls < 1 || nilValue(c.Random) {
		return fmt.Errorf("missing random source or invalid state bounds")
	}
	return nil
}
func validateReplicaNodes(c ReplicaConfig) error {
	if len(c.Nodes) < 2 || len(c.Nodes) > sample.MaxNodes || len(c.NodeNames) != len(c.Nodes) {
		return fmt.Errorf("invalid node count or names")
	}
	seen := make(map[string]bool, len(c.Nodes))
	for i, node := range c.Nodes {
		name := c.NodeNames[i]
		if node.Index != i || name == "" || seen[name] {
			return fmt.Errorf("invalid node or duplicate name at %d", i)
		}
		seen[name] = true
	}
	return validateAgentPeers(c.AgentPeers)
}
func validateAgentPeers(agentPeers [agent.AgentsPerCell]Peer) error {
	peers := make(map[Peer]bool, agent.AgentsPerCell)
	for _, peer := range agentPeers {
		if peer < 0 || peers[peer] {
			return fmt.Errorf("negative or duplicate agent peer")
		}
		peers[peer] = true
	}
	return nil
}

// Handle applies one event, then deadline, ownership, cell-start and retry work.
func (r *Replica) Handle(ev Event, now time.Time) ([]Effect, error) {
	r.now = now
	effects, err := r.event(ev)
	if err != nil {
		return nil, fmt.Errorf("driver replica event: %w", err)
	}
	work, err := r.timeWork()
	if err != nil {
		return nil, fmt.Errorf("driver replica time: %w", err)
	}
	return append(effects, work...), nil
}
func (r *Replica) event(ev Event) ([]Effect, error) {
	switch e := ev.(type) {
	case Timer:
		return nil, nil
	case Frame:
		return r.frame(e)
	case PeerClosed:
		return r.closeAgent(e.Peer)
	case PodChange:
		return r.pod(e)
	case Leases:
		r.snapshotLeases(e.Leases)
	case NodeChange:
		r.counts.NodeChangesIgnored++
	case BindDone:
		return r.bindDone(e)
	case ReconcileDone:
		return r.reconcileDone(e)
	case CommitDone:
		return r.commitDone(e)
	default:
		return nil, fmt.Errorf("unsupported event %T", ev)
	}
	return nil, nil
}

// Counters returns independent driver and accumulated Binding counters.
func (r *Replica) Counters() ReplicaCounters {
	counts := snapshot[ReplicaCounters, bind.Counters](r.counts, r.counts.Bind)
	counts.RehashLog = make([]RehashEntry, len(r.counts.RehashLog))
	for i, entry := range r.counts.RehashLog {
		counts.RehashLog[i] = RehashEntry{At: entry.At, Live: slices.Clone(entry.Live)}
	}
	return counts
}

// Weights copies every current node weight; only A3/A3f have a table.
func (r *Replica) Weights() ([]float64, error) {
	if r.table == nil {
		return nil, nil
	}
	result := make([]float64, len(r.cfg.Nodes))
	for i := range result {
		w, err := r.table.Weight(i)
		if err != nil {
			return nil, fmt.Errorf("driver replica weight %d: %w", i, err)
		}
		result[i] = w
	}
	return result, nil
}
