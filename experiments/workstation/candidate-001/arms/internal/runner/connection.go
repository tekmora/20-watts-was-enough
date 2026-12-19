package runner

import (
	"context"
	"fmt"
	"strings"
	"sync"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/driver"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/wire"
)

type connection struct {
	conn     *wire.Conn
	writer   sync.Mutex // Shared by Sink.Send and every A2 RPC on this connection.
	once     sync.Once
	done     chan struct{}
	closeErr error
}

func (c *connection) send(env wire.Envelope) error {
	c.writer.Lock()
	defer c.writer.Unlock()
	if err := c.conn.Send(env); err != nil {
		return fmt.Errorf("runner peer send: %w", err)
	}
	return nil
}
func (c *connection) close() error {
	c.once.Do(func() { close(c.done); c.closeErr = c.conn.Close() })
	if c.closeErr != nil {
		return fmt.Errorf("runner peer close: %w", c.closeErr)
	}
	return nil
}

// AddPeer admits one lifetime connection and its single joined reader.
func (e *Executor) AddPeer(peer driver.Peer, conn *wire.Conn) error {
	if conn == nil || peer < 0 || int(peer) >= e.opts.MaxPeers {
		return fmt.Errorf("runner add peer: invalid connection or identity")
	}
	c := &connection{conn: conn, done: make(chan struct{})}
	e.peersMu.Lock()
	if e.peers[peer] != nil || len(e.peers) >= e.opts.MaxPeers {
		e.peersMu.Unlock()
		return fmt.Errorf("runner add peer: duplicate identity or peer bound")
	}
	e.peers[peer] = c
	e.peersMu.Unlock()
	if err := e.group.Start(fmt.Sprintf("reader/%d", peer), func(ctx context.Context) error { return e.read(ctx, peer, c) }); err != nil {
		return fmt.Errorf("runner add reader: %w", err)
	}
	return nil
}
func (e *Executor) peer(peer driver.Peer) *connection {
	e.peersMu.Lock()
	defer e.peersMu.Unlock()
	return e.peers[peer]
}
func (e *Executor) send(effect driver.Send) error {
	if e.rpc != nil && effect.Envelope.Type == "release" {
		msg, err := wire.Decode(effect.Envelope)
		if err != nil {
			return fmt.Errorf("runner release decode: %w", err)
		}
		if release, ok := msg.(wire.Release); ok {
			e.rpc.forget(release.ID)
		}
	}
	c := e.peer(effect.Peer)
	if c != nil {
		if err := c.send(effect.Envelope); err == nil {
			return nil
		}
		if err := c.close(); err != nil {
			e.group.Fail(err)
		}
	}
	// Only the loop mutates this list. Reader failures use the producer queue.
	if err := e.source.closed(effect.Peer); err != nil {
		return fmt.Errorf("runner send closure: %w", err)
	}
	return nil
}
func (e *Executor) read(ctx context.Context, peer driver.Peer, c *connection) error {
	for range e.opts.MaxEvents {
		env, err := c.conn.Recv()
		if err != nil {
			if closeErr := c.close(); closeErr != nil && ctx.Err() == nil {
				return fmt.Errorf("runner reader close: %w", closeErr)
			}
			e.Emit(ctx, driver.PeerClosed{Peer: peer})
			return nil
		}
		if strings.HasPrefix(env.ID, "rpc/") && e.rpc != nil {
			e.rpc.reply(peer, env)
			continue
		}
		if !e.Emit(ctx, driver.Frame{Peer: peer, Envelope: env}) {
			return nil
		}
	}
	return fmt.Errorf("runner reader: frame bound reached")
}

// WireCounters returns independent snapshots of dialed connections by peer.
// cmd excludes accepted connections, which are already counted by listeners.
func (e *Executor) WireCounters(peers map[string]driver.Peer) map[string]wire.Snapshot {
	snapshots := make(map[string]wire.Snapshot, len(peers))
	for label, id := range peers {
		if peer := e.peer(id); peer != nil {
			snapshots[label] = peer.conn.Counters()
		}
	}
	return snapshots
}

func (e *Executor) closedPeersAtStart() uint64 {
	e.peersMu.Lock()
	defer e.peersMu.Unlock()
	var closed uint64
	for _, peer := range e.peers {
		select {
		case <-peer.done:
			closed++
		default:
		}
	}
	return closed
}
