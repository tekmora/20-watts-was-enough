// Package latebind implements candidate-001 A1/A3/A3f/A4 coordination. See
// experiments/candidates/001-adaptive-topology.md, Cluster-placement track, Arms.
// A4 also follows experiments/candidates/013-deficit-capability-routing.md,
// State and units.
// This is NO_RESULT development code; it supplies no scientific evidence.
package latebind

import (
	"fmt"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/backoff"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/sample"
)

type Kind uint8

const (
	Accept Kind = iota + 1
	Cancel
	Bind
	Release
	Reconcile
	Requeue
	Pending
	Placed
	Dropped
	Stopped409
	Unresolved
	Elsewhere
)

// Action is consumed by the slice-3d driver, including accept acknowledgement.
// Node indices are mapped to API node names by that driver.
type Action struct {
	Kind        Kind
	Reservation agent.Reservation
	OfferID     string
	At          time.Time
}
type phase uint8

const (
	idle phase = iota
	waiting
	accepting
	binding
	reconciling
	parked
	retrying
	finished
)

// Coordinator owns exactly one pod; callers serialize events and use the
// driver to perform actions. Reconcile actions must use bind.Reconcile.
type Coordinator struct {
	pod     bind.Pod
	live    map[string]agent.Reservation
	order   []string
	chosen  agent.Offer
	phase   phase
	attempt int
	retryAt time.Time
	counts  bind.Counters
}

func New(pod bind.Pod, now time.Time) (*Coordinator, error) {
	if err := pod.Validate(now); err != nil {
		return nil, fmt.Errorf("latebind new: %w", err)
	}
	return &Coordinator{pod: pod, live: make(map[string]agent.Reservation)}, nil
}

func (c *Coordinator) Counters() bind.Counters { return c.counts }

// CanProbe validates an attempt before A4 consumes its sampling stream. Live
// reservations, including abstained ones, block a new attempt (R14).
func (c *Coordinator) CanProbe(attempt int, now time.Time) error {
	if err := c.validateAttempt(attempt, now); err != nil {
		return fmt.Errorf("latebind can probe: %w", err)
	}
	return nil
}

// Probe starts the next one-based attempt. The caller supplies probe-stream
// samples. Reservations live until the cell deadline unless cancelled/expired.
func (c *Coordinator) Probe(nodes []int, attempt int, now time.Time) ([]agent.Reservation, error) {
	if err := c.validateAttempt(attempt, now); err != nil {
		return nil, fmt.Errorf("latebind probe: %w", err)
	}
	reservations, err := c.reservations(nodes, attempt)
	if err != nil {
		return nil, fmt.Errorf("latebind probe: %w", err)
	}
	c.live = make(map[string]agent.Reservation, len(reservations))
	c.order = make([]string, 0, len(reservations))
	// reservations is bounded by sample.MaxNodes.
	for _, r := range reservations {
		c.live[r.ID] = r
		c.order = append(c.order, r.ID)
	}
	c.attempt, c.phase = attempt, waiting
	c.chosen = agent.Offer{}
	return reservations, nil
}

func (c *Coordinator) validateAttempt(attempt int, now time.Time) error {
	if c.phase != idle && c.phase != retrying {
		return fmt.Errorf("latebind attempt: placement already active or finished")
	}
	if now.Before(c.retryAt) || attempt != c.attempt+1 {
		return fmt.Errorf("latebind attempt: early retry or nonsequential attempt")
	}
	if _, err := backoff.Delay(attempt); err != nil {
		return fmt.Errorf("latebind attempt: %w", err)
	}
	if err := c.pod.Validate(now); err != nil {
		return fmt.Errorf("latebind attempt: %w", err)
	}
	return nil
}

// NoCandidates applies the same R4 schedule to an empty A4 sample. It cannot
// re-probe while any live reservation is waiting (including abstained ones).
func (c *Coordinator) NoCandidates(attempt int, now time.Time) ([]Action, error) {
	if err := c.validateAttempt(attempt, now); err != nil {
		return nil, fmt.Errorf("latebind no candidates: %w", err)
	}
	c.attempt = attempt
	actions, err := c.retry(now)
	if err != nil {
		return nil, fmt.Errorf("latebind no candidates: %w", err)
	}
	return actions, nil
}

func (c *Coordinator) reservations(nodes []int, attempt int) ([]agent.Reservation, error) {
	if len(nodes) < 1 || len(nodes) > sample.MaxNodes {
		return nil, fmt.Errorf("latebind reservations: invalid node count")
	}
	seen := make(map[int]bool, len(nodes))
	result := make([]agent.Reservation, len(nodes))
	for k, node := range nodes {
		if node < 0 || node >= sample.MaxNodes || seen[node] {
			return nil, fmt.Errorf("latebind reservations: duplicate or invalid node %d", node)
		}
		seen[node] = true
		result[k] = agent.Reservation{ID: agent.ReservationID(c.pod.Ref.UID, c.pod.Owner, attempt, k), PodUID: c.pod.Ref.UID, Owner: c.pod.Owner, Node: node, Req: c.pod.Req, Deadline: c.pod.Deadline}
	}
	return result, nil
}

// OnOffer selects the first live offer. Accept is acknowledged with OnAccepted
// before a Bind action can be emitted; every losing reservation is cancelled.
func (c *Coordinator) OnOffer(o agent.Offer, now time.Time) []Action {
	r, ok := c.live[o.Reservation.ID]
	if c.phase != waiting || !ok || r != o.Reservation || o.ID == "" || o.Expires.Before(now) || r.Deadline.Before(now) {
		return []Action{{Kind: Cancel, Reservation: o.Reservation, OfferID: o.ID}}
	}
	c.chosen, c.phase = o, accepting
	actions := []Action{{Kind: Accept, Reservation: r, OfferID: o.ID}}
	return append(actions, c.cancelOthers(r.ID)...)
}

func (c *Coordinator) cancelOthers(keep string) []Action {
	actions := make([]Action, 0, len(c.live))
	// order has at most sample.MaxNodes elements from Probe, never map order.
	for _, id := range c.order {
		if id == keep {
			continue
		}
		if r, ok := c.live[id]; ok {
			actions = append(actions, Action{Kind: Cancel, Reservation: r})
			delete(c.live, id)
		}
	}
	return actions
}

// OnAccepted refuses stale acknowledgements and emits at most one Bind.
func (c *Coordinator) OnAccepted(offerID string, accepted bool, now time.Time) ([]Action, error) {
	if c.phase != accepting || offerID != c.chosen.ID {
		return nil, fmt.Errorf("latebind accept: unexpected acknowledgement")
	}
	if !c.pod.Deadline.After(now) {
		return c.Expire(now), nil
	}
	if !accepted {
		delete(c.live, c.chosen.Reservation.ID)
		return c.retry(now)
	}
	c.phase = binding
	return []Action{{Kind: Bind, Reservation: c.chosen.Reservation, OfferID: offerID}}, nil
}
