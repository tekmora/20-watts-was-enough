package driver

import (
	"fmt"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/latebind"
)

type replicaCall struct {
	pod      *replicaPod
	kind     latebind.Kind
	node     int
	queuedAt time.Time
	ranked   []int
	token    uint64
}

func (r *Replica) requestCall(p *replicaPod, action latebind.Action) ([]Effect, error) {
	call := &replicaCall{pod: p, kind: action.Kind, node: action.Reservation.Node, queuedAt: r.now}
	if action.Kind == latebind.Bind {
		if err := r.assume(p, action.Reservation.Node); err != nil {
			return nil, fmt.Errorf("accepted assumption: %w", err)
		}
	}
	p.call = call
	p.phase = replicaBinding
	if action.Kind == latebind.Reconcile {
		p.phase = replicaReconciling
	}
	// A completed POST can request reconciliation after the cell has ended.
	// Leave that coordinator call-free so afterCall expires it directly.
	if !r.now.Before(r.cfg.CellDeadline) {
		p.call = nil
		return nil, nil
	}
	if len(r.calls) >= r.cfg.MaxCalls || len(r.queue) > 0 {
		r.queue = append(r.queue, call)
		r.counts.CallQueueMax = max(r.counts.CallQueueMax, uint64(len(r.queue)))
		return nil, nil
	}
	return r.dispatch(call)
}
func (r *Replica) dispatch(call *replicaCall) ([]Effect, error) {
	if r.token == ^uint64(0) {
		return nil, fmt.Errorf("API token space exhausted")
	}
	r.token++
	r.calls[r.token] = call
	call.token = r.token
	if call.kind == replicaCommitKind {
		return r.dispatchCommit(call), nil
	}
	ref, node := call.pod.observation.Ref, r.cfg.NodeNames[call.node]
	if call.kind == latebind.Bind {
		r.counts.BindCalls++
		return []Effect{BindCall{Token: r.token, Ref: ref, Node: node}}, nil
	}
	r.counts.ReconcileCalls++
	return []Effect{ReconcileCall{Token: r.token, Ref: ref, Node: node}}, nil
}
func (r *Replica) dispatchQueue() ([]Effect, error) {
	if !r.now.Before(r.cfg.CellDeadline) {
		r.dropQueued()
		return nil, nil
	}
	var effects []Effect
	// Each iteration removes one of at most MaxPods queued calls.
	bound := len(r.queue)
	for n := 0; n < bound && len(r.queue) > 0 && len(r.calls) < r.cfg.MaxCalls; n++ {
		call := r.queue[0]
		r.queue[0], r.queue = nil, r.queue[1:]
		output, err := r.dispatchQueued(call)
		if err != nil {
			return nil, fmt.Errorf("dispatch queued API call: %w", err)
		}
		effects = append(effects, output...)
	}
	return effects, nil
}
func (r *Replica) dispatchQueued(call *replicaCall) ([]Effect, error) {
	if call.kind == replicaCommitKind && !r.owns(call.pod) {
		call.pod.call = nil
		effects, err := r.rehashA2(call.pod)
		if err != nil {
			return nil, fmt.Errorf("queued ownership: %w", err)
		}
		held, err := r.applyHeld(call.pod)
		if err != nil {
			return nil, fmt.Errorf("queued ownership held: %w", err)
		}
		return append(effects, held...), nil
	}
	r.counts.CallsWaited++
	r.counts.CallWaitTotal += r.now.Sub(call.queuedAt)
	return r.dispatch(call)
}
func (r *Replica) dropQueued() {
	for _, call := range r.queue {
		call.pod.call = nil
		r.counts.CallsDroppedAtDeadline++
	}
	r.queue = nil
}
func (r *Replica) takeCall(token uint64, kind latebind.Kind) *replicaPod {
	call := r.calls[token]
	if call == nil || call.kind != kind {
		r.counts.CallResultsStale++
		return nil
	}
	delete(r.calls, token)
	call.pod.call = nil
	return call.pod
}
func (r *Replica) bindDone(e BindDone) ([]Effect, error) {
	p := r.takeCall(e.Token, latebind.Bind)
	if p == nil {
		return nil, nil
	}
	var effects []Effect
	if e.Err != nil {
		var err error
		effects, err = r.cleanup(p, "binder_error")
		if err != nil {
			return nil, fmt.Errorf("binder error cleanup: %w", err)
		}
		r.counts.InternalErrors++
		r.counts.PendingBinderError++
	} else {
		actions, err := p.coordinator.OnBindOutcome(e.Outcome, r.now)
		if err != nil {
			r.counts.fault("bind_outcome_invalid")
		}
		effects, err = r.apply(p, actions, "binding_completion")
		if err != nil {
			return nil, fmt.Errorf("Binding completion: %w", err)
		}
	}
	return r.afterCall(p, effects)
}
func (r *Replica) reconcileDone(e ReconcileDone) ([]Effect, error) {
	p := r.takeCall(e.Token, latebind.Reconcile)
	if p == nil {
		return nil, nil
	}
	result := e.Result
	if e.Err != nil {
		r.counts.ReconcileErrors++
		result = bind.Unresolved
	}
	p.reconciled = true
	actions, err := p.coordinator.OnReconciled(result, r.now)
	if err != nil {
		return nil, fmt.Errorf("reconcile completion: %w", err)
	}
	effects, err := r.apply(p, actions, "binding_completion")
	if err != nil {
		return nil, fmt.Errorf("reconcile actions: %w", err)
	}
	return r.afterCall(p, effects)
}
func (r *Replica) afterCall(p *replicaPod, effects []Effect) ([]Effect, error) {
	output, err := r.dispatchQueue()
	if err != nil {
		return nil, fmt.Errorf("after call dispatch: %w", err)
	}
	effects = append(effects, output...)
	output, err = r.settle(p)
	if err != nil {
		return nil, fmt.Errorf("after call settle: %w", err)
	}
	return append(effects, output...), nil
}
