package twolevel

import (
	"errors"
	"math"
	"reflect"
	"testing"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/stream"
)

type snapshot struct{ alloc, used []res.Resources }

func (v snapshot) Len() int                        { return len(v.alloc) }
func (v snapshot) Allocatable(i int) res.Resources { return v.alloc[i] }
func (v snapshot) Allocated(i int) res.Resources   { return v.used[i] }
func resources(cpu, mem, slots int64) res.Resources {
	return res.Resources{CPUm: cpu, MemMi: mem, Slots: slots}
}
func view(n int) snapshot {
	v := snapshot{alloc: make([]res.Resources, n), used: make([]res.Resources, n)}
	for i := range n {
		v.alloc[i] = resources(10000, 10000, 100)
	}
	return v
}

func TestLeastAllocatedVectors(t *testing.T) {
	for _, tc := range []struct {
		name             string
		alloc, used, pod res.Resources
		want             int64
		bad              bool
	}{
		// floor(1000*100/4000)=25; floor(5000*100/10000)=50; floor(75/2)=37.
		{name: "37", alloc: resources(4000, 10000, 2), used: resources(2000, 4000, 1), pod: resources(1000, 1000, 1), want: 37},
		// floor(31750*100/32000)=99; floor(261632*100/262144)=99 -> 99.
		{name: "99", alloc: resources(32000, 262144, 1), pod: resources(250, 512, 1), want: 99},
		// 7900+250=8150>8000 -> 0; floor(256*100/32768)=0 -> 0.
		{name: "over", alloc: resources(8000, 32768, 2), used: resources(7900, 32000, 1), pod: resources(250, 512, 1)},
		// Both remaining capacities are 0; (0+0)/2=0.
		{name: "exact", alloc: resources(1000, 1000, 1), pod: resources(1000, 1000, 1)},
		// CPU request 0 violates declared requests; no score exists.
		{name: "undeclared", alloc: resources(1000, 1000, 1), pod: resources(0, 512, 1), bad: true},
		{name: "skip_cpu", alloc: resources(0, 1000, 1), pod: resources(1, 100, 1), want: 90},
		{name: "skip_memory", alloc: resources(1000, 0, 1), pod: resources(100, 1, 1), want: 90},
		{name: "skip_both", pod: resources(1, 1, 1)},
		{name: "overflow_safe", alloc: resources(math.MaxInt64, math.MaxInt64, 1), used: resources(math.MaxInt64, math.MaxInt64, 0), pod: resources(1, 1, 1)},
		{name: "large_capacity", alloc: resources(math.MaxInt64, math.MaxInt64, 1), pod: resources(1, 1, 1), want: 99},
		{name: "negative", alloc: resources(-1, 1, 1), pod: resources(1, 1, 1), bad: true},
		{name: "negative_used", used: resources(0, -1, 0), pod: resources(1, 1, 1), bad: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := LeastAllocated(tc.alloc, tc.used, tc.pod)
			if (err != nil) != tc.bad || got != tc.want {
				t.Fatalf("score %d %v want %d", got, err, tc.want)
			}
		})
	}
}

func TestShards(t *testing.T) {
	for _, tc := range []struct {
		name     string
		n, count int
	}{
		{name: "one", n: 100, count: 1}, {name: "two_hundred", n: 20000, count: 200},
		{name: "partial", n: 150}, {name: "empty"}, {name: "negative", n: -100}, {name: "too_large", n: 2000000},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := Shards(tc.n)
			if tc.count == 0 {
				if err == nil {
					t.Fatal("accepted invalid")
				}
				return
			}
			if err != nil || len(got) != tc.count {
				t.Fatalf("shards %d %v", len(got), err)
			}
			for i, s := range got {
				if s.Start != 100*i || s.End != 100*(i+1) {
					t.Fatalf("block %v", s)
				}
			}
		})
	}
}

func TestSampleCounts(t *testing.T) {
	for _, tc := range []struct {
		name    string
		n, want int
	}{
		{name: "one_shard_floor", n: 100, want: 4},
		{name: "200_shards", n: 20000, want: 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			v := view(tc.n)
			got, err := Sample(stream.New("sample"), v, resources(1, 1, 1), .5, .04)
			if err != nil || len(got) != tc.want {
				t.Fatalf("sample %d %v", len(got), err)
			}
			counts := make(map[int]int)
			seen := make(map[int]bool)
			for _, node := range got {
				if seen[node] {
					t.Fatal("replacement")
				}
				seen[node] = true
				counts[node/100]++
			}
			if len(counts) != max(1, tc.n/200) {
				t.Fatalf("shard count %d", len(counts))
			}
			for _, n := range counts {
				if n != 4 {
					t.Fatalf("per shard %d", n)
				}
			}
		})
	}
}

