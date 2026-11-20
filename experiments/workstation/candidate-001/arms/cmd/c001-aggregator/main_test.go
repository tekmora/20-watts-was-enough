package main

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/driver"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/runner"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/wire"
)

func TestValidationBeforeIO(t *testing.T) {
	calls := 0
	d := deps{execute: func(context.Context, runner.Config) int {
		calls++
		t.Fatal("I/O path reached before validation")
		return 3
	}}
	cases := [][]string{nil, {"--arm", "ARM"}, {"--arm", "A4"}, {"--cp", "0.5"}, {"--cell-start", "bad"}}
	for i, args := range cases {
		if rc := run(t.Context(), args, d); rc != 2 {
			t.Fatalf("case %d: rc %d", i, rc)
		}
	}
	if calls != 0 {
		t.Fatalf("I/O entered %d times", calls)
	}
}

func validFlags() []string {
	return strings.Fields("--arm A4 --cell-start 2100-01-01T00:00:00Z --cell-deadline 2100-01-01T00:00:10Z --idle-timeout 10s --max-events 1000 --event-queue 8 --counters-max-bytes 1048576 --counters-out /counters.json --listen-replicas 127.0.0.1:1 --listen-agents 127.0.0.1:2 --classes 1:1,2:2")
}
func TestRequiredFlagsExitTwo(t *testing.T) {
	args := validFlags()
	calls := 0
	d := deps{execute: func(context.Context, runner.Config) int { calls++; return 0 }}
	if rc := run(t.Context(), args, d); rc != 0 || calls != 1 {
		t.Fatalf("valid flags: rc=%d calls=%d", rc, calls)
	}
	for i := 0; i < len(args); i += 2 {
		t.Run(args[i], func(t *testing.T) {
			missing := append(slices.Clone(args[:i]), args[i+2:]...)
			if rc := run(t.Context(), missing, d); rc != 2 {
				t.Fatalf("missing %s: rc=%d", args[i], rc)
			}
		})
	}
	if calls != 1 {
		t.Fatalf("invalid flags reached I/O %d times", calls-1)
	}
}
func TestDeadlineExitCodes(t *testing.T) {
	for _, tc := range []struct {
		deadline string
		want     int
	}{
		{"2100-01-01T00:00:10Z", 0},
		{"2100-01-01T00:00:10.000000001Z", 2},
		{"2100-01-01T00:00:00Z", 2},
	} {
		t.Run(tc.deadline, func(t *testing.T) {
			args := validFlags()
			for i := 0; i < len(args); i += 2 {
				if args[i] == "--cell-deadline" {
					args[i+1] = tc.deadline
				}
			}
			called := false
			d := deps{execute: func(context.Context, runner.Config) int { called = true; return 0 }}
			rc := run(t.Context(), args, d)
			if rc != tc.want || called != (tc.want == 0) {
				t.Fatalf("deadline: rc=%d called=%v", rc, called)
			}
		})
	}
}

func TestListenAddressesExitTwo(t *testing.T) {
	args := validFlags()
	for i := 0; i < len(args); i += 2 {
		if args[i] == "--listen-agents" {
			args[i+1] = "127.0.0.1:1"
		}
	}
	if rc := run(t.Context(), args, deps{execute: func(context.Context, runner.Config) int { return 0 }}); rc != 2 {
		t.Fatalf("equal listen exit %d", rc)
	}
}
func TestA4Setup(t *testing.T) {
	for _, arm := range []string{"A4", "A4-noctx", "A4-nogate"} {
		t.Run(arm, func(t *testing.T) { testA4Setup(t, arm) })
	}
}
func testA4Setup(t *testing.T, arm string) {
	t.Helper()
	args := validFlags()
	args[1] = arm
	timers := runner.NewTimers(time.NewTimer)
	listens := 0
	setup := func(ctx context.Context, p *runner.Process) error {
		if err := setupAggregator(ctx, p); err != nil {
			return err
		}
		if p.APICounters != nil || len(p.Informers) != 0 || p.Role == nil {
			t.Fatal("aggregator API or role state")
		}
		p.Group.Cancel()
		return nil
	}
	d := deps{execute: func(ctx context.Context, c runner.Config) int {
		return runner.RunProcess(ctx, c, runner.Dependencies{Timing: runner.Timing{Now: func() time.Time { return c.CellStart }, After: timers.After, Stop: timers.Stop}, Setup: setup, Listen: func(_ string, n int, io, idle time.Duration) (*wire.Listener, error) {
			listens++
			return wire.Listen("127.0.0.1:0", n, io, idle)
		}, Write: func(string, runner.Record) error { return nil }})
	}}
	if rc := run(t.Context(), args, d); rc != 0 || listens != 2 {
		t.Fatalf("aggregator setup exit %d listens %d", rc, listens)
	}
}

