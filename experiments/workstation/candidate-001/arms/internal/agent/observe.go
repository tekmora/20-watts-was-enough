package agent

import (
	"fmt"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
)

// ObserveBound replaces a UID's observation and removes every reservation for
// it: same-node provisional becomes observed; other-node provisional releases.
func (a *Agent) ObserveBound(uid string, node int, req res.Resources, now time.Time) error {
	if uid == "" {
		return fmt.Errorf("agent observe bound: empty uid")
	}
	if err := req.ValidatePod(); err != nil {
		return fmt.Errorf("agent observe bound: %w", err)
	}
	if _, owned := a.nodes[node]; owned {
		if _, known := a.observed[uid]; !known && len(a.observed) >= MaxTracked {
			return fmt.Errorf("agent observe bound: observed-state bound reached")
		}
	}
	a.expire(now)
	a.removePod(uid)
	delete(a.observed, uid)
	// A watch can report a binding on another agent's node: release locally.
	if _, ok := a.nodes[node]; ok {
		a.observed[uid] = observation{node: node, req: req}
	}
	return nil
}

// ObserveDeleted releases observed and provisional consumption plus queues.
func (a *Agent) ObserveDeleted(uid string, now time.Time) {
	a.expire(now)
	a.removePod(uid)
	delete(a.observed, uid)
}

func (a *Agent) removePod(uid string) {
	// MaxTracked bounds the reservation scan.
	for id, e := range a.entries {
		if e.reservation.PodUID == uid {
			a.remove(id, true)
		}
	}
}

// Release removes one provisional or queued reservation. The reason belongs to
// the driver's event log; it does not change counters or observed consumption.
func (a *Agent) Release(id, reason string, now time.Time) {
	a.expire(now)
	a.remove(id, false)
}

// ReleaseOwner implements lease expiry, leaving other owners and bound pods.
func (a *Agent) ReleaseOwner(replica int, now time.Time) {
	a.expire(now)
	// MaxTracked bounds the reservation scan.
	for id, e := range a.entries {
		if e.reservation.Owner == replica {
			a.remove(id, true)
		}
	}
}
