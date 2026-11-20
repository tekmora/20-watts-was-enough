// Command c001-agent executes the R37/R38 node-agent process.
// NO_RESULT development code; no scientific result is produced.
package main

import (
	"context"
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
	config, err := runner.Parse(runner.AgentCommand, args)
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
	return runner.RunProcess(ctx, c, runner.Dependencies{Timing: runner.Timing{Now: time.Now, After: timers.After, Stop: timers.Stop}, Setup: setupAgent, Dial: wire.Dial, Listen: wire.Listen, Write: runner.WriteCounters})
}
