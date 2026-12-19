package runner

import (
	"fmt"
	"math"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/driver"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/gate"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/stream"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/wire"
)

// Contextual reports whether the selected arm is an A4 variant.
func (c Config) Contextual() bool { return c.Kind >= driver.ArmA4 && c.Kind <= driver.ArmA4NoGate }

// AgentPeers fixes positional agent indices, matching R37(a) and R37(g).
func (c Config) AgentPeers() [agent.AgentsPerCell]driver.Peer {
	return [agent.AgentsPerCell]driver.Peer{0, 1, 2, 3}
}

// AggregatorPeer reserves an identity outside every accepted agent connection.
func (c Config) AggregatorPeer() driver.Peer {
	if c.Command == AgentCommand {
		return driver.Peer(c.PeerLimit() - 1)
	}
	return agent.AgentsPerCell
}

// PeerLimit bounds the lifetime connection namespace, including absent peers.
func (c Config) PeerLimit() int {
	switch c.Command {
	case ReplicaCommand:
		return agent.AgentsPerCell + 1
	case AgentCommand:
		return wire.MaxConnections + 1
	default:
		return 2 * wire.MaxConnections
	}
}

// seed32 returns the seed as the uint32 that stream labels take, refusing a seed above math.MaxUint32.
func seed32(seed uint64) (uint32, error) {
	if seed > math.MaxUint32 {
		return 0, fmt.Errorf("seed %d exceeds uint32", seed)
	}
	return uint32(seed), nil
}

// ReplicaConfig builds the driver config from a verified, dense frozen node set.
func (c Config) ReplicaConfig(nodes []agent.Node) (driver.ReplicaConfig, error) {
	canonical, err := stream.ArmCanonicalID(c.TraceID, c.Scenario, c.Index)
	if err != nil {
		return driver.ReplicaConfig{}, fmt.Errorf("replica stream identity: %w", err)
	}
	scope := "probe"
	if c.Kind == driver.ArmA2 || c.Contextual() {
		scope = "shard"
	}
	seed, err := seed32(c.Seed)
	if err != nil {
		return driver.ReplicaConfig{}, fmt.Errorf("replica stream label: %w", err)
	}
	label, err := stream.Label(seed, c.Phase, scope, canonical)
	if err != nil {
		return driver.ReplicaConfig{}, fmt.Errorf("replica stream label: %w", err)
	}
	names := make([]string, len(nodes))
	for i := range names {
		names[i] = fmt.Sprintf("c001-node-%d", i)
	}
	cfg := driver.ReplicaConfig{Arm: c.Kind, Index: c.Index, Replicas: c.Replicas, Nodes: nodes, NodeNames: names, AgentPeers: c.AgentPeers(), Random: stream.New(label), Weights: c.Weights, Cp: c.Cp, Np: c.Np, Classes: c.Classes, Epoch: c.Epoch, MaxPods: c.MaxPods, MaxCalls: c.Workers, RehashLogMax: c.RehashLogMax, CellStart: c.CellStart, CellDeadline: c.CellDeadline}
	if c.Contextual() {
		cfg.Aggregator = c.AggregatorPeer()
	}
	return cfg, nil
}

// AgentConfig selects the synced nodes owned by this agent and A4 settings.
func (c Config) AgentConfig(nodes []agent.Node) driver.AgentConfig {
	owned := make([]agent.Node, 0, len(nodes)/agent.AgentsPerCell+1)
	for _, node := range nodes {
		if node.Index%agent.AgentsPerCell == c.Index {
			owned = append(owned, node)
		}
	}
	cfg := driver.AgentConfig{Index: c.Index, Nodes: owned, Replicas: c.Replicas, CellStart: c.CellStart, CellDeadline: c.CellDeadline}
	if c.Contextual() {
		cfg.A4 = &driver.AgentA4{Classes: c.Classes, Variant: gate.Variant(c.Arm), Aggregator: c.AggregatorPeer(), Epoch: c.Epoch}
	}
	return cfg
}

// NewRole constructs the command's serialized driver and its counters reader.
func (c Config) NewRole(nodes []agent.Node) (driver.Role, func() any, error) {
	switch c.Command {
	case ReplicaCommand:
		cfg, err := c.ReplicaConfig(nodes)
		if err != nil {
			return nil, nil, fmt.Errorf("replica configure: %w", err)
		}
		role, err := driver.NewReplica(cfg)
		if err != nil {
			return nil, nil, fmt.Errorf("replica construct: %w", err)
		}
		return role, func() any { return role.Counters() }, nil
	case AgentCommand:
		role, err := driver.NewAgent(c.AgentConfig(nodes))
		if err != nil {
			return nil, nil, fmt.Errorf("agent construct: %w", err)
		}
		return role, func() any { return role.Counters() }, nil
	case AggregatorCommand:
		role, err := driver.NewAggregator(driver.AggregatorConfig{Classes: c.Classes, CellStart: c.CellStart, CellDeadline: c.CellDeadline})
		if err != nil {
			return nil, nil, fmt.Errorf("aggregator construct: %w", err)
		}
		return role, func() any { return role.Counters() }, nil
	default:
		return nil, nil, fmt.Errorf("unknown command")
	}
}
func (c Config) preflight() error {
	nodes := make([]agent.Node, c.Nodes)
	for i := range nodes {
		nodes[i] = agent.Node{Index: i, Allocatable: res.Resources{CPUm: 1, MemMi: 1, Slots: 1}}
	}
	if _, _, err := c.NewRole(nodes); err != nil {
		return fmt.Errorf("role preflight: %w", err)
	}
	return nil
}
