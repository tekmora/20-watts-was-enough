// Package twolevel implements candidate-001 A2 selection. See
// experiments/candidates/001-adaptive-topology.md, Cluster-placement track, Arms.
// This is NO_RESULT development code; it supplies no scientific evidence.
package twolevel

import (
	"fmt"
	"math"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/sample"
)

const ShardSize = 100

// View is one replica's snapshot; indices are stable for the cell lifetime.
type View interface {
	Len() int
	Allocatable(int) res.Resources
	Allocated(int) res.Resources
}

// Shard describes a consecutive half-open interval of node indices.
type Shard struct{ Start, End int }

// Shards rejects incomplete blocks and bounds traversal by sample.MaxNodes.
func Shards(n int) ([]Shard, error) {
	if n < ShardSize || n > sample.MaxNodes || n%ShardSize != 0 {
		return nil, fmt.Errorf("twolevel shards: require complete 100-node blocks, at most %d nodes", sample.MaxNodes)
	}
	shards := make([]Shard, n/ShardSize)
	for i := range shards {
		shards[i] = Shard{Start: i * ShardSize, End: (i + 1) * ShardSize}
	}
	return shards, nil
}

func fraction(v float64) bool { return !math.IsNaN(v) && !math.IsInf(v, 0) && v > 0 && v <= 1 }

// Sample selects shards, then feasible nodes without replacement (R8).
// rng is the caller-owned shard stream; no labels or seeds are built here.
func Sample(rng sample.BoundedSource, view View, pod res.Resources, cp, np float64) ([]int, error) {
	if rng == nil || view == nil || !fraction(cp) || !fraction(np) {
		return nil, fmt.Errorf("twolevel sample: missing source/view or invalid fractions")
	}
	if err := pod.ValidatePod(); err != nil {
		return nil, fmt.Errorf("twolevel sample pod: %w", err)
	}
	shards, err := Shards(view.Len())
	if err != nil {
		return nil, fmt.Errorf("twolevel sample: %w", err)
	}
	chosen, err := sample.Uniform(rng, len(shards), max(1, int(math.Floor(cp*float64(len(shards))))))
	if err != nil {
		return nil, fmt.Errorf("twolevel sample shards: %w", err)
	}
	result := make([]int, 0)
	for _, i := range chosen {
		nodes, err := sampleShard(rng, view, pod, shards[i], np)
		if err != nil {
			return nil, fmt.Errorf("twolevel sample shard %d: %w", i, err)
		}
		result = append(result, nodes...)
	}
	return result, nil
}

func feasible(view View, pod res.Resources, node int) (bool, error) {
	alloc, used := view.Allocatable(node), view.Allocated(node)
	if err := alloc.Validate(); err != nil {
		return false, fmt.Errorf("twolevel node %d allocatable: %w", node, err)
	}
	if err := used.Validate(); err != nil {
		return false, fmt.Errorf("twolevel node %d allocated: %w", node, err)
	}
	if !used.Fits(alloc) {
		return false, nil
	}
	residual, err := alloc.Sub(used)
	if err != nil {
		return false, fmt.Errorf("twolevel node %d residual: %w", node, err)
	}
	return pod.Fits(residual), nil
}

func sampleShard(rng sample.BoundedSource, view View, pod res.Resources, s Shard, np float64) ([]int, error) {
	eligible := make([]int, 0, ShardSize)
	// The walk is exactly the shard size (100), independent of feasibility.
	for node := s.Start; node < s.End; node++ {
		fits, err := feasible(view, pod, node)
		if err != nil {
			return nil, fmt.Errorf("twolevel shard eligibility: %w", err)
		}
		if fits {
			eligible = append(eligible, node)
		}
	}
	count := min(len(eligible), max(1, int(math.Floor(np*float64(s.End-s.Start)))))
	if count == 0 {
		return []int{}, nil
	}
	indices, err := sample.Uniform(rng, len(eligible), count)
	if err != nil {
		return nil, fmt.Errorf("twolevel shard nodes: %w", err)
	}
	nodes := make([]int, count)
	for i, j := range indices {
		nodes[i] = eligible[j]
	}
	return nodes, nil
}
