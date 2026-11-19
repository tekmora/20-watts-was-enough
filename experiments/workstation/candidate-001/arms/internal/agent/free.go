package agent

import (
	"fmt"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/sample"
)

// FreeByShard returns R17 residual sums indexed by global node-index blocks.
// Empty blocks are retained; only this agent's nodes contribute. The caller
// pumps cell expiry before taking a report. Overflow refuses the whole report.
func (a *Agent) FreeByShard(shardSize int) ([]res.Resources, error) {
	if shardSize < 1 || shardSize > sample.MaxNodes {
		return nil, fmt.Errorf("agent free by shard: invalid shard size %d", shardSize)
	}
	if len(a.order) == 0 {
		return []res.Resources{}, nil
	}
	free := make([]res.Resources, a.order[len(a.order)-1]/shardSize+1)
	// order is bounded by sample.MaxNodes at construction.
	for _, node := range a.order {
		left, err := a.Residual(node)
		if err != nil {
			return nil, fmt.Errorf("agent free by shard node %d: %w", node, err)
		}
		shard := node / shardSize
		free[shard], err = free[shard].Add(left)
		if err != nil {
			return nil, fmt.Errorf("agent free by shard %d: %w", shard, err)
		}
	}
	return free, nil
}
