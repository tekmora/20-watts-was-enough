// Package gate implements the R15 node-local A4 gate. See
// experiments/candidates/001-adaptive-topology.md (Cluster-placement track,
// Arms, A4) and experiments/candidates/013-deficit-capability-routing.md
// (State and units). NO_RESULT development code; no scientific evidence.
package gate

import (
	"fmt"
	"math"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/scarcity"
)

// Variant selects A4 or a development-only ablation; never a build tag.
type Variant string

const (
	A4        Variant = "A4"
	NoContext Variant = "A4-noctx"
	NoGate    Variant = "A4-nogate"
)

// Gate caches component maxima from the validated, immutable cell mixture.
type Gate struct {
	largest res.Resources
	variant Variant
}

// New refuses unknown variants and invalid/empty class tables.
func New(classes []res.Resources, variant Variant) (*Gate, error) {
	if variant != A4 && variant != NoContext && variant != NoGate {
		return nil, fmt.Errorf("gate new: unknown variant %q", variant)
	}
	largest, err := res.ClassMax(classes)
	if err != nil {
		return nil, fmt.Errorf("gate new: %w", err)
	}
	return &Gate{largest: largest, variant: variant}, nil
}

// Abstain applies R15 to resources already validated by the agent. Feasibility
// remains the agent's responsibility. Both ablations still pay for context.
func (g *Gate) Abstain(code scarcity.Code, pod, residual, allocatable res.Resources) bool {
	if g.variant != A4 {
		return false
	}
	return abstain(code.CPU, pod.CPUm, g.largest.CPUm, residual.CPUm, allocatable.CPUm) ||
		abstain(code.Mem, pod.MemMi, g.largest.MemMi, residual.MemMi, allocatable.MemMi) ||
		abstain(code.Slots, pod.Slots, g.largest.Slots, residual.Slots, allocatable.Slots)
}

func abstain(code uint8, pod, largest, residual, allocatable int64) bool {
	if code < 2 || pod >= largest || allocatable == 0 {
		return false
	}
	factor := int64(4)
	if code == 3 {
		factor = 2
	}
	remaining := residual - pod
	if remaining < 0 {
		return true
	}
	// An overflowing positive product exceeds any int64 allocatable value.
	if remaining > math.MaxInt64/factor {
		return false
	}
	return factor*remaining < allocatable
}
