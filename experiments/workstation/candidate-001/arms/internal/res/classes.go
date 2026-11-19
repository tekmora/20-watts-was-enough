package res

import (
	"fmt"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/sample"
)

// ClassMax validates the cell mixture and returns its componentwise maximum.
// The shared MaxNodes storage ceiling also bounds class-table traversal.
func ClassMax(classes []Resources) (Resources, error) {
	if len(classes) == 0 || len(classes) > sample.MaxNodes {
		return Resources{}, fmt.Errorf("resources classes: invalid class count")
	}
	var largest Resources
	for j, nu := range classes {
		if err := nu.ValidatePod(); err != nil {
			return Resources{}, fmt.Errorf("resources class %d: %w", j, err)
		}
		largest.CPUm = max(largest.CPUm, nu.CPUm)
		largest.MemMi = max(largest.MemMi, nu.MemMi)
		largest.Slots = max(largest.Slots, nu.Slots)
	}
	return largest, nil
}
