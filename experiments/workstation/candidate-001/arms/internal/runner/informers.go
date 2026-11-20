package runner

import (
	"context"
	"fmt"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/driver"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
)

// StartInformer retains one of at most three translation snapshots and tasks.
func (p *Process) StartInformer(name string, run func(context.Context) error, counters func() any, synced ...func() bool) error {
	if len(p.Informers) >= 3 || p.Informers[name] != nil || counters == nil {
		return fmt.Errorf("process informer: duplicate name, missing counters or bound reached")
	}
	if len(synced) != 1 || synced[0] == nil {
		return fmt.Errorf("process informer: one sync check required")
	}
	p.syncChecks = append(p.syncChecks, synced[0])
	p.Informers[name] = counters
	if err := p.Group.Start("informer/"+name, run); err != nil {
		return fmt.Errorf("process start informer: %w", err)
	}
	return nil
}

// PodObservation maps kube's finite event vocabulary without importing kube.
func PodObservation(kind string, ref bind.PodRef, node int, req res.Resources) driver.PodChange {
	kinds := map[string]driver.PodKind{"pending": driver.PodPending, "bound": driver.PodBound, "deleted": driver.PodDeleted}
	// An unknown kind maps to zero, which the driver refuses as an invariant break.
	return driver.PodChange{Kind: kinds[kind], Ref: ref, Node: node, Req: req}
}

func (p *Process) syncInformers() error {
	if len(p.syncChecks) == 0 {
		return nil
	}
	ctx, cancel := context.WithTimeout(p.Group.Context, p.Config.APIRequestTimeout)
	defer cancel()
	for range p.Config.MaxEvents {
		ready := true
		for _, synced := range p.syncChecks {
			ready = synced() && ready
		}
		if ready {
			at := p.deps.Timing.Now()
			p.start.InformersSyncedAt = &at
			return nil
		}
		if err := p.wait(ctx, 10*time.Millisecond); err != nil {
			return fmt.Errorf("process all informer sync: %w", err)
		}
	}
	return fmt.Errorf("process informer sync: poll cap reached")
}
