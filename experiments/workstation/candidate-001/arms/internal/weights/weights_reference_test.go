package weights

import (
	"fmt"
	"testing"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/stream"
)

// Independent eager oracle: explicit boundary timestamps and plain slices;
// no Fenwick tree and no production window-count calculation.
type eager struct {
	p        Params
	w        []float64
	accepted []bool
	windows  int
	freeze   bool
}

func newEager(n int, p Params, freeze bool) *eager {
	r := &eager{p: p, w: make([]float64, n), accepted: make([]bool, n), freeze: freeze}
	for node := range n {
		r.w[node] = p.W0
	}
	return r
}

func (r *eager) advance(seconds float64) {
	for range maxWindows {
		next := float64(r.windows+1) * r.p.WindowS
		if next > seconds || (r.freeze && next >= r.p.WarmupS) {
			break
		}
		for node := range len(r.w) {
			if !r.accepted[node] {
				r.w[node] *= 1 - r.p.Rho
			}
			r.accepted[node] = false
		}
		r.windows++
	}
}

func (r *eager) accept(node int, seconds float64) {
	r.advance(seconds)
	if !r.freeze || seconds < r.p.WarmupS {
		r.w[node] += r.p.Eta * (1 - r.w[node])
		r.accepted[node] = true
	}
}

func TestWeightsEagerReference(t *testing.T) {
	for _, freeze := range []bool{false, true} {
		for _, window := range []float64{0.1, 1.0 / 3, 0.25, 0.75, 1, 2} {
			t.Run(fmt.Sprintf("freeze=%t/window=%g", freeze, window), func(t *testing.T) {
				p := params()
				p.W0, p.WindowS, p.WarmupS = 0.3, window, 10.5
				table, ref := newTable(t, 7, p, freeze), newEager(7, p, freeze)
				rng := stream.New("weights eager reference")
				var seconds float64
				for step := range 2000 {
					seconds += float64(rng.Uint64()%13) / 8
					node := int(rng.Uint64() % 7)
					if rng.Uint64()%3 != 0 {
						accept(t, table, node, seconds)
						ref.accept(node, seconds)
					} else {
						advance(t, table, seconds)
						ref.advance(seconds)
					}
					for node, expected := range ref.w {
						closeWeight(t, table, node, expected)
					}
					if step%17 == 0 {
						if _, err := table.Sample(rng, 2); err != nil {
							t.Fatal(err)
						}
					}
				}
			})
		}
	}
}
