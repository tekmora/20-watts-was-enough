// Package multibind implements candidate-001 A2 commit. See
// experiments/candidates/001-adaptive-topology.md, Cluster-placement track, Arms.
// The A4 comparator follows experiments/candidates/013-deficit-capability-routing.md,
// State and units.
// This is NO_RESULT development code; it supplies no scientific evidence.
package multibind

import (
	"context"
	"fmt"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/backoff"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/sample"
)

const MaxCandidates = 3

// AgentClient routes a reservation to its owning agent; Agent satisfies this
// interface for tests restricted to that agent's owned nodes.
type AgentClient interface {
	Admit(agent.Reservation, time.Time) (bool, error)
	Release(id, reason string, now time.Time)
}

type Kind uint8

const (
	Bound Kind = iota + 1
	Requeue
	Pending
	Dropped
	Stopped409
	Unresolved
	Elsewhere
)

type Result struct {
	Kind          Kind
	Node          int
	At            time.Time
	ReservationID string
}

// Pod holds serialized replica state across attempts, preventing a second
// Binding while unresolved. Node names are supplied by the driver's node set.
type Pod struct {
	request bind.Pod
	names   []string
	attempt int
	last    Result
	current agent.Reservation
	counts  bind.Counters
}

func New(pod bind.Pod, nodeNames []string, now time.Time) (*Pod, error) {
	if err := pod.Validate(now); err != nil {
		return nil, fmt.Errorf("multibind new: %w", err)
	}
	if len(nodeNames) == 0 || len(nodeNames) > sample.MaxNodes {
		return nil, fmt.Errorf("multibind new: invalid node-name count")
	}
	// The validated node-name count bounds this scan.
	for _, name := range nodeNames {
		if name == "" {
			return nil, fmt.Errorf("multibind new: empty node name")
		}
	}
	return &Pod{request: pod, names: append([]string{}, nodeNames...)}, nil
}

func (p *Pod) Counters() bind.Counters { return p.counts }

// Commit tries at most three sequential admits/Bindings. Runtime outcomes are
// classified results with nil error (R29); failed reconcile GETs park and count
// AmbiguousParked. Errors indicate invalid input or a broken invariant; a Binder
// error releases the debit and stops immediately with Pending.
// Binder/Get calls receive explicit deadlines; core time is caller-supplied.
func Commit(ctx context.Context, client AgentClient, binder bind.Binder, getter bind.PodGetter, p *Pod, ranked []int, attempt int, now time.Time) (Result, error) {
	if missingDependency(ctx, client, binder, getter, p) {
		return Result{}, fmt.Errorf("multibind commit: missing context, dependency or pod")
	}
	if result, stop := p.settled(client, now); stop {
		return result, nil
	}
	if err := p.validate(ranked, attempt, now); err != nil {
		return p.last, fmt.Errorf("multibind commit: %w", err)
	}
	p.attempt = attempt
	cellCtx, cancel := context.WithDeadline(ctx, p.request.Deadline)
	defer cancel()
	// validate bounds ranked to MaxCandidates == 3.
	for k, node := range ranked {
		r := agent.Reservation{ID: agent.ReservationID(p.request.Ref.UID, p.request.Owner, attempt, k), PodUID: p.request.Ref.UID, Owner: p.request.Owner, Node: node, Req: p.request.Req, Deadline: p.request.Deadline}
		accepted, err := client.Admit(r, now)
		if err != nil {
			return p.requeueWithError(now, fmt.Errorf("multibind admit node %d: %w", node, err))
		}
		if !accepted {
			continue
		}
		p.current = r
		result, err := p.bindOne(cellCtx, client, binder, getter, now)
		if err != nil {
			return result, fmt.Errorf("multibind node %d: %w", node, err)
		}
		if result.Kind != Requeue {
			return result, nil
		}
	}
	return p.requeue(now)
}

func (p *Pod) validate(ranked []int, attempt int, now time.Time) error {
	if attempt != p.attempt+1 || now.Before(p.last.At) {
		return fmt.Errorf("multibind attempt: early retry or nonsequential attempt")
	}
	if _, err := backoff.Delay(attempt); err != nil {
		return fmt.Errorf("multibind attempt: %w", err)
	}
	if err := p.request.Validate(now); err != nil {
		return fmt.Errorf("multibind pod: %w", err)
	}
	if len(ranked) > MaxCandidates {
		return fmt.Errorf("multibind candidates: count exceeds %d", MaxCandidates)
	}
	seen := make(map[int]bool, len(ranked))
	for _, node := range ranked {
		if invalidCandidate(node, len(p.names), seen) {
			return fmt.Errorf("multibind candidates: duplicate or invalid index %d", node)
		}
		if p.names[node] == "" {
			return fmt.Errorf("multibind candidates: missing name for node %d", node)
		}
		seen[node] = true
	}
	return nil
}

func (p *Pod) settled(client AgentClient, now time.Time) (Result, bool) {
	if p.last.Kind != 0 && p.last.Kind != Requeue && p.last.Kind != Unresolved {
		return p.last, true
	}
	if !now.Before(p.request.Deadline) {
		if p.current.ID != "" {
			client.Release(p.current.ID, "cell_deadline", now)
		}
		p.last = Result{Kind: Pending}
		return p.last, true
	}
	return p.last, p.last.Kind == Unresolved
}

func (p *Pod) requeue(now time.Time) (Result, error) {
	at, pending, err := backoff.Next(p.attempt, now)
	if err != nil {
		return p.last, fmt.Errorf("multibind requeue: %w", err)
	}
	p.last = Result{Kind: Requeue, At: at}
	if pending || !at.Before(p.request.Deadline) {
		p.last = Result{Kind: Pending}
	}
	return p.last, nil
}

func (p *Pod) requeueWithError(now time.Time, cause error) (Result, error) {
	result, err := p.requeue(now)
	if err != nil {
		return result, fmt.Errorf("multibind failed admission: %w; retry: %w", cause, err)
	}
	return result, cause
}

func missingDependency(ctx context.Context, client AgentClient, binder bind.Binder, getter bind.PodGetter, p *Pod) bool {
	return ctx == nil || client == nil || binder == nil || getter == nil || p == nil
}

func invalidCandidate(node, n int, seen map[int]bool) bool {
	return node < 0 || node >= n || seen[node]
}
