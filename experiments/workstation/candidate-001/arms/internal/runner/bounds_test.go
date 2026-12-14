package runner

import (
	"math"
	"testing"
)

func TestByteCountBounds(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		in   int
		want uint64
	}{{math.MinInt, 0}, {-1, 0}, {0, 0}, {1, 1}, {math.MaxInt, uint64(math.MaxInt)}} {
		if got := byteCount(tc.in); got != tc.want {
			t.Fatalf("byteCount(%d) = %d, want %d", tc.in, got, tc.want)
		}
	}
}

func TestSeed32Bounds(t *testing.T) {
	t.Parallel()
	for _, seed := range []uint64{0, 1, math.MaxUint32} {
		got, err := seed32(seed)
		if err != nil || uint64(got) != seed {
			t.Fatalf("seed32(%d) = %d, %v", seed, got, err)
		}
	}
	for _, seed := range []uint64{math.MaxUint32 + 1, math.MaxUint64} {
		if _, err := seed32(seed); err == nil {
			t.Fatalf("seed32(%d) accepted a seed above math.MaxUint32", seed)
		}
	}
}
