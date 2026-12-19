package driver

import (
	"fmt"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/a4"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/wire"
)

func (r *Replica) startA4(p *replicaPod) ([]Effect, error) {
	c, err := a4.New(bindingPod(p.observation, r.cfg.Index, r.cfg.CellDeadline), r.now)
	if err != nil {
		r.counts.PodsInvalid++
		p.tombstone = true
		return nil, nil
	}
	p.a4, p.coordinator, p.attempt = c, c.Coordinator, 0
	return r.probe(p)
}
func (r *Replica) probeA4(p *replicaPod) ([]Effect, error) {
	attempt, err := p.a4.Probe(r.cfg.Random, r.view, r.cfg.Cp, r.cfg.Np, p.attempt+1, r.now)
	if err != nil {
		return nil, fmt.Errorf("A4 probe: %w", err)
	}
	p.attempt++
	p.reconciled = false
	p.phase, p.reservations, p.acceptID = replicaProbing, attempt.Reservations, ""
	r.counts.Probes++
	effects, err := r.enqueueReservations(p)
	if err != nil {
		return nil, fmt.Errorf("A4 enqueue: %w", err)
	}
	actions, err := r.apply(p, attempt.Actions, "binding_completion")
	if err != nil {
		return nil, fmt.Errorf("A4 actions: %w", err)
	}
	return append(effects, actions...), nil
}
func (r *Replica) pendingSnapshot() []a4.PodState {
	pods := make([]a4.PodState, 0, len(r.pods))
	for _, uid := range r.sortedUIDs() {
		p := r.pods[uid]
		_, observed := r.view.observed[uid]
		pods = append(pods, a4.PodState{UID: uid, Class: p.class,
			Bound: observed || p.latest.Kind == PodBound || p.held[PodBound-1] != nil, Dropped: p.latest.Kind == PodDeleted || p.held[PodDeleted-1] != nil,
			Finished: p.tombstone || !r.now.Before(r.cfg.CellDeadline), ParkedUnresolved: p.phase == replicaParked})
	}
	return pods
}
func (r *Replica) report() ([]Effect, error) {
	if r.reporter == nil || !r.cadence.due(r.now) {
		return nil, nil
	}
	if r.aggregatorClosed {
		r.counts.ReportsUndeliverable++
		return nil, nil
	}
	pending, err := a4.Pending(r.cfg.Index, r.live, r.pendingSnapshot(), len(r.cfg.Classes))
	if err != nil {
		return nil, fmt.Errorf("A4 pending: %w", err)
	}
	rep, ok, err := r.reporter.Replica(pending, r.now)
	if err != nil {
		return nil, fmt.Errorf("replica reporter: %w", err)
	}
	if !ok {
		r.counts.ReportsDeferred++
		return nil, nil
	}
	effects, err := send(r.cfg.Aggregator, fmt.Sprintf("replica/%d/%d", r.cfg.Index, rep.Seq), wire.ReplicaReport(rep))
	if err != nil {
		return nil, fmt.Errorf("replica report encode: %w", err)
	}
	r.counts.ReportsSent++
	return effects, nil
}
