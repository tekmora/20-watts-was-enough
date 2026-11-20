package driver

import (
	"fmt"
	"math"
	"slices"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/aggregator"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/sample"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/twolevel"
)

func (a Arm) ranked() bool      { return a >= ArmA2 && a <= ArmA4NoGate }
func (a Arm) contextual() bool  { return a >= ArmA4 && a <= ArmA4NoGate }
func fractionOK(v float64) bool { return v > 0 && v <= 1 && !math.IsNaN(v) }
func validateRanked(c ReplicaConfig) error {
	if err := validateReplicaFractions(c); err != nil {
		return fmt.Errorf("sampling: %w", err)
	}
	if !c.Arm.contextual() {
		if len(c.Classes) != 0 || c.Aggregator != 0 || c.Epoch != 0 {
			return fmt.Errorf("report configuration on non-A4 arm")
		}
		return nil
	}
	return validateReplicaReports(c)
}
func validateReplicaFractions(c ReplicaConfig) error {
	if !c.Arm.ranked() {
		if c.Cp != 0 || c.Np != 0 {
			return fmt.Errorf("sampling fractions on unranked arm")
		}
		return nil
	}
	if !fractionOK(c.Cp) || !fractionOK(c.Np) {
		return fmt.Errorf("sampling fractions must be in (0,1]")
	}
	if _, err := twolevel.Shards(len(c.Nodes)); err != nil {
		return fmt.Errorf("ranked nodes: %w", err)
	}
	return nil
}
func validateReplicaReports(c ReplicaConfig) error {
	if len(c.Classes) < 1 || len(c.Classes) > sample.MaxNodes {
		return fmt.Errorf("invalid class count")
	}
	seen := make(map[res.Resources]bool, len(c.Classes))
	for i, class := range c.Classes {
		if err := class.ValidatePod(); err != nil {
			return fmt.Errorf("class %d: %w", i, err)
		}
		if seen[class] {
			return fmt.Errorf("duplicate class %d", i)
		}
		seen[class] = true
	}
	if c.Aggregator < 0 {
		return fmt.Errorf("negative aggregator peer")
	}
	for _, peer := range c.AgentPeers {
		if peer == c.Aggregator {
			return fmt.Errorf("aggregator shares agent peer")
		}
	}
	return nil
}
func (r *Replica) initRanked() error {
	if r.cfg.Arm.ranked() {
		r.view = newReplicaView(r.cfg.Nodes, r.cfg.MaxPods)
	}
	if !r.cfg.Arm.contextual() {
		return nil
	}
	var err error
	r.reporter, err = aggregator.NewReporter(r.cfg.Index, r.cfg.Epoch)
	if err != nil {
		return fmt.Errorf("reporter: %w", err)
	}
	r.cfg.Classes = slices.Clone(r.cfg.Classes)
	r.cadence = newCadence(r.cfg.CellStart, r.cfg.CellDeadline)
	return nil
}
func (r *Replica) podClass(req res.Resources) (int, bool) {
	for i, class := range r.cfg.Classes {
		if req == class {
			return i, true
		}
	}
	return 0, false
}