func TestSampleFeasibility(t *testing.T) {
	v := view(100)
	for i := range v.used {
		v.used[i] = v.alloc[i]
	}
	v.used[4], v.used[9] = res.Resources{}, res.Resources{}
	pod := resources(1, 1, 1)
	got, err := Sample(stream.New("scarce"), v, pod, .5, .04)
	if err != nil || len(got) != 2 {
		t.Fatalf("scarce %v %v", got, err)
	}
	for _, node := range got {
		if node != 4 && node != 9 {
			t.Fatal("infeasible node")
		}
	}
	v.used[4], v.used[9] = v.alloc[4], v.alloc[9]
	got, err = Sample(stream.New("none"), v, pod, .5, .04)
	if err != nil || len(got) != 0 {
		t.Fatalf("none %v %v", got, err)
	}
}

type brokenSource struct{}

func (brokenSource) Bounded(uint64) (uint64, error) { return 0, errors.New("draw failed") }

func TestInvalidSelection(t *testing.T) {
	v, pod := view(100), resources(1, 1, 1)
	for _, fraction := range []float64{0, -1, 1.1, math.NaN(), math.Inf(1)} {
		if _, err := Sample(stream.New("x"), v, pod, fraction, .04); err == nil {
			t.Fatal("cp")
		}
		if _, err := Sample(stream.New("x"), v, pod, .5, fraction); err == nil {
			t.Fatal("np")
		}
	}
	if _, err := Sample(nil, v, pod, .5, .04); err == nil {
		t.Fatal("nil stream")
	}
	if _, err := Sample(stream.New("x"), nil, pod, .5, .04); err == nil {
		t.Fatal("nil view")
	}
	if _, err := Sample(brokenSource{}, v, pod, .5, .04); err == nil {
		t.Fatal("source error")
	}
	if _, err := Sample(stream.New("x"), v, res.Resources{}, .5, .04); err == nil {
		t.Fatal("invalid pod")
	}
}

func TestInvalidRanking(t *testing.T) {
	v, pod := view(100), resources(1, 1, 1)
	for _, nodes := range [][]int{{-1}, {100}, {1, 1}} {
		if _, err := Rank(stream.New("x"), v, pod, nodes, 3); err == nil {
			t.Fatal("invalid candidates")
		}
	}
	if _, err := Rank(brokenSource{}, v, pod, []int{0}, 3); err == nil {
		t.Fatal("rank source error")
	}
	if _, err := Rank(stream.New("x"), v, pod, []int{0}, 0); err == nil {
		t.Fatal("invalid m")
	}
}

func TestRankDescending(t *testing.T) {
	v := view(100)
	v.used[0], v.used[1], v.used[2] = resources(9000, 9000, 1), resources(1000, 1000, 1), resources(5000, 5000, 1)
	got, err := Rank(stream.New("rank"), v, resources(1, 1, 1), []int{0, 1, 2}, 3)
	if err != nil || !reflect.DeepEqual(got, []int{1, 2, 0}) {
		t.Fatalf("highest first %v %v", got, err)
	}
	got, err = Rank(stream.New("rank"), v, resources(1, 1, 1), []int{0, 1, 2}, 1)
	if err != nil || !reflect.DeepEqual(got, []int{1}) {
		t.Fatalf("top m %v %v", got, err)
	}
	v.used[1] = v.alloc[1]
	got, err = Rank(stream.New("rank"), v, resources(1, 1, 1), []int{1}, 3)
	if err != nil || len(got) != 0 {
		t.Fatalf("infeasible %v %v", got, err)
	}
}

func TestRankTies(t *testing.T) {
	v := view(100)
	candidates := make([]int, 100)
	for i := range candidates {
		candidates[i] = i
	}
	a, err := Rank(stream.New("one"), v, resources(1, 1, 1), candidates, 100)
	if err != nil {
		t.Fatal(err)
	}
	b, err := Rank(stream.New("one"), v, resources(1, 1, 1), candidates, 100)
	if err != nil {
		t.Fatal(err)
	}
	c, err := Rank(stream.New("two"), v, resources(1, 1, 1), candidates, 100)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(a, b) || reflect.DeepEqual(a, c) {
		t.Fatal("seeded tie shuffle")
	}
	if !reflect.DeepEqual(candidates, func() []int {
		out := make([]int, 100)
		for i := range out {
			out[i] = i
		}
		return out
	}()) {
		t.Fatal("mutated candidates")
	}
}
