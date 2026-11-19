// Package bind implements candidate-001 Binding reconciliation. See
// experiments/candidates/001-adaptive-topology.md, Cluster-placement track, Arms.
// A4 also follows experiments/candidates/013-deficit-capability-routing.md,
// State and units.
// This is NO_RESULT development code; it supplies no scientific evidence.
package bind

import (
	"context"
	"fmt"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
)

// PodRef binds identity to UID as well as the API namespace/name.
type PodRef struct{ UID, Namespace, Name string }

// Pod is a replica-owned placement request with a frozen cell deadline.
type Pod struct {
	Ref      PodRef
	Req      res.Resources
	Owner    int
	Deadline time.Time
}

// Validate rejects undeclared requests, missing identity and expired cells.
func (p Pod) Validate(now time.Time) error {
	if p.Ref.UID == "" || p.Owner < 0 || !p.Deadline.After(now) {
		return fmt.Errorf("binding pod: missing uid, invalid owner or elapsed cell deadline")
	}
	if err := p.Req.ValidatePod(); err != nil {
		return fmt.Errorf("binding pod request: %w", err)
	}
	return nil
}

type Class uint8

const (
	Created Class = iota + 1
	Conflict
	NotFound
	Rejected
	Timeout
)

// Outcome is authoritative only when err == nil; Timeout is always ambiguous.
// Rejected carries its authoritative non-201 code (excluding 409 and 404).
type Outcome struct {
	Class Class
	Code  int
}

// Binder implementations honor ctx's deadline; no transport is supplied here.
// Classified API answers, including transport failures as Timeout, return nil
// error. Non-nil errors indicate invalid input or a broken invariant (R29).
type Binder interface {
	Bind(ctx context.Context, pod PodRef, node string) (Outcome, error)
}

// PodState is an authoritative GET snapshot, after UID verification by the driver.
type PodState struct {
	Exists   bool
	NodeName string
}

// PodGetter implementations honor ctx and verify the requested UID.
type PodGetter interface {
	Get(ctx context.Context, pod PodRef) (PodState, error)
}

type ReconcileResult uint8

const (
	BoundHere ReconcileResult = iota + 1
	BoundElsewhere
	Unbound
	Gone
	Unresolved
)

// Reconcile caps GET at two seconds and the caller's earlier deadline.
// Errors/timeouts remain unresolved; an authoritative Unbound result permits
// R21 release/retry through Interpret.
func Reconcile(ctx context.Context, getter PodGetter, pod PodRef, node string) (ReconcileResult, error) {
	if ctx == nil || getter == nil || node == "" {
		return Unresolved, fmt.Errorf("binding reconcile: missing context, getter or node")
	}
	getCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	state, err := getter.Get(getCtx, pod)
	if err != nil {
		return Unresolved, fmt.Errorf("binding reconcile get: %w", err)
	}
	if err := getCtx.Err(); err != nil {
		return Unresolved, fmt.Errorf("binding reconcile deadline: %w", err)
	}
	return Classify(state, node), nil
}

// Classify interprets a UID-verified snapshot relative to the requested node.
func Classify(state PodState, node string) ReconcileResult {
	if !state.Exists {
		return Gone
	}
	if state.NodeName == "" {
		return Unbound
	}
	if state.NodeName == node {
		return BoundHere
	}
	return BoundElsewhere
}
