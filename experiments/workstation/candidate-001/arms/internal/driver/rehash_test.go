// R38 bounded rehash evidence; NO_RESULT development code.
package driver

import (
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/owner"
	"testing"
	"time"
)

func TestRehashLogCap(t *testing.T) {
	cfg := replicaConfig(ArmA1)
	cfg.RehashLogMax = 64
	r, err := NewReplica(cfg)
	check(t, err == nil, "replica: %v", err)
	for i := 0; i < 65; i++ {
		at := epoch().Add(time.Duration(i) * time.Millisecond)
		leases := []owner.Lease{{Replica: i % 2, RenewTime: at, Duration: time.Minute}}
		handle(t, r, Leases{Leases: leases}, at)
	}
	got := r.Counters()
	check(t, len(got.RehashLog) == 64 && got.RehashLogDropped == 1, "rehash cap: %+v", got)
	check(t, got.RehashLog[63].At.Equal(epoch().Add(63*time.Millisecond)), "64th timestamp: %+v", got.RehashLog[63])
	check(t, len(got.RehashLog[63].Live) == 1 && got.RehashLog[63].Live[0] == 1, "64th live: %+v", got.RehashLog[63])
	got.RehashLog[0].Live[0] = 99
	check(t, r.Counters().RehashLog[0].Live[0] == 0, "snapshot aliases driver")
}
