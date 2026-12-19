package sample

import (
	"errors"
	"math"
	"reflect"
	"slices"
	"testing"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/stream"
)

type boundedStub struct {
	draws []uint64
	spans []uint64
	err   error
}

func (s *boundedStub) Bounded(span uint64) (uint64, error) {
	i := len(s.spans)
	s.spans = append(s.spans, span)
	if s.err != nil {
		return 0, s.err
	}
	return s.draws[i], nil
}

type uniformStub struct{ value float64 }

func (s uniformStub) Uniform() float64 { return s.value }

func TestUniform(t *testing.T) {
	stub := &boundedStub{draws: []uint64{3, 1, 1, 0}}
	got, err := Uniform(stub, 4, 4)
	if err != nil || !reflect.DeepEqual(got, []int{3, 2, 0, 1}) {
		t.Fatalf("partial Fisher-Yates: %v %v", got, err)
	}
	if !reflect.DeepEqual(stub.spans, []uint64{4, 3, 2, 1}) {
		t.Fatalf("draw bounds=%v", stub.spans)
	}
	for _, n := range []int{1, 2, 100} {
		got, err := Uniform(stream.New("full"), n, n)
		if err != nil {
			t.Fatal(err)
		}
		slices.Sort(got)
		for i := range n {
			if got[i] != i {
				t.Fatalf("n=%d: missing index %d in %v", n, i, got)
			}
		}
	}
	if got, err := Uniform(stream.New("maximum"), MaxNodes, 1); err != nil || len(got) != 1 {
		t.Fatalf("maximum nodes: %v %v", got, err)
	}
}

func TestUniformErrors(t *testing.T) {
	if _, err := Uniform(nil, 1, 1); err == nil {
		t.Fatal("nil source accepted")
	}
	for _, tc := range []struct {
		name string
		n, d int
	}{
		{"empty", 0, 1}, {"negative n", -1, 1}, {"excessive n", MaxNodes + 1, 1},
		{"zero d", 1, 0}, {"negative d", 1, -1}, {"too many", 4, 5},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := Uniform(stream.New("invalid"), tc.n, tc.d); err == nil {
				t.Fatal("invalid dimensions accepted")
			}
		})
	}
	cause := errors.New("draw failure")
	if _, err := Uniform(&boundedStub{err: cause}, 1, 1); !errors.Is(err, cause) {
		t.Fatalf("source error not wrapped: %v", err)
	}
	if _, err := Uniform(&boundedStub{draws: []uint64{2}}, 2, 1); err == nil {
		t.Fatal("out-of-bound source draw accepted")
	}
}

func newTree(t *testing.T, values []float64) *Fenwick {
	t.Helper()
	tree, err := NewFenwick(values)
	if err != nil {
		t.Fatal(err)
	}
	return tree
}

func assertRestored(t *testing.T, tree *Fenwick, original []float64, total float64) {
	t.Helper()
	for i, expected := range original {
		got, err := tree.Weight(i)
		if err != nil || math.Float64bits(got) != math.Float64bits(expected) {
			t.Fatalf("restore node %d: got %g %v, want %g", i, got, err, expected)
		}
	}
	if tree.Total() != total {
		t.Fatalf("restore total: got %g, want %g", tree.Total(), total)
	}
}

func TestWeighted(t *testing.T) {
	values := []float64{0, 0.1, 0, 0.3, 0}
	tree := newTree(t, values)
	total := tree.Total()
	for _, u := range []float64{0, 0.5, math.Nextafter(1, 0)} {
		got, err := Weighted(uniformStub{value: u}, tree, 2)
		if err != nil || len(got) != 2 || got[0] == got[1] {
			t.Fatalf("u=%g: %v %v", u, got, err)
		}
		slices.Sort(got)
		if !reflect.DeepEqual(got, []int{1, 3}) {
			t.Fatalf("zero-weight node drawn: %v", got)
		}
		assertRestored(t, tree, values, total)
	}
	for range 100 {
		if _, err := Weighted(stream.New("restore"), tree, 2); err != nil {
			t.Fatal(err)
		}
		assertRestored(t, tree, values, total)
	}
}

func TestWeightedErrorsRestore(t *testing.T) {
	values := []float64{0.1, 0, 0.3}
	tree := newTree(t, values)
	total := tree.Total()
	for _, tc := range []struct {
		name string
		d    int
		u    float64
	}{
		{"exhaust positive support", 3, 0.5}, {"too many", 4, 0.5}, {"zero", 0, 0.5},
		{"negative", -1, 0.5}, {"NaN", 2, math.NaN()}, {"one", 2, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := Weighted(uniformStub{value: tc.u}, tree, tc.d)
			if err == nil || got != nil {
				t.Fatalf("invalid sample: %v %v", got, err)
			}
			assertRestored(t, tree, values, total)
		})
	}
	if _, err := Weighted(uniformStub{}, newTree(t, []float64{0}), 1); err == nil {
		t.Fatal("zero total accepted")
	}
	if _, err := Weighted(uniformStub{}, nil, 1); err == nil {
		t.Fatal("nil tree accepted")
	}
	if _, err := Weighted(uniformStub{}, &Fenwick{}, 1); err == nil {
		t.Fatal("empty tree accepted")
	}
}

func TestWeightedNilSource(t *testing.T) {
	if _, err := Weighted(nil, newTree(t, []float64{1}), 1); err == nil {
		t.Fatal("nil source accepted")
	}
}

func TestWeightedRandomSupportRestoration(t *testing.T) {
	rng := stream.New("fractional sampling weights")
	for step := range 100 {
		values := make([]float64, 23)
		support := 0
		for i := range len(values) {
			if rng.Uint64()%3 != 0 {
				values[i] = rng.Uniform()
				support++
			}
		}
		tree := newTree(t, values)
		total := tree.Total()
		got, err := Weighted(rng, tree, support)
		if err != nil || len(got) != support {
			t.Fatalf("step %d: %v %v", step, got, err)
		}
		slices.Sort(got)
		if len(slices.Compact(slices.Clone(got))) != support {
			t.Fatal("duplicate sample")
		}
		for _, node := range got {
			if values[node] == 0 {
				t.Fatal("sampled zero weight")
			}
		}
		assertRestored(t, tree, values, total)
	}
}
