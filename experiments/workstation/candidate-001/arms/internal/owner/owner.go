// Package owner implements replica pod ownership. See
// experiments/candidates/001-adaptive-topology.md, Cluster-placement track, Arms.
// This is NO_RESULT development code; it supplies no scientific evidence.
package owner

import (
	"hash/fnv"
	"slices"
	"time"
)

// Lease is the replica-indexed renewal snapshot, without Kubernetes client types.
type Lease struct {
	Replica   int
	RenewTime time.Time
	Duration  time.Duration
}

// Live returns unique live replicas in index order, including exact expiry.
func Live(leases []Lease, now time.Time) []int {
	live := make([]int, 0, len(leases))
	for _, lease := range leases {
		if !lease.RenewTime.Add(lease.Duration).Before(now) {
			live = append(live, lease.Replica)
		}
	}
	slices.Sort(live)
	return slices.Compact(live)
}

// Owner hashes UID bytes into a sorted live set returned by Live.
// No live replica means there is no owner; no leader election is involved.
func Owner(uid string, live []int) (int, bool) {
	if len(live) == 0 {
		return 0, false
	}
	hash := fnv.New64a()
	if _, err := hash.Write([]byte(uid)); err != nil {
		// Unreachable: hash.Hash.Write is documented to never return an error.
		return 0, false
	}
	return live[hash.Sum64()%uint64(len(live))], true
}
