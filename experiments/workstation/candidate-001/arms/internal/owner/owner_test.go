package owner

import (
	"reflect"
	"slices"
	"testing"
	"time"
)

func TestLive(t *testing.T) {
	now := time.Unix(100, 0)
	for _, tc := range []struct {
		name   string
		leases []Lease
		want   []int
	}{
		{"none", nil, []int{}},
		{"expiry", []Lease{{Replica: 0, RenewTime: now.Add(-time.Second), Duration: time.Second}}, []int{0}},
		{"past expiry", []Lease{{Replica: 0, RenewTime: now.Add(-time.Second - time.Nanosecond), Duration: time.Second}}, []int{}},
		{"four sorted", []Lease{
			{Replica: 3, RenewTime: now, Duration: time.Second}, {Replica: 0, RenewTime: now, Duration: time.Second},
			{Replica: 2, RenewTime: now, Duration: time.Second}, {Replica: 1, RenewTime: now, Duration: time.Second},
			{Replica: 2, RenewTime: now, Duration: time.Second},
		}, []int{0, 1, 2, 3}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			original := slices.Clone(tc.leases)
			if got := Live(tc.leases, now); !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("live=%v, want %v", got, tc.want)
			}
			if !reflect.DeepEqual(tc.leases, original) {
				t.Fatal("Live changed input leases")
			}
		})
	}
}

func uidHash(uid string) uint64 {
	hash := uint64(14695981039346656037)
	for i := range len(uid) {
		hash = (hash ^ uint64(uid[i])) * 1099511628211
	}
	return hash
}

func TestOwner(t *testing.T) {
	if _, ok := Owner("pod", nil); ok {
		t.Fatal("empty live set has an owner")
	}
	if got, ok := Owner("pod", []int{3}); !ok || got != 3 {
		t.Fatalf("singleton: %d %t", got, ok)
	}
	live := []int{0, 1, 2, 3}
	for _, uid := range []string{"", "a", "pod-uid-123", "pod-λ"} {
		t.Run(uid, func(t *testing.T) {
			got, ok := Owner(uid, live)
			want := live[uidHash(uid)%uint64(len(live))]
			if !ok || got != want {
				t.Fatalf("owner: %d %t, want %d", got, ok, want)
			}
			checkStableAndDrop(t, uid, live, got)
		})
	}
}

func checkStableAndDrop(t *testing.T, uid string, live []int, got int) {
	t.Helper()
	if again, _ := Owner(uid, live); again != got {
		t.Fatal("owner is unstable")
	}
	remaining := slices.Delete(slices.Clone(live), got, got+1)
	next, ok := Owner(uid, remaining)
	if !ok || next == got || next != remaining[uidHash(uid)%3] {
		t.Fatalf("drop owner %d: next=%d %t", got, next, ok)
	}
}
