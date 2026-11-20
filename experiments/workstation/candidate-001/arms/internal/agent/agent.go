// Package agent implements candidate-001 node agents. See
// experiments/candidates/001-adaptive-topology.md, Cluster-placement track, Arms.
// A4 also follows experiments/candidates/013-deficit-capability-routing.md,
// State and units.
// This is NO_RESULT development code; it supplies no scientific evidence.
package agent

import (
	"fmt"
	"slices"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/sample"
)

const (
	AgentsPerCell = 4
	QueueCapacity = 4096
	OfferLifetime = 2 * time.Second
	// MaxTracked bounds observed pods and reservations independently.
	MaxTracked = sample.MaxNodes
)

type Node struct {
	Index       int
	Allocatable res.Resources
}
type Reservation struct {
	ID, PodUID  string
	Owner, Node int
	Req         res.Resources
	Deadline    time.Time
}
type Offer struct {
	ID          string
	Reservation Reservation
	Expires     time.Time
}

// OfferGate abstains before fit selection (R13). nil keeps the strict R2 head.
type OfferGate interface {
	Abstain(pod, residual, allocatable res.Resources) bool
}
type Counters struct {
	AgentRejects                                 map[string]uint64
	OfferCancels, OfferExpiries, Offers, Accepts uint64
}
type observation struct {
	node int
	req  res.Resources
}
type entry struct {
	reservation Reservation
	offer       *Offer
	accepted    bool
}
type nodeState struct {
	alloc res.Resources
	queue []string
}

// Agent is serialized by its driver; no goroutines or clock reads occur here.
// Copying a populated Agent aliases state. Use one owner per instance.
type Agent struct {
	nodes    map[int]*nodeState
	order    []int
	entries  map[string]*entry
	observed map[string]observation
	queued   int
	serial   uint64
	gate     OfferGate
	counts   Counters
}

// New refuses foreign, duplicate, invalid and out-of-range nodes.
func New(index int, nodes []Node, gate OfferGate) (*Agent, error) {
	if index < 0 || index >= AgentsPerCell || len(nodes) > sample.MaxNodes {
		return nil, fmt.Errorf("agent new: invalid index or node count")
	}
	a := &Agent{nodes: make(map[int]*nodeState), entries: make(map[string]*entry), observed: make(map[string]observation), gate: gate, counts: Counters{AgentRejects: make(map[string]uint64)}}
	for _, n := range nodes {
		if n.Index < 0 || n.Index >= sample.MaxNodes || n.Index%AgentsPerCell != index {
			return nil, fmt.Errorf("agent new: node %d not owned by agent %d", n.Index, index)
		}
		if _, ok := a.nodes[n.Index]; ok {
			return nil, fmt.Errorf("agent new: duplicate node %d", n.Index)
		}
		if err := n.Allocatable.Validate(); err != nil {
			return nil, fmt.Errorf("agent new node %d: %w", n.Index, err)
		}
		a.nodes[n.Index] = &nodeState{alloc: n.Allocatable, queue: make([]string, 0)}
		a.order = append(a.order, n.Index)
	}
	slices.Sort(a.order)
	return a, nil
}

func (a *Agent) validate(r Reservation, now time.Time) error {
	if r.ID == "" || r.PodUID == "" || r.Owner < 0 || !r.Deadline.After(now) {
		return fmt.Errorf("agent reservation: invalid identity, owner or deadline")
	}
	if _, ok := a.nodes[r.Node]; !ok {
		return fmt.Errorf("agent reservation: node %d not owned", r.Node)
	}
	if _, ok := a.entries[r.ID]; ok {
		return fmt.Errorf("agent reservation: duplicate id %q", r.ID)
	}
	if err := r.Req.ValidatePod(); err != nil {
		return fmt.Errorf("agent reservation request: %w", err)
	}
	if len(a.entries) >= MaxTracked {
		return fmt.Errorf("agent reservation: tracked-state bound %d reached", MaxTracked)
	}
	return nil
}

// Counters returns an independent snapshot of agent-local counts.
func (a *Agent) Counters() Counters {
	c := a.counts
	c.AgentRejects = make(map[string]uint64, len(a.counts.AgentRejects))
	// Reject reasons are a fixed vocabulary set by Enqueue/Admit.
	for reason, n := range a.counts.AgentRejects {
		c.AgentRejects[reason] = n
	}
	return c
}

// Residual subtracts observed and accepted provisional consumption jointly.
// An oversubscribed authoritative observation saturates residual at zero.
func (a *Agent) Residual(node int) (res.Resources, error) {
	n, ok := a.nodes[node]
	if !ok {
		return res.Resources{}, fmt.Errorf("agent residual: node %d not owned", node)
	}
	left := n.alloc
	// Both maps are bounded by MaxTracked at insertion.
	for _, o := range a.observed {
		if o.node == node {
			left = subtractFloor(left, o.req)
		}
	}
	for _, e := range a.entries {
		if e.accepted && e.reservation.Node == node {
			left = subtractFloor(left, e.reservation.Req)
		}
	}
	return left, nil
}

func subtractFloor(a, b res.Resources) res.Resources {
	return res.Resources{CPUm: max(0, a.CPUm-b.CPUm), MemMi: max(0, a.MemMi-b.MemMi), Slots: max(0, a.Slots-b.Slots)}
}

func (a *Agent) fits(r Reservation) (bool, error) {
	if _, ok := a.observed[r.PodUID]; ok {
		return false, nil
	}
	// MaxTracked bounds the scan; a pod cannot obtain two provisional debits.
	for _, e := range a.entries {
		if e.accepted && e.reservation.PodUID == r.PodUID {
			return false, nil
		}
	}
	left, err := a.Residual(r.Node)
	if err != nil {
		return false, fmt.Errorf("agent fit: %w", err)
	}
	return r.Req.Fits(left), nil
}

// ReservationID identifies one owner's candidate within a pod attempt.
func ReservationID(uid string, owner, attempt, k int) string {
	return fmt.Sprintf("%s/%d/%d/%d", uid, owner, attempt, k)
}

// Owner returns the owner of a tracked queued, offered or accepted reservation.
func (a *Agent) Owner(id string) (int, bool) {
	e, ok := a.entries[id]
	if !ok {
		return 0, false
	}
	return e.reservation.Owner, true
}
