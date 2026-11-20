package runner

import (
	"context"
	"errors"
	"fmt"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/driver"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/multibind"
)

type gatedBinder struct{ executor *Executor }

func (g gatedBinder) Bind(ctx context.Context, ref bind.PodRef, node string) (bind.Outcome, error) {
	if !g.executor.opts.Leading() {
		g.executor.counts.notLeadingDrops.Add(1)
		return bind.Outcome{}, notLeading{}
	}
	callCtx, cancel := context.WithTimeout(ctx, g.executor.opts.RequestTimeout)
	defer cancel()
	outcome, err := g.executor.opts.Binder.Bind(callCtx, ref, node)
	if err != nil {
		return outcome, fmt.Errorf("runner binding: %w", err)
	}
	return outcome, nil
}

type notLeading struct{}

func (notLeading) Error() string { return "runner: no longer leading" }
func (e *Executor) worker(ctx context.Context) error {
	for range e.opts.MaxEvents {
		select {
		case <-ctx.Done():
			return nil
		case job := <-e.jobs:
			if ctx.Err() != nil {
				return nil
			}
			event, drop, err := e.execute(ctx, job)
			if err != nil {
				return fmt.Errorf("runner API worker: %w", err)
			}
			if !drop && !e.Emit(ctx, event) {
				return nil
			}
		}
	}
	return fmt.Errorf("runner API worker: job bound reached")
}
func (e *Executor) execute(ctx context.Context, job driver.Effect) (driver.Event, bool, error) {
	switch call := job.(type) {
	case driver.BindCall:
		return e.binding(ctx, call)
	case driver.ReconcileCall:
		result, err := bind.Reconcile(ctx, e.opts.Getter, call.Ref, call.Node)
		return driver.ReconcileDone{Token: call.Token, Result: result, Err: err}, false, nil
	case driver.CommitCall:
		return e.commit(ctx, call)
	default:
		return nil, false, fmt.Errorf("unsupported API job %T", job)
	}
}
func (e *Executor) binding(ctx context.Context, call driver.BindCall) (driver.Event, bool, error) {
	outcome, err := (gatedBinder{e}).Bind(ctx, call.Ref, call.Node)
	if isNotLeading(err) {
		return nil, true, nil
	}
	return driver.BindDone{Token: call.Token, Outcome: outcome, Err: err}, false, nil
}
func (e *Executor) commit(ctx context.Context, call driver.CommitCall) (driver.Event, bool, error) {
	if e.rpc == nil {
		return nil, false, fmt.Errorf("commit without RPC client")
	}
	// Check before admission too; the binder checks again after every RPC.
	if !e.opts.Leading() {
		e.counts.notLeadingDrops.Add(1)
		return nil, true, nil
	}
	result, err := multibind.Commit(ctx, e.rpc, gatedBinder{e}, e.opts.Getter, call.Pod, call.Ranked, call.Attempt, call.Now)
	if isNotLeading(err) {
		return nil, true, nil
	}
	return driver.CommitDone{Token: call.Token, Result: result, Err: err}, false, nil
}
func isNotLeading(err error) bool {
	var stop notLeading
	return errors.As(err, &stop)
}
