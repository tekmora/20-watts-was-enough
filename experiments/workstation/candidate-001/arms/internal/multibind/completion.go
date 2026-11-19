package multibind

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
)

func (p *Pod) bindOne(ctx context.Context, client AgentClient, binder bind.Binder, getter bind.PodGetter, now time.Time) (Result, error) {
	node := p.names[p.current.Node]
	out, bindErr := binder.Bind(ctx, p.request.Ref, node)
	if bindErr != nil {
		out = bind.Outcome{Class: bind.Timeout}
	}
	reconciled := bind.Unresolved
	var reconcileErr error
	if out.Class == bind.Timeout {
		reconciled, reconcileErr = bind.Reconcile(ctx, getter, p.request.Ref, node)
	}
	d, err := bind.Interpret(out, reconciled)
	if err != nil {
		p.last = Result{Kind: Unresolved, Node: p.current.Node, ReservationID: p.current.ID}
		return p.last, fmt.Errorf("multibind outcome: %w", err)
	}
	result := p.complete(client, d, now)
	if cause := errors.Join(bindErr, reconcileErr); cause != nil {
		return result, fmt.Errorf("multibind binding/reconcile: %w", cause)
	}
	return result, nil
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
// An existing but unbound pod remains parked; no additional Binding is sent.
func (p *Pod) Observe(client AgentClient, state bind.PodState, now time.Time) (Result, error) {
	if client == nil || p.last.Kind != Unresolved {
		return p.last, fmt.Errorf("multibind observe: missing client or no unresolved Binding")
	}
	if result, stop := p.settledAtDeadline(client, now); stop {
		return result, nil
	}
	result := bind.Unbound
	switch {
	case !state.Exists:
		result = bind.Gone
	case state.NodeName == p.names[p.current.Node]:
		result = bind.BoundHere
	case state.NodeName != "":
		result = bind.BoundElsewhere
	}
	d, err := bind.Interpret(bind.Outcome{Class: bind.Timeout}, result)
	if err != nil {
		return p.last, fmt.Errorf("multibind observe: %w", err)
	}
	return p.complete(client, d, now), nil
}

func (p *Pod) settledAtDeadline(client AgentClient, now time.Time) (Result, bool) {
	if now.Before(p.request.Deadline) {
		return p.last, false
	}
	client.Release(p.current.ID, "cell_deadline", now)
	p.last = Result{Kind: Pending}
	return p.last, true
}
