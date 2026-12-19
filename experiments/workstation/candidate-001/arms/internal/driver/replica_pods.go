package driver

import (
	"fmt"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/owner"
)

func bindingPod(e PodChange, index int, deadline time.Time) bind.Pod {
	return bind.Pod{Ref: e.Ref, Req: e.Req, Owner: index, Deadline: deadline}
}
func (r *Replica) owns(p *replicaPod) bool {
	index, ok := owner.Owner(p.observation.Ref.UID, owner.Live(r.leases, r.now))
	return ok && index == r.cfg.Index
}
func (r *Replica) pod(e PodChange) ([]Effect, error) {
	if e.Kind < PodPending || e.Kind > PodDeleted {
		return nil, fmt.Errorf("unknown pod kind %d", e.Kind)
	}
	if err := r.observeView(e); err != nil {
		return nil, fmt.Errorf("pod view: %w", err)
	}
	return r.podRecord(e)
}
func (r *Replica) podRecord(e PodChange) ([]Effect, error) {
	p := r.pods[e.Ref.UID]
	if p != nil && p.call != nil {
		p.held[e.Kind-1] = &e
		r.counts.EventsHeld++
		return nil, nil
	}
	if p == nil && e.Kind != PodPending {
		return nil, nil
	}
	if p != nil {
		p.latest = e
		if p.a2 != nil {
			return r.watchA2(p, e)
		}
	}
	switch e.Kind {
	case PodPending:
		return r.pending(p, e)
	case PodBound:
		return r.bound(p, e.Node)
	default:
		return r.deleted(p)
	}
}
func (r *Replica) pending(p *replicaPod, e PodChange) ([]Effect, error) {
	if p == nil {
		if len(r.pods) >= r.cfg.MaxPods {
			r.counts.PodsRefused++
			return nil, nil
		}
		class := 0
		if r.cfg.Arm.contextual() {
			var ok bool
			class, ok = r.podClass(e.Req)
			if !ok {
				r.counts.PodsUnclassed++
				return nil, nil
			}
		}
		p = &replicaPod{observation: e, latest: e, class: class}
		r.pods[e.Ref.UID] = p
		r.counts.PodsTracked++
		r.counts.PodsTrackedMax = max(r.counts.PodsTrackedMax, r.counts.PodsTracked)
		return r.start(p)
	}
	if p.phase == replicaParked {
		actions, err := p.coordinator.ObserveUnbound(r.now)
		if err != nil {
			return nil, fmt.Errorf("watch pending: %w", err)
		}
		return r.apply(p, actions, "binding_completion")
	}
	return nil, nil
}
func (r *Replica) bound(p *replicaPod, node int) ([]Effect, error) {
	if p == nil {
		return nil, nil
	}
	if node < 0 || node >= len(r.cfg.Nodes) {
		r.counts.fault("pod_node_range")
		return nil, nil
	}
	var effects []Effect
	var err error
	if p.phase == replicaParked {
		p.reconciled = true
		actions, observeErr := p.coordinator.ObserveBound(node, r.now)
		if observeErr != nil {
			return nil, fmt.Errorf("watch bound: %w", observeErr)
		}
		effects, err = r.apply(p, actions, "binding_completion")
	} else if p.coordinator != nil {
		effects, err = r.cleanup(p, "bound_elsewhere")
		r.counts.BoundByOther++
	}
	if err != nil {
		return nil, fmt.Errorf("bound cleanup: %w", err)
	}
	r.removePod(p)
	return effects, nil
}
func (r *Replica) deleted(p *replicaPod) ([]Effect, error) {
	if p == nil {
		return nil, nil
	}
	var effects []Effect
	if p.coordinator != nil {
		var err error
		effects, err = r.cleanup(p, "pod_deleted")
		if err != nil {
			return nil, fmt.Errorf("delete cleanup: %w", err)
		}
		r.counts.Deleted++
	}
	r.removePod(p)
	return effects, nil
}
func (r *Replica) cleanup(p *replicaPod, reason string) ([]Effect, error) {
	actions := p.coordinator.ObserveDeleted(r.now)
	effects, err := r.apply(p, actions, reason)
	if err != nil {
		return nil, fmt.Errorf("cleanup %s: %w", reason, err)
	}
	r.finish(p, reason == "binder_error")
	return effects, nil
}
func (r *Replica) removePod(p *replicaPod) {
	r.finish(p, false)
	delete(r.pods, p.observation.Ref.UID)
	r.counts.PodsTracked--
}
func (r *Replica) applyHeld(p *replicaPod) ([]Effect, error) {
	held := p.held
	p.held = [3]*PodChange{}
	if held[1] != nil || held[2] != nil {
		held[0] = nil
	}
	var effects []Effect
	// Latest Pending (when alone), Bound, Deleted: exactly three slots.
	for _, event := range held {
		if event == nil {
			continue
		}
		output, err := r.podRecord(*event)
		if err != nil {
			return nil, fmt.Errorf("held pod: %w", err)
		}
		effects = append(effects, output...)
	}
	return effects, nil
}
func (r *Replica) settle(p *replicaPod) ([]Effect, error) {
	if p.call != nil {
		return nil, nil
	}
	effects, err := r.applyHeld(p)
	if err != nil {
		return nil, fmt.Errorf("settle held: %w", err)
	}
	output, err := r.settleActive(p)
	if err != nil {
		return nil, fmt.Errorf("settle active: %w", err)
	}
	return append(effects, output...), nil
}
func (r *Replica) settleActive(p *replicaPod) ([]Effect, error) {
	if p.a2 != nil {
		return r.settleA2(p)
	}
	if p.coordinator == nil {
		return nil, nil
	}
	var effects []Effect
	if !r.owns(p) {
		output, err := r.loseOwnership(p)
		if err != nil {
			return nil, fmt.Errorf("settle ownership: %w", err)
		}
		effects = append(effects, output...)
	}
	if p.coordinator != nil && !r.now.Before(r.cfg.CellDeadline) {
		output, err := r.expire(p)
		if err != nil {
			return nil, fmt.Errorf("settle expiry: %w", err)
		}
		effects = append(effects, output...)
	}
	return effects, nil
}

func (r *Replica) loseOwnership(p *replicaPod) ([]Effect, error) {
	effects, err := r.cleanup(p, "ownership_lost")
	if err != nil {
		return nil, fmt.Errorf("ownership lost: %w", err)
	}
	r.counts.OwnershipLost++
	return effects, nil
}
func (r *Replica) expire(p *replicaPod) ([]Effect, error) {
	actions := p.coordinator.Expire(r.now)
	effects, err := r.apply(p, actions, "cell_deadline")
	if err != nil {
		return nil, fmt.Errorf("expire coordinator: %w", err)
	}
	held, err := r.applyHeld(p)
	if err != nil {
		return nil, fmt.Errorf("expire held pod: %w", err)
	}
	return append(effects, held...), nil
}
