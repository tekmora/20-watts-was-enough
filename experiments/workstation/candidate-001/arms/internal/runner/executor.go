package runner

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/driver"
)

// Options freezes the executor's bounds, API interfaces and clock seams.
type Options struct {
	CellDeadline   time.Time      // Final Timer followed by orderly cancellation; zero disables.
	Workers        int            // API concurrency and outstanding-call cap; zero for non-replicas.
	EventQueue     int            // Producer queue capacity.
	MaxEvents      int            // Per-reader frame bound and driver event bound.
	MaxPeers       int            // Lifetime connection and loop-local closure bound.
	RequestTimeout time.Duration  // Binding and RPC reply deadline.
	Timing         Timing         // Receiver time and cancellable timers.
	Binder         bind.Binder    // Kubernetes-free Binding interface.
	Getter         bind.PodGetter // Kubernetes-free UID-verified GET interface.
	Leading        func() bool    // Checked immediately before each Binding.
}

// Executor implements driver.Source and driver.Sink, owning bounded API workers.
type Executor struct {
	group             *Group
	opts              Options
	source            *source
	counts            counts
	jobs              chan driver.Effect
	tokens            map[uint64]bool // Loop-owned; retained through delivery of the done event.
	peersMu           sync.Mutex
	peers             map[driver.Peer]*connection
	deadlineDelivered bool
	rpc               *RPCClient
}

// NewExecutor validates dependencies and starts exactly Workers API workers.
func NewExecutor(group *Group, opts Options) (*Executor, error) {
	if err := validateOptions(group, opts); err != nil {
		return nil, fmt.Errorf("runner executor: %w", err)
	}
	e := &Executor{group: group, opts: opts, jobs: make(chan driver.Effect, opts.Workers), tokens: make(map[uint64]bool), peers: make(map[driver.Peer]*connection)}
	e.source = newSource(opts.EventQueue, opts.MaxPeers, opts.Timing, &e.counts)
	for i := 0; i < opts.Workers; i++ {
		if err := group.Start(fmt.Sprintf("api/%d", i), e.worker); err != nil {
			return nil, fmt.Errorf("runner start worker: %w", err)
		}
	}
	return e, nil
}
func validateOptions(group *Group, o Options) error {
	if group == nil || invalidBounds(o) {
		return fmt.Errorf("invalid group or scalar bounds")
	}
	if err := o.Timing.validate(); err != nil {
		return fmt.Errorf("clock: %w", err)
	}
	if o.Workers > 0 && missingAPI(o) {
		return fmt.Errorf("API workers require binder, getter, lease gate and timeout")
	}
	return nil
}

// Emit blocks a producer on the single bounded queue, honoring cancellation.
func (e *Executor) Emit(ctx context.Context, event driver.Event) bool {
	return e.source.emit(ctx, event)
}

// PeerClosed queues a missing startup peer on the loop-owned priority list.
func (e *Executor) PeerClosed(peer driver.Peer) error { return e.source.closed(peer) }

// Next drains loop-local closures first and acknowledges completed API tokens.
func (e *Executor) Next(ctx context.Context, wake time.Time) (driver.Event, error) {
	if e.deadlineDelivered {
		e.group.Cancel()
	}
	event, err := e.source.next(ctx, wake)
	if err != nil {
		return nil, fmt.Errorf("runner next: %w", err)
	}
	if _, timer := event.(driver.Timer); timer && !e.opts.CellDeadline.IsZero() && !e.opts.Timing.Now().Before(e.opts.CellDeadline) {
		e.deadlineDelivered = true
	}
	e.acknowledge(event)
	e.counts.events.Add(1)
	return event, nil
}

// Do dispatches effects without blocking the loop on its producer queue.
func (e *Executor) Do(effect driver.Effect) error {
	if send, ok := effect.(driver.Send); ok {
		return e.send(send)
	}
	token, err := effectToken(effect)
	if err != nil {
		return fmt.Errorf("runner effect: %w", err)
	}
	if token == 0 || e.tokens[token] || len(e.tokens) >= e.opts.Workers {
		return fmt.Errorf("runner dispatch: duplicate token or outstanding-call bound")
	}
	select {
	case e.jobs <- effect:
		e.tokens[token] = true
		e.counts.jobs.Add(1)
		return nil
	default:
		return fmt.Errorf("runner dispatch: full job channel")
	}
}
func effectToken(effect driver.Effect) (uint64, error) {
	switch call := effect.(type) {
	case driver.BindCall:
		return call.Token, nil
	case driver.ReconcileCall:
		return call.Token, nil
	case driver.CommitCall:
		return call.Token, nil
	default:
		return 0, fmt.Errorf("unsupported effect %T", effect)
	}
}

// Run drives the role on the caller's goroutine, using only injected time.
func (e *Executor) Run(role driver.Role) error {
	if err := driver.Run(e.group.Context, role, e, e, clock{e.opts.Timing}, e.opts.MaxEvents); err != nil {
		return fmt.Errorf("runner role: %w", err)
	}
	return nil
}

// Counters returns an atomic executor snapshot after or during shutdown.
func (e *Executor) Counters() Snapshot { return e.counts.snapshot() }

// Close interrupts all readers and RPC waiters; cmd cancels the group first.
func (e *Executor) Close() error {
	e.peersMu.Lock()
	defer e.peersMu.Unlock()
	var result error
	for _, peer := range e.peers {
		result = errors.Join(result, peer.close())
	}
	if result != nil {
		return fmt.Errorf("runner connections close: %w", result)
	}
	return nil
}

// UseRPC installs the A2 client before readers or the driver start.
func (e *Executor) UseRPC(client *RPCClient) { e.rpc = client }

func invalidBounds(o Options) bool {
	return o.Workers < 0 || o.EventQueue < 1 || o.MaxEvents < 1 || o.MaxPeers < 1
}
func missingAPI(o Options) bool {
	return o.Binder == nil || o.Getter == nil || o.Leading == nil || o.RequestTimeout <= 0
}

func (e *Executor) acknowledge(event driver.Event) {
	switch done := event.(type) {
	case driver.BindDone:
		delete(e.tokens, done.Token)
	case driver.ReconcileDone:
		delete(e.tokens, done.Token)
	case driver.CommitDone:
		delete(e.tokens, done.Token)
	}
}
