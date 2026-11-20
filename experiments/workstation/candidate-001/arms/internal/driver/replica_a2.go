package driver

import (
	"fmt"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/a4"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/latebind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/multibind"
)

const replicaCommitKind latebind.Kind = 0

func (r *Replica) startA2(p *replicaPod) ([]Effect, error) {
	pod, err := multibind.New(bindingPod(p.observation, r.cfg.Index, r.cfg.CellDeadline), r.cfg.NodeNames, r.now)
	if err != nil {
		r.counts.PodsInvalid++
		p.tombstone = true
		return nil, nil
	}
	p.a2, p.attempt = pod, 0
	return r.attemptA2(p)
}
func (r *Replica) attemptA2(p *replicaPod) ([]Effect, error) {
	ranked, err := a4.Candidates(r.cfg.Random, r.view, p.observation.Req, r.cfg.Cp, r.cfg.Np, a4.RankedCandidates)
	if err != nil {
		return nil, fmt.Errorf("A2 rank: %w", err)
	}
	p.attempt++
	p.phase = replicaCommitting
	call := &replicaCall{pod: p, kind: replicaCommitKind, ranked: ranked, queuedAt: r.now}
	p.call = call
	if len(r.calls) >= r.cfg.MaxCalls || len(r.queue) > 0 {
		r.queue = append(r.queue, call)
		r.counts.CallQueueMax = max(r.counts.CallQueueMax, uint64(len(r.queue)))
		return nil, nil
	}
	return r.dispatch(call)
}
func (r *Replica) dispatchCommit(call *replicaCall) []Effect {
	p := call.pod
	p.a2Cached = p.a2.Counters()
	r.account(p)
	r.counts.CommitCalls++
	return []Effect{CommitCall{Token: call.token, Pod: p.a2, Ranked: call.ranked, Attempt: p.attempt, Now: r.now}}
}
func (r *Replica) commitDone(e CommitDone) ([]Effect, error) {
	p := r.takeCall(e.Token, replicaCommitKind)
	if p == nil {
		return nil, nil
	}
	p.a2Cached = p.a2.Counters()
	r.account(p)
	if e.Err != nil {
		r.counts.InternalErrors++
		r.counts.PendingBinderError++
		if err := r.forgetAssumed(p); err != nil {
			return nil, fmt.Errorf("A2 error assumption: %w", err)
		}
		r.finish(p, true)
	} else if err := r.resultA2(p, e.Result); err != nil {
		return nil, fmt.Errorf("A2 completion: %w", err)
	}
	return r.afterCall(p, nil)
}
func (r *Replica) resultA2(p *replicaPod, result multibind.Result) error {
	p.a2Result = result
	switch result.Kind {
	case multibind.Bound, multibind.Unresolved:
		return r.placedA2(p, result)
	case multibind.Requeue:
		if err := r.forgetAssumed(p); err != nil {
			return fmt.Errorf("A2 retry assumption: %w", err)
		}
		p.phase = replicaRetrying
		r.retries.set(p.observation.Ref.UID, result.At)
		r.counts.Requeues++
		return nil
	default:
		return r.terminalA2(p, result.Kind)
	}
}
func (r *Replica) placedA2(p *replicaPod, result multibind.Result) error {
	if err := r.assume(p, result.Node); err != nil {
		return fmt.Errorf("A2 placement assumption: %w", err)
	}
	if result.Kind == multibind.Unresolved {
		p.phase = replicaParked
		r.counts.ParkedEntries++
		return nil
	}
	r.counts.PlacedA2++
	r.finish(p, true)
	return nil
}
func (r *Replica) terminalA2(p *replicaPod, kind multibind.Kind) error {
	if err := r.forgetAssumed(p); err != nil {
		return fmt.Errorf("A2 terminal assumption: %w", err)
	}
	switch kind {
	case multibind.Pending:
		if r.now.Before(r.cfg.CellDeadline) {
			r.counts.PendingRetries++
		} else {
			r.counts.PendingDeadline++
		}
	case multibind.Dropped:
		r.counts.Dropped++
	case multibind.Stopped409:
		r.counts.Stopped409++
	case multibind.Elsewhere:
		r.counts.Elsewhere++
		r.counts.BoundByOther++
	default:
		return fmt.Errorf("unknown A2 result %d", kind)
	}
	r.finish(p, true)
	return nil
}
func (r *Replica) rehashA2(p *replicaPod) ([]Effect, error) {
	if !r.owns(p) && p.phase != replicaParked {
		r.counts.OwnershipLost++
		r.finish(p, false)
	}
	return nil, nil
}
func (r *Replica) settleA2(p *replicaPod) ([]Effect, error) {
	if !r.now.Before(r.cfg.CellDeadline) {
		return r.expireA2(p)
	}
	return r.rehashA2(p)
}
func (r *Replica) expirePod(p *replicaPod) ([]Effect, error) {
	if p.a2 != nil {
		return r.expireA2(p)
	}
	return r.expire(p)
}
func (r *Replica) expireA2(p *replicaPod) ([]Effect, error) {
	if p.phase == replicaParked {
		return r.observeA2(p, p.latest)
	}
	r.counts.PendingDeadline++
	if err := r.forgetAssumed(p); err != nil {
		return nil, fmt.Errorf("A2 deadline assumption: %w", err)
	}
	r.finish(p, true)
	effects, err := r.applyHeld(p)
	if err != nil {
		return nil, fmt.Errorf("A2 deadline held: %w", err)
	}
	return effects, nil
}
