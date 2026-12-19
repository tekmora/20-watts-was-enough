package driver

import (
	"fmt"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/wire"
)

// The recorder accumulates void Release failures for Observe's caller.
type replicaRecorder struct {
	role    *Replica
	pod     *replicaPod
	effects []Effect
	err     error
}

// Admit refuses admission while synchronously resolving a parked pod.
func (c *replicaRecorder) Admit(agent.Reservation, time.Time) (bool, error) {
	c.fail(fmt.Errorf("parked recorder cannot Admit"))
	return false, c.err
}

// Release records exactly one frame for the parked reservation's agent.
func (c *replicaRecorder) Release(id, reason string, now time.Time) {
	if id != c.pod.a2Result.ReservationID {
		c.fail(fmt.Errorf("parked recorder foreign reservation %s", id))
		return
	}
	ag := c.pod.a2Result.Node % agent.AgentsPerCell
	effects, err := c.role.message(ag, id, wire.Release{ID: id, Reason: reason, Now: now})
	if err != nil {
		c.fail(fmt.Errorf("parked recorder release: %w", err))
		return
	}
	if len(effects) > 0 {
		c.role.counts.ReleasesSent++
	}
	c.effects = append(c.effects, effects...)
}
func (c *replicaRecorder) fail(err error) {
	c.role.counts.InternalErrors++
	c.err = err
}
func (r *Replica) observeA2(p *replicaPod, e PodChange) ([]Effect, error) {
	state := bind.PodState{Exists: e.Kind != PodDeleted}
	if e.Kind == PodBound {
		if e.Node < 0 || e.Node >= len(r.cfg.NodeNames) {
			return nil, fmt.Errorf("A2 watch node out of range")
		}
		state.NodeName = r.cfg.NodeNames[e.Node]
	}
	recorder := &replicaRecorder{role: r, pod: p}
	result, err := p.a2.Observe(recorder, state, r.now)
	p.a2Cached = p.a2.Counters()
	r.account(p)
	if recorder.err != nil {
		return nil, fmt.Errorf("A2 recorder: %w", recorder.err)
	}
	if err != nil {
		return nil, fmt.Errorf("A2 observe: %w", err)
	}
	if err := r.resultA2(p, result); err != nil {
		return nil, fmt.Errorf("A2 observed result: %w", err)
	}
	return recorder.effects, nil
}
func (r *Replica) watchA2(p *replicaPod, e PodChange) ([]Effect, error) {
	var effects []Effect
	if p.phase == replicaParked {
		var err error
		effects, err = r.observeA2(p, e)
		if err != nil {
			return nil, fmt.Errorf("A2 parked watch: %w", err)
		}
	}
	if e.Kind == PodPending {
		return effects, nil
	}
	if p.a2 != nil && p.phase != replicaParked {
		if e.Kind == PodBound {
			r.counts.BoundByOther++
		} else {
			r.counts.Deleted++
		}
	}
	r.removePod(p)
	return effects, nil
}
