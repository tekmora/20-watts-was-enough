package res

import (
	"testing"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/sample"
)

func TestClassMax(t *testing.T) {
	for _, tc := range []struct {
		name    string
		classes []Resources
		want    Resources
		bad     bool
	}{
		{name: "empty", bad: true},
		{name: "invalid", classes: []Resources{{CPUm: 1, MemMi: 1}}, bad: true},
		{name: "too_many", classes: make([]Resources, sample.MaxNodes+1), bad: true},
		{name: "one", classes: []Resources{{CPUm: 2, MemMi: 4, Slots: 1}}, want: Resources{CPUm: 2, MemMi: 4, Slots: 1}},
		{name: "separate_maxima", classes: []Resources{{CPUm: 4, MemMi: 1, Slots: 1}, {CPUm: 1, MemMi: 4, Slots: 1}}, want: Resources{CPUm: 4, MemMi: 4, Slots: 1}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := ClassMax(tc.classes)
			if (err != nil) != tc.bad || got != tc.want {
				t.Fatalf("class maxima %v %v", got, err)
			}
		})
	}
}
