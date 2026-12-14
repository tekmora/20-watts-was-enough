package wire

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
