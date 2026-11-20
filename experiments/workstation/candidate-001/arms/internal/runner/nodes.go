package runner

import (
	"context"
	"fmt"
	"sync"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/driver"
)

// Node aliases the core's Kubernetes-free node representation.
type Node = agent.Node

// NodeSet collects initial callbacks, then forwards changes to the producer queue.
type NodeSet struct {
	mu       sync.Mutex
	nodes    map[int]agent.Node
	n        int
	frozen   bool
	executor *Executor
}

// NewNodeSet binds initial node collection to an executor and scalar dimension.
func NewNodeSet(n int, executor *Executor) (*NodeSet, error) {
	if n < 2 || n > agent.MaxTracked || executor == nil {
		return nil, fmt.Errorf("runner nodes: invalid count or executor")
	}
	return &NodeSet{n: n, executor: executor, nodes: make(map[int]agent.Node, n)}, nil
}

// Change retains at most n contiguous nodes before freeze, then emits changes.
func (s *NodeSet) Change(ctx context.Context, deleted bool, node agent.Node) {
	s.mu.Lock()
	if !s.frozen {
		if node.Index >= 0 && node.Index < s.n {
			if deleted {
				delete(s.nodes, node.Index)
			} else {
				s.nodes[node.Index] = node
			}
		}
		s.mu.Unlock()
		return
	}
	s.mu.Unlock()
	s.executor.Emit(ctx, driver.NodeChange{Deleted: deleted, Node: node})
}

// Freeze requires every cell index, then fixes the initial driver node set.
func (s *NodeSet) Freeze() ([]agent.Node, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.frozen || len(s.nodes) != s.n {
		return nil, fmt.Errorf("runner nodes: incomplete or already frozen node set")
	}
	nodes := make([]agent.Node, s.n)
	for i := range nodes {
		node, ok := s.nodes[i]
		if !ok {
			return nil, fmt.Errorf("runner nodes: missing index %d", i)
		}
		nodes[i] = node
	}
	s.frozen = true
	return nodes, nil
}

// SyncNodes polls the informer sync bit under the explicit LIST/startup deadline.
func (p *Process) SyncNodes(ctx context.Context, set *NodeSet, synced func() bool) error {
	syncCtx, cancel := context.WithTimeout(ctx, p.Config.APIRequestTimeout)
	defer cancel()
	// One check per 10ms, plus the final check; MaxEvents bounds even a broken clock.
	for range p.Config.MaxEvents {
		if synced() {
			nodes, err := set.Freeze()
			if err != nil {
				return fmt.Errorf("process node snapshot: %w", err)
			}
			return p.setRole(nodes)
		}
		if err := p.wait(syncCtx, 10*time.Millisecond); err != nil {
			return fmt.Errorf("process node sync: %w", err)
		}
	}
	return fmt.Errorf("process node sync: poll bound reached")
}
func (p *Process) setRole(nodes []agent.Node) error {
	role, counters, err := p.Config.NewRole(nodes)
	if err != nil {
		return fmt.Errorf("process role: %w", err)
	}
	p.Role, p.RoleCounters = role, counters
	return nil
}
func (p *Process) wait(ctx context.Context, d time.Duration) error {
	timer := p.deps.Timing.After(d)
	defer p.deps.Timing.Stop(timer)
	select {
	case <-ctx.Done():
		return fmt.Errorf("process wait: %w", ctx.Err())
	case <-timer:
		return nil
	}
}
