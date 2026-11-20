package driver

import (
	"fmt"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
)

type replicaAllocation struct {
	node int
	req  res.Resources
}
type replicaView struct {
	nodes             []agent.Node
	allocated         []res.Resources
	observed, assumed map[string]replicaAllocation
	maxPods           int
}

func newReplicaView(nodes []agent.Node, maxPods int) *replicaView {
	return &replicaView{nodes: nodes, allocated: make([]res.Resources, len(nodes)),
		observed: make(map[string]replicaAllocation), assumed: make(map[string]replicaAllocation), maxPods: maxPods}
}

// Len returns the fixed cell node count.
func (v *replicaView) Len() int { return len(v.nodes) }

// Allocatable returns the frozen node capacity.
func (v *replicaView) Allocatable(i int) res.Resources { return v.nodes[i].Allocatable }

// Allocated returns the observed plus assumed node debit.
func (v *replicaView) Allocated(i int) res.Resources { return v.allocated[i] }

func (v *replicaView) remove(entries map[string]replicaAllocation, uid string) error {
	old, ok := entries[uid]
	if !ok {
		return nil
	}
	next, err := v.allocated[old.node].Sub(old.req)
	if err != nil {
		return fmt.Errorf("view remove %s node %d: %w", uid, old.node, err)
	}
	v.allocated[old.node] = next
	delete(entries, uid)
	return nil
}
func (v *replicaView) put(entries map[string]replicaAllocation, uid string, a replicaAllocation) error {
	if a.node < 0 || a.node >= len(v.nodes) {
		return fmt.Errorf("view node out of range: %d", a.node)
	}
	if err := v.remove(entries, uid); err != nil {
		return fmt.Errorf("view replace: %w", err)
	}
	next, err := v.allocated[a.node].Add(a.req)
	if err != nil {
		return fmt.Errorf("view add %s node %d: %w", uid, a.node, err)
	}
	v.allocated[a.node], entries[uid] = next, a
	return nil
}
func (r *Replica) forgetAssumed(p *replicaPod) error {
	if r.view == nil {
		return nil
	}
	if err := r.view.remove(r.view.assumed, p.observation.Ref.UID); err != nil {
		return fmt.Errorf("forget assumption: %w", err)
	}
	return nil
}
func (r *Replica) assume(p *replicaPod, node int) error {
	if r.view == nil {
		return nil
	}
	uid := p.observation.Ref.UID
	if _, ok := r.view.observed[uid]; ok {
		return nil
	}
	if p.held[PodBound-1] != nil || p.held[PodDeleted-1] != nil {
		return nil
	}
	if err := r.view.put(r.view.assumed, uid, replicaAllocation{node, p.observation.Req}); err != nil {
		return fmt.Errorf("assume placement: %w", err)
	}
	return nil
}
func (r *Replica) observeView(e PodChange) error {
	if r.view == nil || e.Kind == PodPending {
		return nil
	}
	v, uid := r.view, e.Ref.UID
	if err := v.remove(v.assumed, uid); err != nil {
		return fmt.Errorf("watch assumption: %w", err)
	}
	if e.Kind == PodDeleted {
		return v.remove(v.observed, uid)
	}
	if e.Node < 0 || e.Node >= len(v.nodes) {
		return fmt.Errorf("watch view node out of range: %d", e.Node)
	}
	if _, ok := v.observed[uid]; !ok && len(v.observed) >= v.maxPods {
		r.counts.ViewRefused++
		return nil
	}
	if err := v.put(v.observed, uid, replicaAllocation{e.Node, e.Req}); err != nil {
		return fmt.Errorf("watch observed: %w", err)
	}
	return nil
}
