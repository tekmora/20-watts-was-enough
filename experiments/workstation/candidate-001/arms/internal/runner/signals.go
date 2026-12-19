package runner

import (
	"context"
	"os/signal"
	"syscall"
	"time"
)

// ProcessCeiling bounds one command process (R41(a)): the longest cell window, 1 h (the idle-timeout ceiling in
// config_validate.go:102), plus at most 1 h between launch and cell start.
const ProcessCeiling = 2 * time.Hour

// SignalRun supplies cmd's shared SIGTERM/SIGINT lifecycle under ProcessCeiling, cancelling before exit.
func SignalRun(args []string, entry func(context.Context, []string) int) int {
	signals, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	ctx, cancel := context.WithTimeout(signals, ProcessCeiling)
	defer cancel()
	return entry(ctx, args)
}
