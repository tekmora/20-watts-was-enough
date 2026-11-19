package sample

import (
	"fmt"
	"math"
	"math/bits"
)

// Fenwick stores nonnegative finite weights with logarithmic prefix search.
// Its zero value is empty. Copying a populated tree aliases its storage.
type Fenwick struct{ values, sums []float64 }

// NewFenwick copies weights and rejects invalid dimensions, values or totals.
func NewFenwick(weights []float64) (*Fenwick, error) {
	if err := dimensions(len(weights), 1); err != nil {
		return nil, fmt.Errorf("new Fenwick: %w", err)
	}
	tree := &Fenwick{values: make([]float64, len(weights)), sums: make([]float64, len(weights)+1)}
	for i, weight := range weights {
		if err := tree.Set(i, weight); err != nil {
			return nil, fmt.Errorf("new Fenwick weight %d: %w", i, err)
		}
	}
	return tree, nil
}

// Len returns the number of nodes, including zero-weight nodes.
func (f *Fenwick) Len() int { return len(f.values) }

// Weight reads a node's current sampling weight.
func (f *Fenwick) Weight(index int) (float64, error) {
	if index < 0 || index >= f.Len() {
		return 0, fmt.Errorf("Fenwick weight: index %d outside [0, %d)", index, f.Len())
	}
	return f.values[index], nil
}

// Set updates one weight, rejecting overflow without changing the tree.
func (f *Fenwick) Set(index int, weight float64) error {
	if index < 0 || index >= f.Len() {
		return fmt.Errorf("Fenwick set: index %d outside [0, %d)", index, f.Len())
	}
	if math.IsNaN(weight) || math.IsInf(weight, 0) || weight < 0 {
		return fmt.Errorf("Fenwick set: weight must be finite and nonnegative")
	}
	old := f.values[index]
	f.update(index, weight)
	if math.IsInf(f.Total(), 0) {
		f.update(index, old)
		return fmt.Errorf("Fenwick set: total weight overflow")
	}
	return nil
}

func (f *Fenwick) update(index int, weight float64) {
	f.values[index] = weight
	// Rebuild each affected block from its children rather than subtracting
	// deltas: removing/restoring weights cannot leave cancellation residue.
	for step, i := 0, index+1; step < 21 && i <= f.Len(); step, i = step+1, i+(i&-i) {
		sum := f.values[i-1]
		start := i - (i & -i)
		for count, j := 0, i-1; count < 20 && j > start; count, j = count+1, j-(j&-j) {
			sum += f.sums[j]
		}
		f.sums[i] = sum
	}
}

// Total returns the sum of all weights; an empty tree has total zero.
func (f *Fenwick) Total() float64 {
	var total float64
	for step, i := 0, f.Len(); step < 21 && i > 0; step, i = step+1, i-(i&-i) {
		total += f.sums[i]
	}
	return total
}

// Find returns the smallest index with prefix sum > u*Total, for 0 <= u < 1.
// Zero total and invalid uniforms are errors; zero-weight nodes are skipped.
func (f *Fenwick) Find(u float64) (int, error) {
	if math.IsNaN(u) || u < 0 || u >= 1 {
		return 0, fmt.Errorf("Fenwick find: uniform must be in [0, 1)")
	}
	total := f.Total()
	if total == 0 {
		return 0, fmt.Errorf("Fenwick find: total weight is zero")
	}
	target := math.Min(u*total, math.Nextafter(total, 0))
	index := 0
	for bit := 1 << (bits.Len(uint(f.Len())) - 1); bit > 0; bit >>= 1 {
		next := index + bit
		if next <= f.Len() && f.sums[next] <= target {
			target -= f.sums[next]
			index = next
		}
	}
	if index >= f.Len() || f.values[index] == 0 {
		return 0, fmt.Errorf("Fenwick find: prefix rounding exceeded positive support")
	}
	return index, nil
}
