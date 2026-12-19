package runner

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/driver"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/wire"
)

// Dependencies supplies cmd-owned I/O and initialization to a process.
type Dependencies struct {
	Timing Timing                                                                                        // Explicit receiver clock and timers.
	Setup  func(context.Context, *Process) error                                                         // API and informer glue, then listeners.
	Dial   func(context.Context, string, wire.Channel, time.Duration, time.Duration) (*wire.Conn, error) // Dial seam.
	Listen func(string, int, time.Duration, time.Duration) (*wire.Listener, error)                       // Listener seam.
	Write  func(string, Record) error                                                                    // Exclusive counters writer.
}

// Process owns one R37 lifecycle; cmd installs APIs without exposing kube types.
type Process struct {
	Config       Config                // Validated flags.
	Group        *Group                // Joined process tasks.
	Executor     *Executor             // Initialized after client construction.
	Role         driver.Role           // Serialized driver state.
	RoleCounters func() any            // Driver snapshot after the loop exits.
	APICounters  func() any            // Atomic API counters reader.
	Informers    map[string]func() any // At most three translation counters readers.
	start        Start
	syncChecks   []func() bool // At most three informer readiness checks.
	deps         Dependencies
	listeners    map[string]*wire.Listener // At most two listeners.
	dialed       map[string]driver.Peer    // At most five positional outgoing peers.
}

// RunProcess initializes, runs, joins and writes counters once on every path.
func RunProcess(ctx context.Context, c Config, deps Dependencies) int {
	if err := deps.Timing.validate(); err != nil {
		return 3
	}
	ctx, cancel := context.WithDeadline(ctx, c.CellDeadline.Add(StopBound))
	defer cancel()
	group, err := NewGroup(ctx, c.Workers+c.PeerLimit()+6)
	if err != nil {
		return 3
	}
	p := &Process{Config: c, Group: group, deps: deps, Informers: make(map[string]func() any), listeners: make(map[string]*wire.Listener), dialed: make(map[string]driver.Peer)}
	if c.CellDeadline.After(deps.Timing.Now().Add(ProcessCeiling - StopBound)) {
		group.Fail(StopError{Code: 2, Reason: "process-ceiling"})
		return p.finish(nil)
	}
	if deps.Setup == nil {
		return p.finish(fmt.Errorf("process setup missing"))
	}
	err = deps.Setup(group.Context, p)
	if err == nil {
		err = p.syncInformers()
	}
	if err == nil {
		err = p.connect()
	}
	if err == nil {
		if p.Executor == nil || p.Role == nil {
			err = fmt.Errorf("process executor or role missing")
		} else {
			err = p.Executor.Run(p.Role)
		}
	}
	return p.finish(err)
}

// InitExecutor starts the worker pool after cmd has constructed the API side.
func (p *Process) InitExecutor(binder bind.Binder, getter bind.PodGetter, leading func() bool) error {
	c := p.Config
	workers := 0
	if c.Command == ReplicaCommand {
		workers = c.Workers
	}
	e, err := NewExecutor(p.Group, Options{Workers: workers, EventQueue: c.EventQueue, MaxEvents: c.MaxEvents, MaxPeers: c.PeerLimit(), RequestTimeout: c.RequestTimeout, Timing: p.deps.Timing, Binder: binder, Getter: getter, Leading: leading, CellDeadline: c.CellDeadline})
	if err != nil {
		return fmt.Errorf("process executor: %w", err)
	}
	p.Executor = e
	if c.Command == ReplicaCommand && c.Kind == driver.ArmA2 {
		client, err := NewRPCClient(e, c.Index, c.MaxPods, c.AgentPeers())
		if err != nil {
			return fmt.Errorf("process RPC: %w", err)
		}
		e.UseRPC(client)
	}
	return nil
}

// SetRole constructs the driver from verified frozen nodes, or no nodes for an aggregator.
func (p *Process) SetRole(nodes []Node) error { return p.setRole(nodes) }
func (p *Process) finish(runErr error) int {
	code, reason := Exit(p.Group.Context, runErr)
	p.Group.Cancel()
	var closeErr error
	for _, listener := range p.listeners {
		closeErr = errors.Join(closeErr, listener.Close())
	}
	if p.Executor != nil {
		closeErr = errors.Join(closeErr, p.Executor.Close())
	}
	joinErr := p.Group.Wait(p.deps.Timing)
	if err := errors.Join(closeErr, joinErr); err != nil && code == 0 {
		code, reason = 3, "shutdown-failure: "+err.Error()
	}
	record := p.record(reason)
	if _, err := encodeCounters(record); err != nil {
		return 4
	}
	writer := p.deps.Write
	if writer == nil {
		writer = WriteCounters
	}
	if err := writer(p.Config.CountersOut, record); err != nil {
		return 4
	}
	return code
}
func (p *Process) record(reason string) Record {
	c := p.Config
	r := Record{MaxBytes: c.CountersMaxBytes, Start: p.start, Command: string(c.Command), Arm: c.Arm, Index: c.Index, Stop: Stop{Reason: reason, At: p.deps.Timing.Now()}, Informers: map[string]any{}, Wire: map[string]wire.Snapshot{}}
	if p.RoleCounters != nil {
		r.Role = p.RoleCounters()
	}
	if p.APICounters != nil {
		r.API = p.APICounters()
	}
	informers := make(map[string]any, len(p.Informers))
	for name, snapshot := range p.Informers {
		informers[name] = snapshot()
	}
	r.Informers = informers
	snapshots := make(map[string]wire.Snapshot, len(p.listeners)+len(p.dialed))
	for name, listener := range p.listeners {
		snapshots[name] = listener.Counters()
	}
	if p.Executor != nil {
		for name, snapshot := range p.Executor.WireCounters(p.dialed) {
			snapshots[name] = snapshot
		}
		r.Executor = p.Executor.Counters()
	}
	r.Wire = snapshots
	return r
}
