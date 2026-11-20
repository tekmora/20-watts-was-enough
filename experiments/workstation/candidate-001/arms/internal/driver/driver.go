// Package driver implements candidate-001 process roles under host records R31, R32, R36 and R38.
// NO_RESULT development code, no scientific evidence.
package driver

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/multibind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/owner"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/wire"
)

// Peer identifies a cmd-assigned connection; values are nonnegative.
type Peer int

// Event is an input to one serialized role.
type Event interface{ isEvent() }

// Timer indicates that the requested wake time has arrived.
type Timer struct{}

// Frame retains the connection on which an envelope arrived.
type Frame struct {
	// Peer identifies the connection.
	Peer Peer
	// Envelope carries the typed protocol frame.
	Envelope wire.Envelope
}

// PeerClosed indicates a transport failure or closed connection.
type PeerClosed struct {
	// Peer identifies the closed connection.
	Peer Peer
}

// PodKind identifies pending, bound, and deleted informer observations.
type PodKind uint8

const (
	// PodPending is an unbound pod observation.
	PodPending PodKind = iota + 1
	// PodBound is an authoritative binding observation.
	PodBound
	// PodDeleted releases all local state for a pod UID.
	PodDeleted
)

// PodChange carries a pod observation without Kubernetes dependencies.
type PodChange struct {
	// Kind identifies the informer transition.
	Kind PodKind
	// Ref retains the pod UID and API identity.
	Ref bind.PodRef
	// Node identifies the frozen node.
	Node int
	// Req carries CPU millicores, memory mebibytes, and pod slots.
	Req res.Resources
}

// NodeChange records a change to the frozen node set.
type NodeChange struct {
	// Deleted indicates node deletion.
	Deleted bool
	// Node identifies the frozen node.
	Node agent.Node
}

// Leases contains the full current replica lease snapshot.
type Leases struct {
	// Leases contains the complete renewal snapshot.
	Leases []owner.Lease
}

// BindDone completes exactly one Binding API call with its assigned token.
type BindDone struct {
	// Token matches the outstanding API call.
	Token uint64
	// Outcome carries the executor's authoritative R26 classification.
	Outcome bind.Outcome
	// Err identifies an internal executor failure.
	Err error
}

// CommitDone returns exclusive ownership of a multibind pod to the role.
type CommitDone struct {
	// Token matches the dispatched commit job.
	Token uint64
	// Result is the classified multibind completion.
	Result multibind.Result
	// Err identifies an internal executor failure.
	Err error
}

func (CommitDone) isEvent() {}

// ReconcileDone completes a GET; a non-nil Err leaves the Binding unresolved.
type ReconcileDone struct {
	// Token matches the outstanding API call.
	Token uint64
	// Result carries the UID-verified reconcile classification.
	Result bind.ReconcileResult
	// Err identifies an internal executor failure.
	Err error
}

func (BindDone) isEvent()      {}
func (ReconcileDone) isEvent() {}

func (Timer) isEvent()      {}
func (Frame) isEvent()      {}
func (PeerClosed) isEvent() {}
func (PodChange) isEvent()  {}
func (NodeChange) isEvent() {}
func (Leases) isEvent()     {}

// Effect is an output of one serialized role.
type Effect interface{ isEffect() }

// Send directs an envelope to its connection.
type Send struct {
	// Peer identifies the connection.
	Peer Peer
	// Envelope carries the typed protocol frame.
	Envelope wire.Envelope
}

// BindCall asks cmd to execute a Binding POST under the R26 deadline.
type BindCall struct {
	// Token is strictly increasing from one across all API effects.
	Token uint64
	// Ref binds the call to a pod UID and API identity.
	Ref bind.PodRef
	// Node names the frozen Binding target.
	Node string
}

// CommitCall asks cmd to run multibind.Commit on one API worker.
// The worker exclusively owns Pod until its matching CommitDone.
type CommitCall struct {
	// Token shares the monotonically increasing API effect sequence.
	Token uint64
	// Pod is exclusively owned by the worker while the token is outstanding.
	Pod *multibind.Pod
	// Ranked contains at most three sequential commit candidates.
	Ranked []int
	// Attempt is the one-based multibind attempt.
	Attempt int
	// Now is the role's dispatch time, anchoring F5 backoff.
	Now time.Time
}

func (CommitCall) isEffect() {}

// ReconcileCall asks cmd to reconcile with the two-second GET cap.
type ReconcileCall struct {
	// Token is strictly increasing from one across all API effects.
	Token uint64
	// Ref binds the call to a pod UID and API identity.
	Ref bind.PodRef
	// Node names the frozen Binding target.
	Node string
}

