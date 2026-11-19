package latebind

import (
	"fmt"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/backoff"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
)

// OnBindOutcome handles one completion; transport errors must be reported by
// the driver as Timeout because no authoritative failure has been established.
func (c *Coordinator) OnBindOutcome(out bind.Outcome, now time.Time) ([]Action, error) {
	if c.phase != binding {
		return nil, fmt.Errorf("latebind outcome: no Binding in flight")
	}
	if out.Class == bind.Timeout {
		c.phase = reconciling
		return []Action{{Kind: Reconcile, Reservation: c.chosen.Reservation}}, nil
	}
	d, err := bind.Interpret(out, bind.Unresolved)
	if err != nil {
		c.phase = parked
		return []Action{{Kind: Unresolved, Reservation: c.chosen.Reservation}}, fmt.Errorf("latebind outcome: %w", err)
	}
	return c.complete(d, now)
}

// OnReconciled consumes the result even when bind.Reconcile also returned an
// error. Unresolved counts AmbiguousParked and parks with nil error (R29);
// R21 Unbound releases and follows the R4 schedule.
func (c *Coordinator) OnReconciled(result bind.ReconcileResult, now time.Time) ([]Action, error) {
	if c.phase != reconciling {
		return nil, fmt.Errorf("latebind reconcile: no reconcile in flight")
	}
	d, err := bind.Interpret(bind.Outcome{Class: bind.Timeout}, result)
	if err != nil {
		return nil, fmt.Errorf("latebind reconcile: %w", err)
	}
	return c.complete(d, now)
}

func (c *Coordinator) complete(d bind.Decision, now time.Time) ([]Action, error) {
	c.counts.Record(d)
	actions := make([]Action, 0, 2)
	if d.Release {
		actions = append(actions, Action{Kind: Release, Reservation: c.chosen.Reservation})
		delete(c.live, c.chosen.Reservation.ID)
	}
	if d.Status == bind.Retry {
		retry, err := c.retry(now)
		if err != nil {
			return actions, fmt.Errorf("latebind complete: %w", err)
		}
		return append(actions, retry...), nil
	}
	kind := terminalKind(d.Status)
	c.phase = finished
	if d.Status == bind.Parked {
		c.phase = parked
	}
	return append(actions, Action{Kind: kind, Reservation: c.chosen.Reservation}), nil
}

func terminalKind(status bind.Status) Kind {
	switch status {
	case bind.Placed:
		return Placed
	case bind.Dropped:
		return Dropped
	case bind.Stopped409:
		return Stopped409
	case bind.FinishedElsewhere:
		return Elsewhere
	default:
		return Unresolved
	}
}

func (c *Coordinator) retry(now time.Time) ([]Action, error) {
	at, pending, err := backoff.Next(c.attempt, now)
	if err != nil {
		return nil, fmt.Errorf("latebind retry: %w", err)
	}
	if pending || !at.Before(c.pod.Deadline) {
		c.phase = finished
		return []Action{{Kind: Pending}}, nil
	}
	c.phase, c.retryAt = retrying, at
	return []Action{{Kind: Requeue, At: at}}, nil
}

// OnReservationGone handles queue overflow, expiry, release or owner change.
// An in-flight or unresolved Binding cannot trigger another Binding.
func (c *Coordinator) OnReservationGone(id string, now time.Time) ([]Action, error) {
	if _, ok := c.live[id]; !ok {
		return []Action{}, nil
	}
	delete(c.live, id)
	if c.phase != waiting && c.phase != accepting {
		return []Action{}, nil
	}
	if len(c.live) != 0 {
		return []Action{}, nil
	}
	return c.retry(now)
}

// ObserveBound resolves a parked pod from its UID-verified watch event.
func (c *Coordinator) ObserveBound(node int, now time.Time) ([]Action, error) {
	if c.phase != parked {
		return nil, fmt.Errorf("latebind watch bound: pod is not unresolved")
	}
	result := bind.BoundElsewhere
	if node == c.chosen.Reservation.Node {
		result = bind.BoundHere
	}
	d, err := bind.Interpret(bind.Outcome{Class: bind.Timeout}, result)
	if err != nil {
		return nil, fmt.Errorf("latebind watch bound: %w", err)
	}
	return c.complete(d, now)
}

// ObserveUnbound handles an existing, unbound pod's UID-verified watch event.
// R21 releases a parked pod's debit and follows the R4 retry schedule.
func (c *Coordinator) ObserveUnbound(now time.Time) ([]Action, error) {
	if c.phase != parked {
		return nil, fmt.Errorf("latebind watch unbound: pod is not unresolved")
	}
	d, err := bind.Interpret(bind.Outcome{Class: bind.Timeout}, bind.Unbound)
	if err != nil {
		return nil, fmt.Errorf("latebind watch unbound: %w", err)
	}
	return c.complete(d, now)
}

// ObserveDeleted finishes the pod, releasing a kept debit and queued entries.
func (c *Coordinator) ObserveDeleted(now time.Time) []Action {
	actions := c.cancelOthers(c.chosen.Reservation.ID)
	if _, ok := c.live[c.chosen.Reservation.ID]; ok {
		actions = append(actions, Action{Kind: Release, Reservation: c.chosen.Reservation})
		delete(c.live, c.chosen.Reservation.ID)
	}
	c.phase = finished
	return append(actions, Action{Kind: Dropped})
}

// Expire releases unresolved debits and reservations at the cell deadline.
func (c *Coordinator) Expire(now time.Time) []Action {
	if now.Before(c.pod.Deadline) || c.phase == finished {
		return []Action{}
	}
	actions := c.ObserveDeleted(now)
	actions[len(actions)-1].Kind = Pending
	return actions
}
