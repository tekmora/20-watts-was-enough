package sample

import (
	"math"
	"testing"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/stream"
)

func TestFenwick(t *testing.T) {
	values := []float64{0, 1, 0, 3, 0}
	tree := newTree(t, values)
	values[1] = 99
	if tree.Len() != 5 || tree.Total() != 4 {
		t.Fatalf("len=%d total=%g", tree.Len(), tree.Total())
	}
	for _, tc := range []struct {
		name string
		u    float64
		want int
	}{
		{"zero", 0, 1}, {"below boundary", math.Nextafter(0.25, 0), 1},
		{"exact boundary", 0.25, 3}, {"near one", math.Nextafter(1, 0), 3},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got, err := tree.Find(tc.u); err != nil || got != tc.want {
				t.Fatalf("find %g: got %d %v, want %d", tc.u, got, err, tc.want)
			}
		})
	}
}

func TestFenwickRemoval(t *testing.T) {
	tree := newTree(t, []float64{0, 1, 0, 3, 0})
	if err := tree.Set(1, 0); err != nil {
		t.Fatal(err)
	}
	if got, err := tree.Find(0); err != nil || got != 3 {
		t.Fatalf("removed weight drawn: %d %v", got, err)
	}
	if err := tree.Set(3, 0); err != nil {
		t.Fatal(err)
	}
	if tree.Total() != 0 {
		t.Fatalf("residual total=%g", tree.Total())
	}
	if _, err := tree.Find(0); err == nil {
		t.Fatal("empty support accepted")
	}
}

func TestFenwickInvalidWeights(t *testing.T) {
	for _, weight := range []float64{-1, math.NaN(), math.Inf(1), math.Inf(-1)} {
		if _, err := NewFenwick([]float64{weight}); err == nil {
			t.Fatalf("invalid weight %g accepted", weight)
		}
		tree := newTree(t, []float64{1})
		if err := tree.Set(0, weight); err == nil || tree.Total() != 1 {
			t.Fatalf("invalid set %g: total=%g err=%v", weight, tree.Total(), err)
		}
	}
	for _, weights := range [][]float64{nil, make([]float64, MaxNodes+1), {math.MaxFloat64, math.MaxFloat64}} {
		if _, err := NewFenwick(weights); err == nil {
			t.Fatal("invalid construction accepted")
		}
	}
	tree := newTree(t, []float64{math.MaxFloat64, 0})
	if err := tree.Set(1, math.MaxFloat64); err == nil || tree.Total() != math.MaxFloat64 {
		t.Fatalf("total overflow: total=%g err=%v", tree.Total(), err)
	}
}

func TestFenwickIndexAndUniformErrors(t *testing.T) {
	tree := newTree(t, []float64{1, 2})
	for _, index := range []int{-1, 2} {
		if err := tree.Set(index, 1); err == nil {
			t.Fatal("invalid set index accepted")
		}
		if _, err := tree.Weight(index); err == nil {
			t.Fatal("invalid read index accepted")
		}
	}
	for _, u := range []float64{-1, 1, math.NaN(), math.Inf(1), math.Inf(-1)} {
		if _, err := tree.Find(u); err == nil {
			t.Fatalf("invalid uniform %g accepted", u)
		}
	}
	if (&Fenwick{}).Total() != 0 {
		t.Fatal("empty tree total is nonzero")
	}
}

func TestFenwickAgainstLinearPrefixes(t *testing.T) {
	values := make([]float64, 37)
	tree := newTree(t, values)
	rng := stream.New("Fenwick linear oracle")
	for step := range 300 {
		index := int(rng.Uint64() % uint64(len(values)))
		values[index] = float64(rng.Uint64() % 17)
		if err := tree.Set(index, values[index]); err != nil {
			t.Fatal(err)
		}
		var total float64
		for _, value := range values {
			total += value
		}
		if tree.Total() != total {
			t.Fatalf("step %d total=%g, want %g", step, tree.Total(), total)
		}
		for range 8 {
			u := rng.Uniform()
			want := linearFind(values, u*total)
			got, err := tree.Find(u)
			if err != nil || got != want {
				t.Fatalf("step %d find %g: got %d %v, want %d", step, u, got, err, want)
			}
		}
	}
}

func linearFind(values []float64, target float64) int {
	var sum float64
	for i, value := range values {
		sum += value
		if sum > target {
			return i
		}
	}
	return -1
}
