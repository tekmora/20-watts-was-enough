package runner

import (
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/driver"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/wire"
)

type pendingRPC struct {
	peer  driver.Peer
	reply chan wire.AdmitResult
}

// RPCClient implements multibind.AgentClient; transport losses are rejects.
// Waiting replies are bounded by Workers; retained debit routes by MaxPods.
type RPCClient struct {
	executor       *Executor
	index, maxPods int
	agents         [agent.AgentsPerCell]driver.Peer
	mu             sync.Mutex
	seq            uint64
	waiting        map[string]pendingRPC
	routes         map[string]driver.Peer
}

// NewRPCClient constructs the R37(g) A2 client before starting readers.
func NewRPCClient(executor *Executor, index, maxPods int, agents [agent.AgentsPerCell]driver.Peer) (*RPCClient, error) {
	if executor == nil || executor.opts.Workers < 1 || index < 0 || maxPods < 1 || maxPods > agent.MaxTracked {
		return nil, fmt.Errorf("runner RPC: invalid executor, index or route bound")
	}
	seen := make(map[driver.Peer]bool, agent.AgentsPerCell)
	for _, peer := range agents {
		if peer < 0 || int(peer) >= executor.opts.MaxPeers || seen[peer] {
			return nil, fmt.Errorf("runner RPC: invalid or duplicate agent peer")
		}
		seen[peer] = true
	}
	return &RPCClient{executor: executor, index: index, maxPods: maxPods, agents: agents, waiting: make(map[string]pendingRPC), routes: make(map[string]driver.Peer)}, nil
}

// Admit returns errors only for invalid input, never timeout or transport loss.
func (c *RPCClient) Admit(r agent.Reservation, now time.Time) (accepted bool, err error) {
	if err := c.validate(r, now); err != nil {
		return false, fmt.Errorf("runner RPC admit: %w", err)
	}
	peer := c.agents[r.Node%agent.AgentsPerCell]
	id, wait, err := c.register(peer, r.ID)
	if err != nil {
		return false, fmt.Errorf("runner RPC register: %w", err)
	}
	defer func() { c.finishCall(id, r.ID, accepted) }()
	env, err := wire.Encode(id, wire.Admit{Reservation: r, Now: now})
	if err != nil {
		return false, fmt.Errorf("runner RPC encode admit: %w", err)
	}
	connection := c.executor.peer(peer)
	if connection == nil {
		return c.transport()
	}
	if err := connection.send(env); err != nil {
		return c.transport()
	}
	timeout := c.executor.opts.Timing.After(c.executor.opts.RequestTimeout)
	defer c.executor.opts.Timing.Stop(timeout)
	select {
	case result := <-wait.reply:
		return result.Accepted, nil
	case <-timeout:
		c.remove(id)
		c.sendRelease(peer, r.ID, "admit_timeout", c.executor.opts.Timing.Now())
		return c.transport()
	case <-connection.done:
		return c.transport()
	case <-c.executor.group.Context.Done():
		return c.transport()
	}
}
func (c *RPCClient) validate(r agent.Reservation, now time.Time) error {
	if r.ID == "" || r.PodUID == "" || r.Owner != c.index || r.Node < 0 || r.Node >= agent.MaxTracked || !r.Deadline.After(now) {
		return fmt.Errorf("invalid reservation identity, node, owner or deadline")
	}
	if err := r.Req.ValidatePod(); err != nil {
		return fmt.Errorf("reservation resources: %w", err)
	}
	return nil
}
func (c *RPCClient) register(peer driver.Peer, reservationID string) (string, pendingRPC, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.waiting) >= c.executor.opts.Workers || c.seq == ^uint64(0) {
		return "", pendingRPC{}, fmt.Errorf("waiting-call or sequence bound reached")
	}
	if _, exists := c.routes[reservationID]; exists || len(c.routes) >= c.maxPods {
		return "", pendingRPC{}, fmt.Errorf("duplicate reservation or route bound reached")
	}
	c.routes[reservationID] = peer
	c.seq++
	id := fmt.Sprintf("rpc/%d/%d", c.index, c.seq)
	wait := pendingRPC{peer: peer, reply: make(chan wire.AdmitResult, 1)}
	c.waiting[id] = wait
	return id, wait, nil
}
func (c *RPCClient) remove(id string) {
	c.mu.Lock()
	delete(c.waiting, id)
	c.mu.Unlock()
}
func (c *RPCClient) forget(id string) {
	c.mu.Lock()
	delete(c.routes, id)
	c.mu.Unlock()
}
func (c *RPCClient) transport() (bool, error) {
	c.executor.counts.admitTransport.Add(1)
	return false, nil
}
func (c *RPCClient) reply(peer driver.Peer, env wire.Envelope) {
	c.mu.Lock()
	defer c.mu.Unlock()
	wait, ok := c.waiting[env.ID]
	msg, err := wire.Decode(env)
	result, typed := msg.(wire.AdmitResult)
	if !ok || peer != wait.peer || err != nil || !typed || !strings.HasPrefix(env.ID, "rpc/") {
		c.executor.counts.rpcStale.Add(1)
		return
	}
	select {
	case wait.reply <- result:
		delete(c.waiting, env.ID)
	default:
		c.executor.counts.rpcStale.Add(1)
	}
}

// Release sends one frame without waiting for an acknowledgement.
func (c *RPCClient) Release(id, reason string, now time.Time) {
	c.mu.Lock()
	peer, ok := c.routes[id]
	delete(c.routes, id)
	c.mu.Unlock()
	if !ok {
		c.executor.counts.releaseUndeliverable.Add(1)
		return
	}
	c.sendRelease(peer, id, reason, now)
}
func (c *RPCClient) sendRelease(peer driver.Peer, id, reason string, now time.Time) {
	env, err := wire.Encode(id, wire.Release{ID: id, Reason: reason, Now: now})
	if err != nil {
		c.executor.counts.releaseUndeliverable.Add(1)
		return
	}
	connection := c.executor.peer(peer)
	if connection == nil {
		c.executor.counts.releaseUndeliverable.Add(1)
		return
	}
	if err := connection.send(env); err != nil {
		c.executor.counts.releaseUndeliverable.Add(1)
	}
}

func (c *RPCClient) finishCall(id, reservationID string, accepted bool) {
	c.remove(id)
	if !accepted {
		c.forget(reservationID)
	}
}