func (BindCall) isEffect()      {}
func (ReconcileCall) isEffect() {}

func (Send) isEffect() {}

// Clock supplies the receiver's injected time.
type Clock interface {
	// Now returns the receiver time for this iteration.
	Now() time.Time
}

// Source returns an event or Timer at wake; zero wake disables the timer.
type Source interface {
	// Next honors cancellation and the optional wake deadline.
	Next(ctx context.Context, wake time.Time) (Event, error)
}

// Sink executes an effect; errors signify invariant breaks, not transport loss.
type Sink interface {
	// Do executes one effect, returning only invariant errors.
	Do(Effect) error
}

// Role owns all state touched by its Handle and Wake methods.
type Role interface {
	// Handle consumes one event with receiver-local time.
	Handle(Event, time.Time) ([]Effect, error)
	// Wake returns the next required wake, or zero to disable timers.
	Wake() time.Time
}

// ErrEventBound indicates exhaustion of the caller's scalar event bound.
var ErrEventBound = errors.New("driver run: event bound reached")

// Run drives one role without creating goroutines or reading a real clock.
func Run(ctx context.Context, role Role, src Source, sink Sink, clock Clock, maxEvents int) error {
	if err := validateRun(maxEvents, []any{ctx, role, src, sink, clock}); err != nil {
		return fmt.Errorf("driver run: %w", err)
	}
	for n := 0; n < maxEvents; n++ {
		ev, err := src.Next(ctx, role.Wake())
		if err != nil {
			if ctx.Err() != nil && errors.Is(err, ctx.Err()) {
				return nil
			}
			return fmt.Errorf("driver run source: %w", err)
		}
		effects, err := role.Handle(ev, clock.Now())
		if err != nil {
			return fmt.Errorf("driver run handle: %w", err)
		}
		if err := deliver(sink, effects); err != nil {
			return fmt.Errorf("driver run: %w", err)
		}
	}
	return ErrEventBound
}
func validateRun(maxEvents int, dependencies []any) error {
	if maxEvents < 1 {
		return fmt.Errorf("invalid event bound")
	}
	// Run supplies exactly five dependencies.
	for _, dependency := range dependencies {
		if nilValue(dependency) {
			return fmt.Errorf("missing dependency")
		}
	}
	return nil
}
func nilValue(v any) bool {
	if v == nil {
		return true
	}
	r := reflect.ValueOf(v)
	switch r.Kind() {
	case reflect.Chan, reflect.Func, reflect.Interface, reflect.Map, reflect.Pointer, reflect.Slice:
		return r.IsNil()
	default:
		return false
	}
}
func deliver(sink Sink, effects []Effect) error {
	// The role's returned slice length bounds effect delivery.
	for _, effect := range effects {
		if err := sink.Do(effect); err != nil {
			return fmt.Errorf("sink effect: %w", err)
		}
	}
	return nil
}
func send(peer Peer, id string, msg any) ([]Effect, error) {
	env, err := wire.Encode(id, msg)
	if err != nil {
		return nil, fmt.Errorf("driver encode: %w", err)
	}
	return []Effect{Send{Peer: peer, Envelope: env}}, nil
}
func errorText(err error) string {
	if err != nil {
		return err.Error()
	}
	return ""
}
func copyFaults(src map[string]uint64) map[string]uint64 {
	dst := make(map[string]uint64, len(src))
	// Fault keys come from the finite wire vocabulary and fixed driver reasons.
	for key, value := range src {
		dst[key] = value
	}
	return dst
}

type cadence struct{ next, deadline time.Time }

func newCadence(start, deadline time.Time) cadence {
	return cadence{next: start.Add(time.Second), deadline: deadline}
}
func (c *cadence) due(now time.Time) bool {
	if c.next.After(c.deadline) || now.Before(c.next) {
		return false
	}
	limit := now
	if limit.After(c.deadline) {
		limit = c.deadline
	}
	// Every boundary retains the start's fractional second. Avoid duration
	// saturation when skipping a gap larger than time.Duration can represent.
	offset := time.Duration(limit.Nanosecond() - c.next.Nanosecond())
	if offset < 0 {
		offset += time.Second
	}
	c.next = limit.Add(time.Second - offset)
	return true
}
func (c cadence) wake() time.Time {
	if c.next.After(c.deadline) {
		return c.deadline
	}
	return c.next
}
func earlier(a, b time.Time) time.Time {
	if a.IsZero() || (!b.IsZero() && b.Before(a)) {
		return b
	}
	return a
}
func validateCell(start, deadline time.Time) error {
	if start.IsZero() || !deadline.After(start) {
		return fmt.Errorf("invalid cell interval")
	}
	return nil
}
