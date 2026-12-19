package weights

import (
	"math"
	"reflect"
	"testing"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/stream"
)

func params() Params {
	return Params{Eta: 0.1, Rho: 0.05, WindowS: 1, W0: 1, ThetaW: 0.05, WarmupS: 10}
}

func newTable(t *testing.T, n int, p Params, freeze bool) *Table {
	t.Helper()
	table, err := New(n, p, freeze)
	if err != nil {
		t.Fatal(err)
	}
	return table
}

func closeWeight(t *testing.T, table *Table, node int, want float64) {
	t.Helper()
	got, err := table.Weight(node)
	if err != nil || !finite(got) || math.Abs(got-want) > 1e-12*math.Abs(want) {
		t.Fatalf("weight node %d: got %.17g %v, want %.17g", node, got, err, want)
	}
}

func advance(t *testing.T, table *Table, seconds float64) {
	t.Helper()
	if err := table.Advance(seconds); err != nil {
		t.Fatal(err)
	}
}

func accept(t *testing.T, table *Table, node int, seconds float64) {
	t.Helper()
	if err := table.Accept(node, seconds); err != nil {
		t.Fatal(err)
	}
}

func TestWeightWindows(t *testing.T) {
	table := newTable(t, 2, params(), false)
	accept(t, table, 0, 0)
	closeWeight(t, table, 0, 1)
	advance(t, table, math.Nextafter(1, 0))
	closeWeight(t, table, 1, 1)
	advance(t, table, 1)
	closeWeight(t, table, 0, 1)
	closeWeight(t, table, 1, 0.95)
	accept(t, table, 1, 1)
	closeWeight(t, table, 1, 0.95+0.1*0.05)
	advance(t, table, 2)
	closeWeight(t, table, 0, 0.95)
	closeWeight(t, table, 1, 0.955)
	advance(t, table, 12)
	closeWeight(t, table, 0, math.Pow(0.95, 11))
	closeWeight(t, table, 1, 0.955*math.Pow(0.95, 10))
	idle := newTable(t, 1, params(), false)
	advance(t, idle, 100)
	closeWeight(t, idle, 0, math.Pow(0.95, 100))
	if edges, err := idle.Edges(params().ThetaW); err != nil || len(edges) != 0 {
		t.Fatalf("edges must not floor weights: %v %v", edges, err)
	}
}

func TestFrozenWarmup(t *testing.T) {
	for _, warmup := range []float64{0, 0.5, 1, 1.5, 10} {
		p := params()
		p.WarmupS = warmup
		table := newTable(t, 2, p, true)
		advance(t, table, warmup)
		boundaries := math.Max(0, math.Ceil(warmup)-1)
		want := math.Pow(0.95, boundaries)
		if !table.Frozen() {
			t.Fatalf("not frozen at warm-up %g", warmup)
		}
		accept(t, table, 0, warmup)
		advance(t, table, warmup+10000000)
		accept(t, table, 1, warmup+10000001)
		closeWeight(t, table, 0, want)
		closeWeight(t, table, 1, want)
		if _, err := table.Sample(stream.New("frozen"), 2); err != nil {
			t.Fatal(err)
		}
		closeWeight(t, table, 0, want)
		closeWeight(t, table, 1, want)
	}
	p := params()
	p.WarmupS = 1
	table := newTable(t, 1, p, true)
	accept(t, table, 0, math.Nextafter(1, 0))
	advance(t, table, 1)
	closeWeight(t, table, 0, 1)
}

func TestParamsBounds(t *testing.T) {
	for _, tc := range []struct {
		name string
		set  func(*Params, float64)
		bad  []float64
	}{
		{"eta", func(p *Params, v float64) { p.Eta = v }, []float64{-1, 0, 1, 2}},
		{"rho", func(p *Params, v float64) { p.Rho = v }, []float64{-1, 0, 1, 2}},
		{"window", func(p *Params, v float64) { p.WindowS = v }, []float64{-1, 0}},
		{"initial", func(p *Params, v float64) { p.W0 = v }, []float64{-1, 0, math.Nextafter(1, 2), 2}},
		{"theta", func(p *Params, v float64) { p.ThetaW = v }, []float64{-1, 0, 1, 2}},
		{"warmup", func(p *Params, v float64) { p.WarmupS = v }, []float64{-1, -math.SmallestNonzeroFloat64}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for _, value := range append(tc.bad, math.NaN(), math.Inf(1), math.Inf(-1)) {
				p := params()
				tc.set(&p, value)
				if p.Validate() == nil {
					t.Fatalf("invalid %s=%g accepted", tc.name, value)
				}
				if _, err := New(1, p, false); err == nil {
					t.Fatal("constructor skipped params validation")
				}
			}
		})
	}
	for _, p := range []Params{params(), {
		Eta: math.SmallestNonzeroFloat64, Rho: math.Nextafter(1, 0), WindowS: math.SmallestNonzeroFloat64,
		W0: math.SmallestNonzeroFloat64, ThetaW: math.Nextafter(1, 0), WarmupS: 0,
	}} {
		if err := p.Validate(); err != nil {
			t.Fatal(err)
		}
	}
	for _, n := range []int{-1, 0, (1 << 20) + 1} {
		if _, err := New(n, params(), false); err == nil {
			t.Fatalf("invalid n=%d accepted", n)
		}
	}
}

