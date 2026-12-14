// Package sample implements node sampling without feasibility filtering. See
// experiments/candidates/001-adaptive-topology.md, Cluster-placement track, Arms.
// This is NO_RESULT development code; it supplies no scientific evidence.
package sample

import "fmt"

// MaxNodes bounds storage and every node traversal.
const MaxNodes = 1 << 20

// BoundedSource supplies unbiased bounded draws.
type BoundedSource interface{ Bounded(uint64) (uint64, error) }

// UniformSource supplies uniform draws in [0, 1).
type UniformSource interface{ Uniform() float64 }

func dimensions(n, d int) error {
	if n < 1 || n > MaxNodes || d < 1 || d > n {
		return fmt.Errorf("sample dimensions: require 1 <= d <= n <= %d", MaxNodes)
	}
	return nil
}

// Uniform uses sparse partial Fisher-Yates, consuming exactly d bounded draws.
func Uniform(rng BoundedSource, n, d int) ([]int, error) {
	if rng == nil {
		return nil, fmt.Errorf("uniform sample: nil source")
	}
	if err := dimensions(n, d); err != nil {
		return nil, fmt.Errorf("uniform sample: %w", err)
	}
	result := make([]int, 0, d)
	swaps := make(map[int]int, d)
	at := func(index int) int {
		if value, ok := swaps[index]; ok {
			return value
		}
		return index
	}
	for i := range d {
		bound := uint64(n - i) //#nosec G115 -- dimensions gives 1 <= d <= n and i < d, so n-i >= 1
		draw, err := rng.Bounded(bound)
		if err != nil {
			return nil, fmt.Errorf("uniform sample draw %d: %w", i, err)
		}
		if draw >= bound {
			return nil, fmt.Errorf("uniform sample draw %d: source exceeded bound", i)
		}
		j := i + int(draw) //#nosec G115 -- draw < bound = n-i <= MaxNodes is checked just above
		result = append(result, at(j))
		swaps[j] = at(i)
		delete(swaps, i)
	}
	return result, nil
}

// Weighted draws d distinct positive-weight entries, restoring the tree even on
// failure. The replica must exclusively own the tree for the entire operation.
func Weighted(rng UniformSource, tree *Fenwick, d int) (result []int, err error) {
	if rng == nil || tree == nil {
		return nil, fmt.Errorf("weighted sample: nil source or tree")
	}
	if err := dimensions(tree.Len(), d); err != nil {
		return nil, fmt.Errorf("weighted sample: %w", err)
	}
	result = make([]int, 0, d)
	saved := make([]float64, 0, d)
	defer func() {
		for i, node := range result {
			// These values were validated before removal; restoration cannot fail.
			if restoreErr := tree.Set(node, saved[i]); restoreErr != nil {
				err = fmt.Errorf("weighted sample restore node %d: %w", node, restoreErr)
			}
		}
		if err != nil {
			result = nil
		}
	}()
	for i := range d {
		node, findErr := tree.Find(rng.Uniform())
		if findErr != nil {
			return result, fmt.Errorf("weighted sample draw %d: %w", i, findErr)
		}
		saved = append(saved, tree.values[node])
		result = append(result, node)
		if setErr := tree.Set(node, 0); setErr != nil {
			return result, fmt.Errorf("weighted sample remove node %d: %w", node, setErr)
		}
	}
	return result, nil
}
