package driver

import (
	"fmt"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/latebind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/sample"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/wire"
)

func (r *Replica) start(p *replicaPod) ([]Effect, error) {
	if p.coordinator != nil || p.a2 != nil || p.tombstone || r.now.Before(r.cfg.CellStart) || !r.now.Before(r.cfg.CellDeadline) || !r.owns(p) {
		return nil, nil
	}
	if r.cfg.Arm == ArmA2 {
		return r.startA2(p)
	}
	if r.cfg.Arm.contextual() {
		return r.startA4(p)
	}
	c, err := latebind.New(bindingPod(p.observation, r.cfg.Index, r.cfg.CellDeadline), r.now)
	if err != nil {
		r.counts.PodsInvalid++
		p.tombstone = true
		return nil, nil
	}
	p.coordinator, p.attempt = c, 0
	return r.probe(p)
}
func (r *Replica) sampleNodes() ([]int, error) {
	if r.table == nil {
		nodes, err := sample.Uniform(r.cfg.Random, len(r.cfg.Nodes), 2)
		if err != nil {
			return nil, fmt.Errorf("uniform probe: %w", err)
		}
		return nodes, nil
	}
	if err := r.table.Advance(r.now.Sub(r.cfg.CellStart).Seconds()); err != nil {
		return nil, fmt.Errorf("advance weights: %w", err)
	}
	nodes, err := r.table.Sample(r.cfg.Random, 2)
	if err != nil {
		return nil, fmt.Errorf("weighted probe: %w", err)
	}
	return nodes, nil
}
func (r *Replica) probe(p *replicaPod) ([]Effect, error) {
	r.retries.remove(p.observation.Ref.UID)
	if p.a2 != nil {
		return r.attemptA2(p)
	}
	if p.a4 != nil {
		return r.probeA4(p)
	}
	nodes, err := r.sampleNodes()
	if err != nil {
		return nil, fmt.Errorf("probe sample: %w", err)
	}
	reservations, err := p.coordinator.Probe(nodes, p.attempt+1, r.now)
	if err != nil {
		return nil, fmt.Errorf("probe coordinator: %w", err)
	}
	p.attempt++
	p.reconciled = false
	p.phase, p.reservations, p.acceptID = replicaProbing, reservations, ""
	r.counts.Probes++
	return r.enqueueReservations(p)
}

