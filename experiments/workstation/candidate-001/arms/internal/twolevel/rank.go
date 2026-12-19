package twolevel

import (
	"cmp"
	"fmt"
	"math/bits"
	"slices"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/sample"
)

// MaxScore is kube-scheduler v1.36.6 MaxNodeScore = MaxScore = 100.
// staging/src/k8s.io/kube-scheduler/framework/interface.go:321,329,
// sha256 prefix 1090db704f3a (frozen source identity from the host record).
const MaxScore int64 = 100

// LeastAllocated applies integer CPU/memory scores with equal weights.
// Algorithm source: kube-scheduler v1.36.6 least_allocated.go:30-61,
// sha256 prefix 6405dd199b79; resource_allocation.go:167-193,
// sha256 prefix a9231ee3555a (frozen host-record identities).
// Units are cpu_m and memory_Mi; undeclared requests are refused.
// Zero-allocatable resources are skipped, including their denominator weight.
func LeastAllocated(alloc, allocated, pod res.Resources) (int64, error) {
	if err := pod.ValidatePod(); err != nil {
		return 0, fmt.Errorf("least allocated pod: %w", err)
	}
	if err := alloc.Validate(); err != nil {
		return 0, fmt.Errorf("least allocated allocatable: %w", err)
	}
	if err := allocated.Validate(); err != nil {
		return 0, fmt.Errorf("least allocated consumption: %w", err)
	}
	var sum, weight int64
	for _, r := range [2][3]int64{{alloc.CPUm, allocated.CPUm, pod.CPUm}, {alloc.MemMi, allocated.MemMi, pod.MemMi}} {
		if r[0] == 0 {
			continue
		}
		weight++
		sum += resourceScore(r[0], r[1], r[2])
	}
	if weight == 0 {
		return 0, nil
	}
	return sum / weight, nil
}

func resourceScore(alloc, used, request int64) int64 {
	// This is requested > alloc without overflowing used+request.
	if alloc <= 0 || request > alloc || used > alloc-request {
		return 0
	}
	// Exact integer product/division, also safe for MaxInt64 capacities.
	hi, lo := bits.Mul64(uint64(alloc-used-request), uint64(MaxScore)) //#nosec G115 -- request <= alloc and used <= alloc-request above, so alloc-used-request >= 0; MaxScore = 100
	score, _ := bits.Div64(hi, lo, uint64(alloc))                      //#nosec G115 -- alloc > 0 is checked above
	return int64(score)                                                //#nosec G115 -- score = (alloc-used-request)*MaxScore/alloc <= MaxScore = 100
}

type scored struct {
	node  int
	score int64
}

// Rank Fisher-Yates shuffles eligible candidates on the caller's shard stream,
// then stably sorts descending and retains min(m, eligible count) (R9).
func Rank(rng sample.BoundedSource, view View, pod res.Resources, candidates []int, m int) ([]int, error) {
	if invalidRankInput(rng, view, m) {
		return nil, fmt.Errorf("twolevel rank: missing source/view or nonpositive m")
	}
	if _, err := Shards(view.Len()); err != nil {
		return nil, fmt.Errorf("twolevel rank: %w", err)
	}
	if err := pod.ValidatePod(); err != nil {
		return nil, fmt.Errorf("twolevel rank pod: %w", err)
	}
	eligible, err := scoreCandidates(view, pod, candidates)
	if err != nil {
		return nil, fmt.Errorf("twolevel rank: %w", err)
	}
	if len(eligible) == 0 {
		return []int{}, nil
	}
	order, err := sample.Uniform(rng, len(eligible), len(eligible))
	if err != nil {
		return nil, fmt.Errorf("twolevel rank shuffle: %w", err)
	}
	shuffled := make([]scored, len(order))
	for i, j := range order {
		shuffled[i] = eligible[j]
	}
	slices.SortStableFunc(shuffled, func(a, b scored) int { return cmp.Compare(b.score, a.score) })
	result := make([]int, min(m, len(shuffled)))
	for i := range result {
		result[i] = shuffled[i].node
	}
	return result, nil
}

func scoreCandidates(view View, pod res.Resources, candidates []int) ([]scored, error) {
	if len(candidates) > view.Len() {
		return nil, fmt.Errorf("twolevel candidates: count exceeds view")
	}
	seen := make(map[int]bool, len(candidates))
	eligible := make([]scored, 0, len(candidates))
	// Candidate count is bounded by view.Len() <= sample.MaxNodes.
	for _, node := range candidates {
		if node < 0 || node >= view.Len() || seen[node] {
			return nil, fmt.Errorf("twolevel candidates: duplicate or invalid node %d", node)
		}
		seen[node] = true
		fits, err := feasible(view, pod, node)
		if err != nil {
			return nil, fmt.Errorf("twolevel candidate fit: %w", err)
		}
		if !fits {
			continue
		}
		score, err := LeastAllocated(view.Allocatable(node), view.Allocated(node), pod)
		if err != nil {
			return nil, fmt.Errorf("twolevel candidate score: %w", err)
		}
		eligible = append(eligible, scored{node: node, score: score})
	}
	return eligible, nil
}

func invalidRankInput(rng sample.BoundedSource, view View, m int) bool {
	return rng == nil || view == nil || m < 1
}
