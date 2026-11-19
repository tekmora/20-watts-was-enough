// Package weights implements replica-local A3/A3f placement weights. See
// experiments/candidates/001-adaptive-topology.md, Cluster-placement track, Arms.
// This is NO_RESULT development code; it supplies no scientific evidence.
package weights

import (
	"fmt"
	"math"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/sample"
)

const maxWindows = 1 << 20

// Params uses seconds for WindowS and WarmupS; all other fields are fractions.
type Params struct{ Eta, Rho, WindowS, W0, ThetaW, WarmupS float64 }

// Validate rejects non-finite values as well as out-of-contract bounds.
func (p Params) Validate() error {
	for _, field := range []struct {
		name  string
		value float64
	}{{"eta", p.Eta}, {"rho", p.Rho}, {"theta_w", p.ThetaW}} {
		if err := unitFraction(field.name, field.value); err != nil {
			return fmt.Errorf("weights params: %w", err)
		}
	}
	if !finite(p.WindowS) || p.WindowS <= 0 {
		return fmt.Errorf("weights params: window_s must be finite and positive")
	}
	if !finite(p.W0) || p.W0 <= 0 || p.W0 > 1 {
		return fmt.Errorf("weights params: initial_w must be finite and in (0, 1]")
	}
	if !finite(p.WarmupS) || p.WarmupS < 0 {
		return fmt.Errorf("weights params: warmup_s must be finite and nonnegative")
	}
	return nil
}

func finite(value float64) bool { return !math.IsNaN(value) && !math.IsInf(value, 0) }

func unitFraction(name string, value float64) error {
	if !finite(value) || value <= 0 || value >= 1 {
		return fmt.Errorf("%s must be finite and in (0, 1)", name)
	}
	return nil
}

// Table belongs to one replica. Times are nondecreasing seconds since cell start
// (t=0). It is not safe for concurrent use without external serialization.
type Table struct {
	params   Params
	tree     *sample.Fenwick
	accepted []bool
	freeze   bool
	last     float64
	windows  uint64
}

// New initializes A3, or A3f when freezeAfterWarmup is true.
func New(n int, params Params, freezeAfterWarmup bool) (*Table, error) {
	if err := params.Validate(); err != nil {
		return nil, fmt.Errorf("new weights: %w", err)
	}
	if n < 1 || n > sample.MaxNodes {
		return nil, fmt.Errorf("new weights: node count outside [1, %d]", sample.MaxNodes)
	}
	initial := make([]float64, n)
	for i := range initial {
		initial[i] = params.W0
	}
	tree, err := sample.NewFenwick(initial)
	if err != nil {
		return nil, fmt.Errorf("new weights tree: %w", err)
	}
	return &Table{params: params, tree: tree, accepted: make([]bool, n), freeze: freezeAfterWarmup}, nil
}

// Accept records only an accepted Binding. Boundaries at t run before this
// placement, so a placement at a boundary belongs to the new window.
func (t *Table) Accept(node int, seconds float64) error {
	if _, err := t.tree.Weight(node); err != nil {
		return fmt.Errorf("weights accept: %w", err)
	}
	if err := t.Advance(seconds); err != nil {
		return fmt.Errorf("weights accept time: %w", err)
	}
	if t.Frozen() {
		return nil
	}
	w, err := t.tree.Weight(node)
	if err != nil {
		return fmt.Errorf("weights accept after advance: %w", err)
	}
	if err := t.tree.Set(node, w+t.params.Eta*(1-w)); err != nil {
		return fmt.Errorf("weights reinforce node %d: %w", node, err)
	}
	t.accepted[node] = true
	return nil
}

// Advance applies every elapsed boundary, with at most 2^20 boundaries per
// call. A3f processes only boundaries strictly before WarmupS. Invalid time or
// excessive work is rejected before changing any weights or the time cursor.
func (t *Table) Advance(seconds float64) error {
	if !finite(seconds) || seconds < t.last {
		return fmt.Errorf("weights advance: time must be finite and nondecreasing")
	}
	end := boundaryCount(seconds, t.params.WindowS, true)
	if t.freeze && seconds >= t.params.WarmupS {
		end = boundaryCount(t.params.WarmupS, t.params.WindowS, false)
	}
	count := end - float64(t.windows)
	if !finite(count) || count > maxWindows {
		return fmt.Errorf("weights advance: elapsed boundary count exceeds %d", maxWindows)
	}
	for range int(math.Max(0, count)) {
		if err := t.boundary(); err != nil {
			return fmt.Errorf("weights advance boundary %d: %w", t.windows+1, err)
		}
		t.windows++
	}
	t.last = seconds
	return nil
}

// Boundaries are integer multiples of WindowS, not repeated floating additions.
// Check the candidate against its timestamp to correct division rounding at a
// boundary (for example 3*0.1); two corrections bound this work independently
// of elapsed time. Non-finite counts are rejected by Advance before mutation.
func boundaryCount(seconds, window float64, inclusive bool) float64 {
	count := math.Floor(seconds / window)
	if !finite(count) {
		return count
	}
	elapsed := func(k float64) bool {
		if inclusive {
			return k*window <= seconds
		}
		return k*window < seconds
	}
	for range 2 {
		if count > 0 && !elapsed(count) {
			count--
			continue
		}
		if elapsed(count + 1) {
			count++
			continue
		}
		break
	}
	return count
}

func (t *Table) boundary() error {
	for node, accepted := range t.accepted {
		if !accepted {
			w, err := t.tree.Weight(node)
			if err != nil {
				return fmt.Errorf("weights decay read node %d: %w", node, err)
			}
			if err := t.tree.Set(node, (1-t.params.Rho)*w); err != nil {
				return fmt.Errorf("weights decay node %d: %w", node, err)
			}
		}
		t.accepted[node] = false
	}
	return nil
}

// Frozen reports whether the A3f warm-up cutoff has been reached.
func (t *Table) Frozen() bool { return t.freeze && t.last >= t.params.WarmupS }

// Weight reads a node weight without advancing the table clock.
func (t *Table) Weight(node int) (float64, error) {
	w, err := t.tree.Weight(node)
	if err != nil {
		return 0, fmt.Errorf("weights read: %w", err)
	}
	return w, nil
}

// Sample reads the current (possibly frozen) distribution without replacement.
func (t *Table) Sample(rng sample.UniformSource, d int) ([]int, error) {
	nodes, err := sample.Weighted(rng, t.tree, d)
	if err != nil {
		return nil, fmt.Errorf("weights sample: %w", err)
	}
	return nodes, nil
}

// Edges returns sorted node indices with w >= thetaW for overlay descriptors.
// Thresholding never changes sampling weights or imposes a weight floor.
func (t *Table) Edges(thetaW float64) ([]int, error) {
	if !finite(thetaW) || thetaW <= 0 || thetaW >= 1 {
		return nil, fmt.Errorf("weights edges: threshold must be finite and in (0, 1)")
	}
	edges := make([]int, 0, t.tree.Len())
	for node := range t.tree.Len() {
		w, err := t.Weight(node)
		if err != nil {
			return nil, fmt.Errorf("weights edges node %d: %w", node, err)
		}
		if w >= thetaW {
			edges = append(edges, node)
		}
	}
	return edges, nil
}