func (r *Replica) apply(p *replicaPod, actions []latebind.Action, reason string) ([]Effect, error) {
	r.account(p)
	var effects []Effect
	// Coordinator actions are bounded by at most three reservations plus completion.
	for _, action := range actions {
		output, err := r.action(p, action, reason)
		if err != nil {
			return nil, fmt.Errorf("apply action %d: %w", action.Kind, err)
		}
		effects = append(effects, output...)
	}
	return effects, nil
}
func (r *Replica) action(p *replicaPod, a latebind.Action, reason string) ([]Effect, error) {
	switch a.Kind {
	case latebind.Accept, latebind.Cancel, latebind.Release:
		return r.reservationAction(p, a, reason)
	case latebind.Bind, latebind.Reconcile:
		return r.requestCall(p, a)
	case latebind.Requeue:
		if err := r.forgetAssumed(p); err != nil {
			return nil, fmt.Errorf("retry assumption: %w", err)
		}
		p.phase, p.acceptID = replicaRetrying, ""
		r.retries.set(p.observation.Ref.UID, a.At)
		r.counts.Requeues++
	case latebind.Unresolved:
		p.phase = replicaParked
		r.counts.ParkedEntries++
	default:
		return nil, r.outcome(p, a, reason)
	}
	return nil, nil
}
func (r *Replica) reservationAction(p *replicaPod, a latebind.Action, reason string) ([]Effect, error) {
	ag := a.Reservation.Node % agent.AgentsPerCell
	switch a.Kind {
	case latebind.Accept:
		p.phase, p.acceptID = replicaAccepting, a.OfferID
		output, err := r.message(ag, a.OfferID, wire.Accept{OfferID: a.OfferID, Now: r.now})
		if len(output) > 0 {
			r.counts.AcceptsSent++
		}
		return output, err
	case latebind.Cancel:
		r.forgetReservation(p, a.Reservation.ID)
		output, err := r.message(ag, a.Reservation.ID, wire.Cancel{ID: a.Reservation.ID, Now: r.now})
		if len(output) > 0 {
			r.counts.CancelsSent++
		}
		return output, err
	default:
		if err := r.forgetAssumed(p); err != nil {
			return nil, fmt.Errorf("release assumption: %w", err)
		}
		r.forgetReservation(p, a.Reservation.ID)
		output, err := r.message(ag, a.Reservation.ID, wire.Release{ID: a.Reservation.ID, Reason: reason, Now: r.now})
		if len(output) > 0 {
			r.counts.ReleasesSent++
		}
		return output, err
	}
}
func (r *Replica) outcome(p *replicaPod, a latebind.Action, reason string) error {
	switch a.Kind {
	case latebind.Placed:
		if err := r.placed(p, a.Reservation.Node); err != nil {
			return fmt.Errorf("placed: %w", err)
		}
	case latebind.Pending:
		if reason == "cell_deadline" {
			r.counts.PendingDeadline++
		} else {
			r.counts.PendingRetries++
		}
	case latebind.Dropped:
		if reason != "binding_completion" {
			return nil
		}
		r.counts.Dropped++
	case latebind.Stopped409:
		r.counts.Stopped409++
	case latebind.Elsewhere:
		r.counts.Elsewhere++
	default:
		return fmt.Errorf("unknown coordinator action %d", a.Kind)
	}
	return r.finishOutcome(p, a.Kind)
}
func (r *Replica) finishOutcome(p *replicaPod, kind latebind.Kind) error {
	if kind != latebind.Placed {
		if err := r.forgetAssumed(p); err != nil {
			return fmt.Errorf("terminal assumption: %w", err)
		}
	}
	r.finish(p, true)
	return nil
}
func (r *Replica) placed(p *replicaPod, node int) error {
	if r.table != nil {
		if err := r.table.Accept(node, r.now.Sub(r.cfg.CellStart).Seconds()); err != nil {
			return fmt.Errorf("reinforce accepted node %d: %w", node, err)
		}
	}
	if p.reconciled {
		r.counts.PlacedReconciled++
	} else {
		r.counts.PlacedCreated++
	}
	return nil
}
func (r *Replica) forgetReservation(p *replicaPod, id string) {
	delete(r.enqueues, id)
	// At most three reservations; removal preserves deterministic sample order.
	for i, reservation := range p.reservations {
		if reservation.ID == id {
			p.reservations = append(p.reservations[:i], p.reservations[i+1:]...)
			return
		}
	}
}
func (r *Replica) finish(p *replicaPod, tombstone bool) {
	r.account(p)
	r.retries.remove(p.observation.Ref.UID)
	for _, reservation := range p.reservations {
		delete(r.enqueues, reservation.ID)
	}
	p.coordinator, p.reservations, p.acceptID = nil, nil, ""
	p.a2, p.a4 = nil, nil
	p.phase, p.tombstone, p.accounted, p.reconciled = 0, tombstone, bind.Counters{}, false
}
func (r *Replica) account(p *replicaPod) {
	if p.coordinator == nil && p.a2 == nil {
		return
	}
	c, old := p.a2Cached, p.accounted
	if p.coordinator != nil {
		c = p.coordinator.Counters()
	}
	r.counts.Bind.Accepted += c.Accepted - old.Accepted
	r.counts.Bind.APIRejected += c.APIRejected - old.APIRejected
	r.counts.Bind.AmbiguousElsewhere += c.AmbiguousElsewhere - old.AmbiguousElsewhere
	r.counts.Bind.AmbiguousUnbound += c.AmbiguousUnbound - old.AmbiguousUnbound
	r.counts.Bind.AmbiguousParked += c.AmbiguousParked - old.AmbiguousParked
	p.accounted = c
}
