package stream

import (
	"encoding/json"
	"math"
	"os"
	"strconv"
	"strings"
	"testing"
)

type vector struct {
	Label       string    `json:"label"`
	Uint64      []string  `json:"uint64"`
	Uniform     []float64 `json:"uniform"`
	Seed        uint32    `json:"seed"`
	Phase       string    `json:"phase"`
	Scope       string    `json:"scope"`
	CanonicalID string    `json:"canonicalID"`
}

func readVectors(t *testing.T, path string, count int) []vector {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vectors %s: %v", path, err)
	}
	var vectors []vector
	if err := json.Unmarshal(data, &vectors); err != nil {
		t.Fatalf("decode vectors %s: %v", path, err)
	}
	if len(vectors) != count {
		t.Fatalf("vectors %s: got %d, want %d", path, len(vectors), count)
	}
	return vectors
}

func TestNumpyVectors(t *testing.T) {
	for _, v := range readVectors(t, "../../../../lib/testdata/pcg64-dxsm-label-vectors.json", 3) {
		t.Run(v.Label, func(t *testing.T) {
			rng := New(v.Label)
			if len(v.Uint64) < 3 {
				t.Fatal("numpy vector must have at least three draws")
			}
			for i, expected := range v.Uint64 {
				if got := strconv.FormatUint(rng.Uint64(), 10); got != expected {
					t.Fatalf("draw %d: got %s, want %s", i, got, expected)
				}
			}
		})
	}
}

func TestC001Vectors(t *testing.T) {
	for _, v := range readVectors(t, "../../../testdata/c001-stream-vectors.json", 4) {
		t.Run(v.Label, func(t *testing.T) {
			label, err := Label(v.Seed, v.Phase, v.Scope, v.CanonicalID)
			if err != nil || label != v.Label {
				t.Fatalf("label: got %q, %v; want %q", label, err, v.Label)
			}
			if len(v.Uint64) != 4 || len(v.Uniform) != 4 {
				t.Fatal("c001 vector must have four raw and four uniform draws")
			}
			raw, uniform := New(label), New(label)
			for i := range 4 {
				if got := strconv.FormatUint(raw.Uint64(), 10); got != v.Uint64[i] {
					t.Fatalf("raw draw %d: got %s, want %s", i, got, v.Uint64[i])
				}
				if got := uniform.Uniform(); math.Float64bits(got) != math.Float64bits(v.Uniform[i]) {
					t.Fatalf("uniform draw %d: got %.17g, want %.17g", i, got, v.Uniform[i])
				}
			}
		})
	}
}

func TestLabelValidation(t *testing.T) {
	for _, tc := range []struct{ name, phase, scope, id string }{
		{"bad phase", "unknown", "probe", "0"}, {"padded", "development", "probe", "01"},
		{"bad scope", "development", "unknown", "0"}, {"empty", "development", "probe", ""},
		{"unicode", "development", "probe", "١"}, {"signed", "development", "probe", "+1"},
		{"newline", "development", "probe", "1\n"}, {"space", "development", "probe", " 1"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := Label(1, tc.phase, tc.scope, tc.id); err == nil {
				t.Fatal("invalid label accepted")
			}
		})
	}
	for _, phase := range []string{"development", "confirmation", "transfer", "ablation"} {
		for _, scope := range []string{"nodes", "arrivals", "classes", "lifetimes", "order", "analysis", "probe", "shard"} {
			if _, err := Label(0, phase, scope, "0"); err != nil {
				t.Fatal(err)
			}
		}
	}
	for _, tc := range []struct {
		seed uint32
		hex  string
	}{{0, "0000000000000000"}, {1, "0100000000000000"}, {math.MaxUint32, "FFFFFFFF00000000"}} {
		label, err := Label(tc.seed, "development", "probe", "123456789012345678901234567890")
		if err != nil || !strings.Contains(label, "|"+tc.hex+"|") {
			t.Fatalf("seed %d: %q %v", tc.seed, label, err)
		}
	}
}

type constantSource struct {
	calls int
	value uint64
}

func (s *constantSource) Uint64() uint64 { s.calls++; return s.value }

func TestBounded(t *testing.T) {
	for _, span := range []uint64{1, 1 << 32, 3, 1<<63 + 1, math.MaxUint64} {
		t.Run(strconv.FormatUint(span, 10), func(t *testing.T) {
			rng := New("bounded")
			for range 100 {
				value, err := rng.Bounded(span)
				if err != nil || value >= span {
					t.Fatalf("bounded %d: %d %v", span, value, err)
				}
			}
		})
	}
}

func TestBoundedCap(t *testing.T) {
	stub := &constantSource{value: math.MaxUint64}
	if _, err := bounded(stub, 0); err == nil || stub.calls != 0 {
		t.Fatalf("zero span: calls=%d, err=%v", stub.calls, err)
	}
	if _, err := bounded(stub, 3); err == nil || stub.calls != 10000 {
		t.Fatalf("cap: calls=%d, err=%v", stub.calls, err)
	}
	for _, span := range []uint64{1, 1 << 32} {
		stub.calls = 0
		got, err := bounded(stub, span)
		if err != nil || got != math.MaxUint64%span || stub.calls != 1 {
			t.Fatalf("power-of-two span %d: got %d, calls %d, err %v", span, got, stub.calls, err)
		}
	}
}

func TestArmCanonicalID(t *testing.T) {
	for _, tc := range []struct {
		trace             uint64
		scenario, replica int
		want              string
	}{
		{0, 0, 0, "0"}, {100250, 4, 3, "10025043"}, {1, 9, 9, "199"},
	} {
		got, err := ArmCanonicalID(tc.trace, tc.scenario, tc.replica)
		if err != nil || got != tc.want {
			t.Fatalf("canonical ID: got %q %v, want %q", got, err, tc.want)
		}
	}
	for _, tc := range []struct {
		trace             uint64
		scenario, replica int
	}{
		{0, -1, 0}, {0, 10, 0}, {0, 0, -1}, {0, 0, 10}, {math.MaxUint64, 0, 0},
	} {
		if _, err := ArmCanonicalID(tc.trace, tc.scenario, tc.replica); err == nil {
			t.Fatalf("invalid canonical ID accepted: %+v", tc)
		}
	}
	trace := uint64(math.MaxUint64 / 100)
	if _, err := ArmCanonicalID(trace, 1, 5); err != nil {
		t.Fatal(err)
	}
	if _, err := ArmCanonicalID(trace, 1, 6); err == nil {
		t.Fatal("overflowing suffix accepted")
	}
}
