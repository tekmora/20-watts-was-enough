package driver

import (
	"fmt"
	"math"
	"testing"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
)

func TestReplicaRankedFractions(t *testing.T) {
	for _, arm := range []Arm{ArmA2, ArmA4, ArmA4NoCtx, ArmA4NoGate} {
		t.Run(fmt.Sprint(arm), func(t *testing.T) { checkRankedFractions(t, arm) })
	}
}
func checkRankedFractions(t *testing.T, arm Arm) {
	t.Helper()
	for _, value := range []float64{0, -.01, 1.01, math.NaN(), math.Inf(1), math.Inf(-1)} {
		for _, field := range []string{"Cp", "Np"} {
			t.Run(fmt.Sprintf("%s/%v", field, value), func(t *testing.T) { rejectFraction(t, arm, field, value) })
		}
	}
	cfg := rankedConfig(arm)
	cfg.Cp, cfg.Np = 1, 1
	r, err := NewReplica(cfg)
	check(t, err == nil && r.view != nil, "upper boundary refused: %v", err)
}
func rejectFraction(t *testing.T, arm Arm, field string, value float64) {
	t.Helper()
	cfg := rankedConfig(arm)
	if field == "Cp" {
		cfg.Cp = value
	} else {
		cfg.Np = value
	}
	r, err := NewReplica(cfg)
	check(t, err != nil && r == nil, "invalid fraction accepted: %v", cfg)
}
func TestReplicaRankedConfiguration(t *testing.T) {
	cases := []struct {
		name   string
		arm    Arm
		change func(*ReplicaConfig)
	}{
		{"A2 weights", ArmA2, func(c *ReplicaConfig) { c.Weights = weightParams() }},
		{"A4 weights", ArmA4, func(c *ReplicaConfig) { c.Weights = weightParams() }},
		{"noctx weights", ArmA4NoCtx, func(c *ReplicaConfig) { c.Weights = weightParams() }},
		{"nogate weights", ArmA4NoGate, func(c *ReplicaConfig) { c.Weights = weightParams() }},
		{"A2 classes", ArmA2, func(c *ReplicaConfig) { c.Classes = []res.Resources{resources(1)} }},
		{"empty classes", ArmA4, func(c *ReplicaConfig) { c.Classes = nil }},
		{"negative class", ArmA4, func(c *ReplicaConfig) { c.Classes = []res.Resources{{CPUm: -1, MemMi: 1, Slots: 1}} }},
		{"zero request", ArmA4, func(c *ReplicaConfig) { c.Classes = []res.Resources{{}} }},
		{"invalid slots", ArmA4, func(c *ReplicaConfig) { c.Classes = []res.Resources{{CPUm: 1, MemMi: 1, Slots: 2}} }},
		{"duplicate classes", ArmA4, func(c *ReplicaConfig) { c.Classes = []res.Resources{resources(1), resources(1)} }},
		{"shared aggregator", ArmA4, func(c *ReplicaConfig) { c.Aggregator = c.AgentPeers[0] }},
		{"negative aggregator", ArmA4, func(c *ReplicaConfig) { c.Aggregator = -1 }},
		{"A2 aggregator", ArmA2, func(c *ReplicaConfig) { c.Aggregator = 20 }},
		{"A2 epoch", ArmA2, func(c *ReplicaConfig) { c.Epoch = 1 }},
		{"incomplete shard", ArmA2, func(c *ReplicaConfig) { c.Nodes = c.Nodes[:199]; c.NodeNames = c.NodeNames[:199] }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfg := rankedConfig(tc.arm)
			tc.change(&cfg)
			r, err := NewReplica(cfg)
			check(t, r == nil && err != nil, "invalid configuration accepted")
		})
	}
}
func TestReplicaUnrankedMisuse(t *testing.T) {
	for _, arm := range []Arm{ArmA1, ArmA3, ArmA3f} {
		for _, field := range []string{"Cp", "Np", "Classes", "Aggregator", "Epoch"} {
			t.Run(fmt.Sprintf("%d/%s", arm, field), func(t *testing.T) {
				cfg := replicaConfig(arm)
				switch field {
				case "Cp":
					cfg.Cp = .5
				case "Np":
					cfg.Np = .04
				case "Classes":
					cfg.Classes = []res.Resources{resources(1)}
				case "Aggregator":
					cfg.Aggregator = 20
				case "Epoch":
					cfg.Epoch = 1
				}
				r, err := NewReplica(cfg)
				check(t, r == nil && err != nil, "unranked misuse accepted")
			})
		}
		r := testReplica(t, replicaConfig(arm))
		check(t, r.view == nil && r.reporter == nil, "unranked arm created view/reporter")
	}
}
func TestReplicaA4CopiesClasses(t *testing.T) {
	cfg := rankedConfig(ArmA4)
	r := testReplica(t, cfg)
	cfg.Classes[0] = resources(8)
	check(t, r.cfg.Classes[0] == resources(1), "configuration class slice aliases caller")
	counts := r.Counters()
	counts.Bind.Accepted, counts.PlacedA2, counts.ReportsSent = 999, 999, 999
	counts.ProtocolFaults["injected"] = 99
	check(t, r.Counters().Bind.Accepted == 0 && r.Counters().ReportsSent == 0 && r.Counters().ProtocolFaults["injected"] == 0, "counter copy aliases role")
}
