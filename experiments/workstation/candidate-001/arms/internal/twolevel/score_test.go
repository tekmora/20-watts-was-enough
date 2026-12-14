package twolevel

import (
	"math"
	"testing"
)

func TestResourceScoreBounds(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name                 string
		alloc, used, request int64
		want                 int64
	}{
		{"zero capacity", 0, 0, 0, 0},
		{"negative capacity", -1, 0, 0, 0},
		{"request over capacity", 1, 0, 2, 0},
		{"used over remaining", 10, 6, 5, 0},
		{"exactly full", 10, 5, 5, 0},
		{"empty node", 10, 0, 0, MaxScore},
		{"half free", 10, 0, 5, 50},
		{"max capacity empty", math.MaxInt64, 0, 0, MaxScore},
		{"max capacity one request", math.MaxInt64, 0, 1, MaxScore - 1},
	} {
		if got := resourceScore(tc.alloc, tc.used, tc.request); got != tc.want {
			t.Fatalf("%s: resourceScore(%d, %d, %d) = %d, want %d", tc.name, tc.alloc, tc.used, tc.request, got, tc.want)
		}
	}
}