func TestTimeAndIndexErrors(t *testing.T) {
	table := newTable(t, 1, params(), false)
	for _, seconds := range []float64{-1, math.NaN(), math.Inf(1), math.Inf(-1), maxWindows + 1} {
		if err := table.Advance(seconds); err == nil {
			t.Fatalf("invalid time %g accepted", seconds)
		}
		closeWeight(t, table, 0, 1)
	}
	advance(t, table, 1)
	if err := table.Advance(0); err == nil {
		t.Fatal("backward advance accepted")
	}
	if err := table.Accept(0, 0); err == nil {
		t.Fatal("backward accept accepted")
	}
	for _, index := range []int{-1, 1} {
		if err := table.Accept(index, 100); err == nil {
			t.Fatal("invalid accept index")
		}
		if _, err := table.Weight(index); err == nil {
			t.Fatal("invalid read index")
		}
	}
	closeWeight(t, table, 0, 0.95)
	advance(t, table, 1) // Invalid accepts did not advance time.
	if _, err := table.Sample(stream.New("invalid d"), 2); err == nil {
		t.Fatal("invalid sample size accepted")
	}
	p := params()
	p.WindowS = math.SmallestNonzeroFloat64
	if err := newTable(t, 1, p, false).Advance(1); err == nil {
		t.Fatal("overflowing elapsed window count accepted")
	}
}

func TestAdvanceWindowCapBoundary(t *testing.T) {
	table := newTable(t, 1, params(), false)
	advance(t, table, maxWindows)
	advance(t, table, maxWindows+1) // Cap applies per call, not to cell duration.
	if table.Frozen() {
		t.Fatal("A3 froze")
	}
}

func TestFractionalWindowBoundaries(t *testing.T) {
	for _, window := range []float64{0.1, 1.0 / 3, 0.7} {
		for _, freeze := range []bool{false, true} {
			p := params()
			p.WindowS, p.WarmupS = window, 6*window
			table, ref := newTable(t, 2, p, freeze), newEager(2, p, freeze)
			for boundary := 1; boundary <= 10; boundary++ {
				at := float64(boundary) * window
				for _, seconds := range []float64{math.Nextafter(at, 0), at, math.Nextafter(at, math.Inf(1))} {
					advance(t, table, seconds)
					ref.advance(seconds)
					closeWeight(t, table, 0, ref.w[0])
				}
			}
		}
	}
}

func TestEdgesAndSampling(t *testing.T) {
	p := params()
	p.W0 = 0.5
	table := newTable(t, 2, p, false)
	accept(t, table, 1, 0)
	for _, tc := range []struct {
		theta float64
		want  []int
	}{
		{0.5, []int{0, 1}}, {0.55, []int{1}}, {0.6, []int{}},
	} {
		got, err := table.Edges(tc.theta)
		if err != nil || !reflect.DeepEqual(got, tc.want) {
			t.Fatalf("edges %g: %v %v, want %v", tc.theta, got, err, tc.want)
		}
	}
	for _, theta := range []float64{0, -1, 1, 2, math.NaN(), math.Inf(1)} {
		if _, err := table.Edges(theta); err == nil {
			t.Fatal("invalid edge threshold accepted")
		}
	}
	got, err := table.Sample(stream.New("table sample"), 2)
	if err != nil || len(got) != 2 || got[0] == got[1] {
		t.Fatalf("sample: %v %v", got, err)
	}
	closeWeight(t, table, 0, 0.5)
	closeWeight(t, table, 1, 0.55)
}
