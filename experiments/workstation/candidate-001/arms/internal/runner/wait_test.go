package runner

import (
	"context"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/driver"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/wire"
)

func awaitTest[T any](t *testing.T, event string, parent context.Context, wait func(context.Context) (T, error)) (T, error) {
	t.Helper()
	// Reserve assertion and cleanup time within the five-second test ceiling.
	ctx, cancel := context.WithTimeout(parent, 5*time.Second-100*time.Millisecond)
	defer cancel()
	value, err := wait(ctx)
	if ctx.Err() == context.DeadlineExceeded && parent.Err() == nil {
		t.Fatalf("await %s: five-second test bound reached", event)
	}
	return value, err
}
func receiveTest[T any](t *testing.T, event string, ch <-chan T) T {
	t.Helper()
	value, err := awaitTest(t, event, context.Background(), func(ctx context.Context) (T, error) {
		select {
		case value := <-ch:
			return value, nil
		case <-ctx.Done():
			var zero T
			return zero, ctx.Err()
		}
	})
	require(t, err == nil, "await %s: %v", event, err)
	return value
}
func nextTest(t *testing.T, e *Executor, ctx context.Context, wake time.Time) (driver.Event, error) {
	t.Helper()
	return awaitTest(t, "executor Next", ctx, func(ctx context.Context) (driver.Event, error) { return e.Next(ctx, wake) })
}
func joinTest(t *testing.T, g *Group) error {
	t.Helper()
	_, err := awaitTest(t, "group join", context.Background(), func(ctx context.Context) (struct{}, error) {
		deadline, ok := ctx.Deadline()
		require(t, ok, "group join test deadline missing")
		timing := joinTiming()
		after := timing.After
		timing.After = func(d time.Duration) <-chan time.Time { return after(min(d, time.Until(deadline)-time.Millisecond)) }
		err := g.Wait(timing)
		if err != nil {
			t.Fatalf("await group join: %v", err)
		}
		return struct{}{}, nil
	})
	return err
}

func recvTest(t *testing.T, peer *wire.Conn) (wire.Envelope, error) {
	t.Helper()
	// wire.Conn enforces its one-second I/O/idle deadline.
	return awaitTest(t, "wire frame", context.Background(), func(context.Context) (wire.Envelope, error) { return peer.Recv() })
}
func admitTest(t *testing.T, c *RPCClient, r agent.Reservation, now time.Time) (bool, error) {
	t.Helper()
	done := make(chan admitAnswer, 1)
	err := c.executor.group.Start("test-admit", func(context.Context) error {
		accepted, err := c.Admit(r, now)
		done <- admitAnswer{accepted, err}
		return nil
	})
	require(t, err == nil, "start admit: %v", err)
	answer := receiveTest(t, "RPC admission", done)
	return answer.accepted, answer.err
}
