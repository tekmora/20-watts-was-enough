package runner

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"
)

// StopBound bounds the join after cancellation and reserves process shutdown time.
const StopBound = 5 * time.Second

// StopError carries an executor stop reason and process exit code.
type StopError struct {
	Reason string // Stable counters classification.
	Code   int    // Exit code: lease loss one, validation two, invariant failure three.
}

// Error identifies the stop reason.
func (s StopError) Error() string { return "runner stop: " + s.Reason }

// Group owns a scalar-bounded set of joined tasks and a shared cancellation.
type Group struct {
	Context      context.Context // Shared process context.
	cancel       context.CancelCauseFunc
	mu           sync.Mutex
	count, limit int
	sealed       bool
	done         chan struct{}
}

// NewGroup creates a task owner without spawning a waiter goroutine.
func NewGroup(ctx context.Context, limit int) (*Group, error) {
	if ctx == nil || limit < 1 {
		return nil, fmt.Errorf("runner group: context and positive task limit required")
	}
	owned, cancel := context.WithCancelCause(ctx)
	return &Group{Context: owned, cancel: cancel, limit: limit, done: make(chan struct{}, limit)}, nil
}

// Start admits one task before spawning it; the lifetime task count is bounded.
func (g *Group) Start(name string, task func(context.Context) error) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.sealed || g.Context.Err() != nil || g.count >= g.limit || task == nil {
		return fmt.Errorf("runner task %s: admission closed or task bound reached", name)
	}
	g.count++
	go func() {
		defer func() { g.done <- struct{}{} }()
		if err := task(g.Context); err != nil && g.Context.Err() == nil {
			g.Fail(fmt.Errorf("runner task %s: %w", name, err))
		}
	}()
	return nil
}

// Fail cancels every task immediately with the first failure cause.
func (g *Group) Fail(err error) { g.cancel(err) }

// Cancel requests an orderly stop of every task.
func (g *Group) Cancel() { g.cancel(nil) }

// Wait seals task admission and waits at most five seconds after cancellation.
func (g *Group) Wait(timing Timing) error {
	g.mu.Lock()
	g.sealed = true
	count := g.count
	g.mu.Unlock()
	timeout := timing.After(StopBound)
	defer timing.Stop(timeout)
	for range count {
		select {
		case <-g.done:
		case <-timeout:
			return fmt.Errorf("runner join: five-second stop bound reached")
		}
	}
	return nil
}

// Exit classifies cancellation and invariant failures according to R37(h).
func Exit(ctx context.Context, runErr error) (int, string) {
	var stop StopError
	cause := context.Cause(ctx)
	if errors.As(cause, &stop) {
		return stop.Code, stop.Reason
	}
	if runErr != nil && !(ctx.Err() != nil && errors.Is(runErr, ctx.Err())) {
		return 3, "run-failure: " + runErr.Error()
	}
	if cause != nil && !errors.Is(cause, context.Canceled) && !errors.Is(cause, context.DeadlineExceeded) {
		return 3, "run-failure: " + cause.Error()
	}
	return 0, "requested-stop"
}
