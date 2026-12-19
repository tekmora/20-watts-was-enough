package driver

import (
	"testing"
	"time"
)

func TestReplicaRetryOrder(t *testing.T) {
	r := testReplica(t, replicaConfig(ArmA1))
	for _, uid := range []string{"z", "a", "removed"} {
		reservations := reservationsFrom(t, handle(t, r, pendingPod(uid), epoch()))
		refuseReservations(t, r, reservations, epoch())
	}
	handle(t, r, PodChange{Kind: PodDeleted, Ref: pendingPod("removed").Ref}, epoch())
	reservations := reservationsFrom(t, handle(t, r, Timer{}, epoch().Add(100*time.Millisecond)))
	check(t, len(reservations) == 4 && reservations[0].PodUID == "a" && reservations[2].PodUID == "z", "retry tie order: %v", reservations)
	check(t, len(r.retries.heap) == 0 && len(r.retries.byUID) == 0, "reprobed heap retained entries")
}
func TestRetryBookUpdates(t *testing.T) {
	b := newRetryBook()
	check(t, b.wake().IsZero(), "empty retry wake")
	b.set("z", epoch())
	b.set("a", epoch())
	b.set("late", epoch().Add(time.Second))
	check(t, b.heap[0].uid == "a", "tie must prefer UID")
	b.set("late", epoch().Add(-time.Second))
	check(t, b.heap[0].uid == "late" && len(b.heap) == 3, "indexed earlier update")
	b.set("late", epoch().Add(time.Second))
	check(t, b.heap[0].uid == "a" && len(b.heap) == 3, "indexed later update")
	for _, uid := range []string{"a", "missing", "late", "z"} {
		b.remove(uid)
	}
	check(t, b.wake().IsZero() && len(b.byUID) == 0, "removed retry indexes")
}
