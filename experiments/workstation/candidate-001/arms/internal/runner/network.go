package runner

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/driver"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/wire"
)

// Listen binds before any outgoing dial and starts one bounded accept task.
func (p *Process) Listen(label, address string, channel wire.Channel, base driver.Peer) error {
	if len(p.listeners) >= 2 || p.listeners[label] != nil || p.Executor == nil || p.deps.Listen == nil {
		return fmt.Errorf("process listener: invalid state or listener bound")
	}
	listener, err := p.deps.Listen(address, wire.MaxConnections, wire.IODeadline, p.Config.IdleTimeout)
	if err != nil {
		return fmt.Errorf("process listener %s: %w", label, err)
	}
	p.listeners[label] = listener
	return p.Group.Start("accept/"+label, func(ctx context.Context) error { return p.accept(ctx, listener, channel, base) })
}
func (p *Process) accept(ctx context.Context, listener *wire.Listener, channel wire.Channel, base driver.Peer) error {
	for i := 0; i < wire.MaxConnections; i++ {
		conn, err := listener.Accept(channel)
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return fmt.Errorf("process accept: %w", err)
		}
		if err := p.Executor.AddPeer(base+driver.Peer(i), conn); err != nil {
			return fmt.Errorf("process accepted reader: %w", errors.Join(err, conn.Close()))
		}
	}
	return nil
}

type target struct {
	label, address string
	channel        wire.Channel
	peer           driver.Peer
	connected      bool
}

func (p *Process) targets() []target {
	var targets []target
	if p.Config.Command == ReplicaCommand {
		for i, address := range p.Config.Agents {
			targets = append(targets, target{label: fmt.Sprintf("%s/%d", wire.ReplicaAgent, i), address: address, channel: wire.ReplicaAgent, peer: driver.Peer(i)})
		}
	}
	if p.Config.Contextual() && p.Config.Command != AggregatorCommand {
		channel := wire.ReplicaAggregator
		if p.Config.Command == AgentCommand {
			channel = wire.AgentAggregator
		}
		targets = append(targets, target{label: string(channel), address: p.Config.Aggregator, channel: channel, peer: p.Config.AggregatorPeer()})
	}
	return targets
}
func (p *Process) connect() error {
	targets := p.targets()
	if len(targets) > 0 && p.deps.Dial == nil {
		return fmt.Errorf("process dial seam missing")
	}
	ctx := p.Group.Context
	// The cell start is the retry deadline; MaxEvents is an independent scalar cap.
	for range p.Config.MaxEvents {
		if !p.deps.Timing.Now().Before(p.Config.CellStart) {
			return p.missing(targets)
		}
		for i := range targets {
			if err := p.dial(&targets[i]); err != nil {
				return fmt.Errorf("process startup dial: %w", err)
			}
		}
		d := min(100*time.Millisecond, p.Config.CellStart.Sub(p.deps.Timing.Now()))
		if err := p.wait(ctx, d); err != nil {
			return fmt.Errorf("process startup: %w", err)
		}
	}
	return fmt.Errorf("process startup: retry bound reached")
}
func (p *Process) dial(t *target) error {
	if t.connected || !p.deps.Timing.Now().Before(p.Config.CellStart) {
		return nil
	}
	ctx, cancel := context.WithDeadline(p.Group.Context, p.Config.CellStart)
	defer cancel()
	conn, err := p.deps.Dial(ctx, t.address, t.channel, wire.IODeadline, p.Config.IdleTimeout)
	if err != nil {
		return nil
	} // Startup transport refusal retries until CellStart.
	if err := p.Executor.AddPeer(t.peer, conn); err != nil {
		return fmt.Errorf("attach dialed peer: %w", errors.Join(err, conn.Close()))
	}
	t.connected = true
	p.dialed[t.label] = t.peer
	return nil
}
func (p *Process) missing(targets []target) error {
	p.start.PeersClosedAtStart = p.Executor.closedPeersAtStart()
	for _, t := range targets {
		if !t.connected {
			p.start.PeersClosedAtStart++
			if err := p.Executor.PeerClosed(t.peer); err != nil {
				return fmt.Errorf("process missing peer: %w", err)
			}
		}
	}
	return nil
}
