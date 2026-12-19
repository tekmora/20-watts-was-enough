// Package res implements candidate-001 joint resources. See
// experiments/candidates/001-adaptive-topology.md, Cluster-placement track, Arms.
// A4 also follows experiments/candidates/013-deficit-capability-routing.md,
// State and units.
// This is NO_RESULT development code; it supplies no scientific evidence.
package res

import (
	"fmt"
	"math"
)

// Resources uses millicores, mebibytes and pod slots, respectively.
type Resources struct{ CPUm, MemMi, Slots int64 }

// Validate rejects negative capacities or consumption.
func (r Resources) Validate() error {
	if r.CPUm < 0 || r.MemMi < 0 || r.Slots < 0 {
		return fmt.Errorf("resources validate: negative resource")
	}
	return nil
}

// ValidatePod enforces declared requests: CPUm > 0, MemMi > 0, Slots == 1.
func (r Resources) ValidatePod() error {
	if r.CPUm <= 0 || r.MemMi <= 0 || r.Slots != 1 {
		return fmt.Errorf("resources pod: require positive cpu_m, memory_Mi and exactly one slot")
	}
	return nil
}

// Add rejects invalid inputs and int64 overflow without producing a partial sum.
func (r Resources) Add(s Resources) (Resources, error) {
	if err := r.Validate(); err != nil {
		return Resources{}, fmt.Errorf("resources add left: %w", err)
	}
	if err := s.Validate(); err != nil {
		return Resources{}, fmt.Errorf("resources add right: %w", err)
	}
	if r.CPUm > math.MaxInt64-s.CPUm || r.MemMi > math.MaxInt64-s.MemMi || r.Slots > math.MaxInt64-s.Slots {
		return Resources{}, fmt.Errorf("resources add: int64 overflow")
	}
	return Resources{CPUm: r.CPUm + s.CPUm, MemMi: r.MemMi + s.MemMi, Slots: r.Slots + s.Slots}, nil
}

// Fits requires joint feasibility and rejects negative inputs.
func (r Resources) Fits(residual Resources) bool {
	return r.CPUm >= 0 && r.MemMi >= 0 && r.Slots >= 0 && r.CPUm <= residual.CPUm && r.MemMi <= residual.MemMi && r.Slots <= residual.Slots
}

// Sub rejects underflow, negative inputs and overdraw.
func (r Resources) Sub(s Resources) (Resources, error) {
	if !s.Fits(r) {
		return Resources{}, fmt.Errorf("resources sub: invalid or insufficient resources")
	}
	return Resources{CPUm: r.CPUm - s.CPUm, MemMi: r.MemMi - s.MemMi, Slots: r.Slots - s.Slots}, nil
}
