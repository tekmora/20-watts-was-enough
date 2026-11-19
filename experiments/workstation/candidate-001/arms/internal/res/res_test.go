package res

import (
	"math"
	"testing"
)

func TestArithmetic(t *testing.T) {
	for _, tc := range []struct {
		name           string
		a, b           Resources
		want           Resources
		addErr, subErr bool
	}{
		{name: "zero"},
		{name: "joint", a: Resources{CPUm: 3, MemMi: 4, Slots: 2}, b: Resources{CPUm: 1, MemMi: 2, Slots: 1}, want: Resources{CPUm: 4, MemMi: 6, Slots: 3}},
		{name: "overflow", a: Resources{CPUm: math.MaxInt64}, b: Resources{CPUm: 1}, addErr: true},
		{name: "negative", a: Resources{MemMi: -1}, addErr: true, subErr: true},
		{name: "overdraw", b: Resources{Slots: 1}, want: Resources{Slots: 1}, subErr: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			sum, err := tc.a.Add(tc.b)
			if (err != nil) != tc.addErr {
				t.Fatalf("add error: %v", err)
			}
			if err == nil && sum != tc.want {
				t.Fatalf("sum %v want %v", sum, tc.want)
			}
			diff, err := tc.a.Sub(tc.b)
			if (err != nil) != tc.subErr {
				t.Fatalf("sub error: %v", err)
			}
			if err == nil {
				restored, addErr := diff.Add(tc.b)
				if addErr != nil || restored != tc.a {
					t.Fatalf("inverse %v %v", restored, addErr)
				}
			}
		})
	}
}

func TestFitsAndValidation(t *testing.T) {
	cap := Resources{CPUm: 1, MemMi: 2, Slots: 1}
	for _, tc := range []struct {
		name             string
		r                Resources
		fits, valid, pod bool
	}{
		{name: "exact", r: cap, fits: true, valid: true, pod: true},
		{name: "zero", fits: true, valid: true},
		{name: "negative", r: Resources{CPUm: -1}},
		{name: "cpu", r: Resources{CPUm: 2, MemMi: 1, Slots: 1}, valid: true, pod: true},
		{name: "memory", r: Resources{CPUm: 1, MemMi: 3, Slots: 1}, valid: true, pod: true},
		{name: "slots", r: Resources{CPUm: 1, MemMi: 1, Slots: 2}, valid: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if tc.r.Fits(cap) != tc.fits {
				t.Fatal("joint fit")
			}
			if (tc.r.Validate() == nil) != tc.valid {
				t.Fatal("validation")
			}
			if (tc.r.ValidatePod() == nil) != tc.pod {
				t.Fatal("pod validation")
			}
		})
	}
	if cap.Fits(Resources{CPUm: -1}) {
		t.Fatal("negative residual fits")
	}
}
