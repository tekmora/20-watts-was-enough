package multibind

import (
	"context"
	"fmt"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
)

func (p *Pod) bindOne(ctx context.Context, client AgentClient, binder bind.Binder, getter bind.PodGetter, now time.Time) (Result, error) {
	node := p.names[p.current.Node]
	out, bindErr := binder.Bind(ctx, p.request.Ref, node)
	if bindErr != nil {
		client.Release(p.current.ID, "binder_error", now)
		p.last = Result{Kind: Pending}
		return p.last, fmt.Errorf("multibind binder: %w", bindErr)
	}
	reconciled := bind.Unresolved
	if out.Class == bind.Timeout {
		var err error
		reconciled, err = bind.Reconcile(ctx, getter, p.request.Ref, node)
		if err != nil {
			// GET failures are classified runtime outcomes, not core errors (R29).
			reconciled = bind.Unresolved
		}
	}
	d, err := bind.Interpret(out, reconciled)
	if err != nil {
		p.last = Result{Kind: Unresolved, Node: p.current.Node, ReservationID: p.current.ID}
		return p.last, fmt.Errorf("multibind outcome: %w", err)
	}
	return p.complete(client, d, now), nil
}

func (p *Pod) complete(client AgentClient, d bind.Decision, now time.Time) Result {
	p.counts.Record(d)
	p.last = Result{Kind: decisionKind(d.Status), Node: p.current.Node, ReservationID: p.current.ID}
	if d.Release {
		client.Release(p.current.ID, "binding_completion", now)
	}
	return p.last
}

func decisionKind(status bind.Status) Kind {
	switch status {
	case bind.Placed:
		return Bound
	case bind.Retry:
		return Requeue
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

// Observe resolves an unresolved Binding from a UID-verified watch update.
// R21: an existing unbound pod releases its debit and becomes retryable.
func (p *Pod) Observe(client AgentClient, state bind.PodState, now time.Time) (Result, error) {
	if client == nil || p.last.Kind != Unresolved {
		return p.last, fmt.Errorf("multibind observe: missing client or no unresolved Binding")
	}
	if result, stop := p.settledAtDeadline(client, now); stop {
		return result, nil
	}
	result := bind.Classify(state, p.names[p.current.Node])
	d, err := bind.Interpret(bind.Outcome{Class: bind.Timeout}, result)
	if err != nil {
		return p.last, fmt.Errorf("multibind observe: %w", err)
	}
	p.complete(client, d, now)
	if d.Status == bind.Retry {
		return p.requeue(now)
	}
	return p.last, nil
}

func (p *Pod) settledAtDeadline(client AgentClient, now time.Time) (Result, bool) {
	if now.Before(p.request.Deadline) {
		return p.last, false
	}
	client.Release(p.current.ID, "cell_deadline", now)
	p.last = Result{Kind: Pending}
	return p.last, true
}