func TestA4AcceptPartition(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer cancel()
	done := make(chan a4AcceptResult, 1)
	go func() { done <- runA4AcceptPartition(ctx) }()
	select {
	case result := <-done:
		if result.code != 0 || result.writes != 1 || result.record.Stop.Reason != "requested-stop" {
			t.Fatalf("aggregator accept partition: exit=%d writes=%d stop=%s", result.code, result.writes, result.record.Stop.Reason)
		}
		snapshots, ok := result.record.Wire.(map[string]wire.Snapshot)
		if !ok || snapshots[string(wire.ReplicaAggregator)].ReplicaAggregator.Received != 1 || snapshots[string(wire.AgentAggregator)].AgentAggregator.Received != 1 {
			t.Fatalf("aggregator accepted replica and agent reports missing from record: %#v", result.record.Wire)
		}
	case <-ctx.Done():
		t.Fatal("await aggregator accept partition and process shutdown: four-second deadline exceeded")
	}
}

type a4AcceptResult struct {
	code, writes int
	record       runner.Record
}

func runA4AcceptPartition(ctx context.Context) a4AcceptResult {
	var result a4AcceptResult
	var listeners []*wire.Listener
	timers := runner.NewTimers(time.NewTimer)
	d := deps{execute: func(ctx context.Context, c runner.Config) int {
		return runner.RunProcess(ctx, c, runner.Dependencies{
			Timing: runner.Timing{Now: func() time.Time { return c.CellStart }, After: timers.After, Stop: timers.Stop},
			Setup: func(ctx context.Context, p *runner.Process) error {
				if err := setupAggregator(ctx, p); err != nil {
					return err
				}
				return exerciseA4AcceptedPeers(ctx, p, listeners)
			},
			Listen: func(_ string, n int, io, idle time.Duration) (*wire.Listener, error) {
				listener, err := wire.Listen("127.0.0.1:0", n, io, idle)
				if err == nil {
					listeners = append(listeners, listener)
				}
				return listener, err
			},
			Write: func(_ string, record runner.Record) error {
				result.writes++
				result.record = record
				return nil
			},
		})
	}}
	result.code = run(ctx, validFlags(), d)
	return result
}

func exerciseA4AcceptedPeers(ctx context.Context, p *runner.Process, listeners []*wire.Listener) (err error) {
	if len(listeners) != 2 {
		return fmt.Errorf("aggregator accept: got %d listeners, want two", len(listeners))
	}
	for i, report := range []struct {
		channel wire.Channel
		message any
	}{
		{wire.ReplicaAggregator, wire.ReplicaReport{}},
		{wire.AgentAggregator, wire.AgentReport{}},
	} {
		envelope, encodeErr := wire.Encode("partition-report", report.message)
		if encodeErr != nil {
			return fmt.Errorf("aggregator accept %s encode: %w", report.channel, encodeErr)
		}
		conn, dialErr := wire.Dial(ctx, listeners[i].Addr().String(), report.channel, wire.IODeadline, p.Config.IdleTimeout)
		if dialErr != nil {
			return fmt.Errorf("aggregator accept %s dial: %w", report.channel, dialErr)
		}
		defer func() { err = errors.Join(err, conn.Close()) }()
		if sendErr := conn.Send(envelope); sendErr != nil {
			return fmt.Errorf("aggregator accept %s report: %w", report.channel, sendErr)
		}
	}
	if err := awaitA4AcceptedPeers(ctx, p); err != nil {
		return err
	}
	p.Group.Cancel()
	return nil
}

func awaitA4AcceptedPeers(ctx context.Context, p *runner.Process) error {
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	for range 400 {
		peers := p.Executor.WireCounters(map[string]driver.Peer{"replica": 0, "agent": wire.MaxConnections})
		if peers["replica"].ReplicaAggregator.Received == 1 && peers["agent"].AgentAggregator.Received == 1 {
			return nil
		}
		select {
		case <-p.Group.Context.Done():
			return fmt.Errorf("await aggregator accept at replica peer 0 and agent peer %d: %w", wire.MaxConnections, context.Cause(p.Group.Context))
		case <-ctx.Done():
			return fmt.Errorf("await aggregator accept partition: %w", ctx.Err())
		case <-ticker.C:
		}
	}
	return fmt.Errorf("await aggregator accept partition: 400-check bound reached")
}
