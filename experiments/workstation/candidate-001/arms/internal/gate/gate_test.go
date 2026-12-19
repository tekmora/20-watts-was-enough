package gate

import (
	"math"
	"testing"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/scarcity"
)

func resources(cpu, mem, slots int64) res.Resources {
	return res.Resources{CPUm: cpu, MemMi: mem, Slots: slots}
}

func TestAbstainBoundaries(t *testing.T) {
	g, err := New([]res.Resources{resources(1, 1, 1), resources(4, 4, 1)}, A4)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name             string
		code             scarcity.Code
		pod, left, alloc res.Resources
		want             bool
	}{
		{name: "code_one", code: scarcity.Code{CPU: 1, Mem: 1}, pod: resources(1, 1, 1), left: resources(1, 1, 1), alloc: resources(8, 8, 1)},
		{name: "r2_below", code: scarcity.Code{CPU: 2}, pod: resources(1, 1, 1), left: resources(2, 8, 1), alloc: resources(8, 8, 1), want: true},
		{name: "r2_exact", code: scarcity.Code{CPU: 2}, pod: resources(1, 1, 1), left: resources(3, 8, 1), alloc: resources(8, 8, 1)},
		{name: "r3_below", code: scarcity.Code{Mem: 3}, pod: resources(1, 1, 1), left: resources(8, 4, 1), alloc: resources(8, 8, 1), want: true},
		{name: "r3_exact", code: scarcity.Code{Mem: 3}, pod: resources(1, 1, 1), left: resources(8, 5, 1), alloc: resources(8, 8, 1)},
		{name: "largest", code: scarcity.Code{CPU: 3, Mem: 3}, pod: resources(4, 4, 1), left: resources(4, 4, 1), alloc: resources(8, 8, 1)},
		{name: "slots_never", code: scarcity.Code{Slots: 3}, pod: resources(1, 1, 1), left: resources(8, 8, 1), alloc: resources(8, 8, 1)},
		{name: "zero_alloc_skipped", code: scarcity.Code{CPU: 3, Mem: 3}, pod: resources(1, 1, 1), left: resources(0, 0, 1)},
		{name: "overflow_safe", code: scarcity.Code{CPU: 2, Mem: 3}, pod: resources(1, 1, 1), left: resources(math.MaxInt64, math.MaxInt64, 1), alloc: resources(math.MaxInt64, math.MaxInt64, 1)},
		{name: "infeasible_small", code: scarcity.Code{CPU: 3}, pod: resources(1, 1, 1), left: resources(0, 8, 1), alloc: resources(8, 8, 1), want: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := g.Abstain(tc.code, tc.pod, tc.left, tc.alloc); got != tc.want {
				t.Fatalf("abstain %v want %v", got, tc.want)
			}
		})
	}
}

func TestHomogeneousAndVariants(t *testing.T) {
	pod := resources(1, 1, 1)
	for _, tc := range []struct {
		name    string
		variant Variant
		classes []res.Resources
	}{
		{name: "homogeneous", variant: A4, classes: []res.Resources{pod}},
		{name: "noctx", variant: NoContext, classes: []res.Resources{pod, resources(4, 4, 1)}},
		{name: "nogate", variant: NoGate, classes: []res.Resources{pod, resources(4, 4, 1)}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			g, err := New(tc.classes, tc.variant)
			if err != nil {
				t.Fatal(err)
			}
			for encoded := range 64 {
				code, err := scarcity.Decode(byte(encoded))
				if err != nil {
					t.Fatal(err)
				}
				if g.Abstain(code, pod, pod, resources(8, 8, 1)) {
					t.Fatalf("unexpected abstention for %v", code)
				}
			}
		})
	}
}

func TestNewValidationAndClassCopy(t *testing.T) {
	for _, tc := range []struct {
		name    string
		classes []res.Resources
		variant Variant
	}{
		{name: "unknown", classes: []res.Resources{resources(1, 1, 1)}, variant: "other"},
		{name: "empty", variant: A4},
		{name: "bad_class", classes: []res.Resources{resources(1, 1, 2)}, variant: A4},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := New(tc.classes, tc.variant); err == nil {
				t.Fatal("invalid gate accepted")
			}
		})
	}
	classes := []res.Resources{resources(1, 1, 1), resources(4, 4, 1)}
	g, err := New(classes, A4)
	if err != nil {
		t.Fatal(err)
	}
	classes[1] = classes[0]
	if !g.Abstain(scarcity.Code{CPU: 2}, classes[0], classes[0], resources(8, 8, 1)) {
		t.Fatal("mixture maxima aliased caller table")
	}
}
