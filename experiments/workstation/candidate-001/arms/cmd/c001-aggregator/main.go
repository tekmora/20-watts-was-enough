// Command c001-aggregator executes the R37/R38 context aggregator process.
// NO_RESULT development code; no scientific result is produced.
package main

import (
	"context"
	"fmt"
	"os"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/runner"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/wire"
)

type deps struct {
	execute func(context.Context, runner.Config) int
}

func main() {
	os.Exit(runner.SignalRun(os.Args[1:], func(ctx context.Context, args []string) int { return run(ctx, args, deps{execute: runCell}) }))
}
func run(ctx context.Context, args []string, d deps) int {
	config, err := runner.Parse(runner.AggregatorCommand, args)
	if err != nil {
		return 2
	}
	if d.execute == nil {
		return 3
	}
	return d.execute(ctx, config)
}
func runCell(ctx context.Context, c runner.Config) int {
	timers := runner.NewTimers(time.NewTimer)
	return runner.RunProcess(ctx, c, runner.Dependencies{Timing: runner.Timing{Now: time.Now, After: timers.After, Stop: timers.Stop}, Setup: setupAggregator, Dial: wire.Dial, Listen: wire.Listen, Write: runner.WriteCounters})
}
func setupAggregator(ctx context.Context, p *runner.Process) error {
	// R37(l): the aggregator has no API client or node set.
	if err := p.InitExecutor(nil, nil, nil); err != nil {
		return fmt.Errorf("aggregator executor: %w", err)
	}
	if err := p.SetRole(nil); err != nil {
		return fmt.Errorf("aggregator role: %w", err)
	}
	if err := p.Listen(string(wire.ReplicaAggregator), p.Config.ListenReplicas, wire.ReplicaAggregator, 0); err != nil {
		return fmt.Errorf("aggregator replicas: %w", err)
	}
	if err := p.Listen(string(wire.AgentAggregator), p.Config.ListenAgents, wire.AgentAggregator, wire.MaxConnections); err != nil {
		return fmt.Errorf("aggregator agents: %w", err)
	}
	return nil
}
