package a4

import (
	"fmt"
	"math"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/owner"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/sample"
)

// PodState is the replica driver's UID-indexed state snapshot. R4 backoff and
// live abstained reservations set none of these terminal/parked flags.
type PodState struct {
	UID                                        string
	Class                                      int
	Bound, Dropped, Finished, ParkedUnresolved bool
}

// Pending counts currently owned, eligible pods by class (R16). live is the
// sorted unique replica set returned by owner.Live. Every class saturates
// independently at 65535; no owner means no contribution.
func Pending(replica int, live []int, pods []PodState, classCount int) ([]uint16, error) {
	if err := pendingDimensions(replica, live, pods, classCount); err != nil {
		return nil, fmt.Errorf("a4 pending: %w", err)
	}
	counts := make([]uint16, classCount)
	seen := make(map[string]bool, len(pods))
	// pendingDimensions bounds pods and classes by sample.MaxNodes.
	for _, p := range pods {
		if err := validatePodState(p, seen, classCount); err != nil {
			return nil, fmt.Errorf("a4 pending: %w", err)
		}
		seen[p.UID] = true
		if !p.pending() {
			continue
		}
		id, ok := owner.Owner(p.UID, live)
		if ok && id == replica && counts[p.Class] < math.MaxUint16 {
			counts[p.Class]++
		}
	}
	return counts, nil
}

func validatePodState(p PodState, seen map[string]bool, classes int) error {
	if p.UID == "" || seen[p.UID] {
		return fmt.Errorf("pending pod: missing/duplicate UID")
	}
	if p.Class < 0 || p.Class >= classes {
		return fmt.Errorf("pending pod: invalid class %d", p.Class)
	}
	return nil
}

func (p PodState) pending() bool {
	return !p.Bound && !p.Dropped && !p.Finished && !p.ParkedUnresolved
}

func pendingDimensions(replica int, live []int, pods []PodState, classes int) error {
	if replica < 0 || replica >= sample.MaxNodes || classes < 1 || classes > sample.MaxNodes {
		return fmt.Errorf("pending dimensions: invalid replica or class count")
	}
	if len(pods) > sample.MaxNodes || len(live) > sample.MaxNodes {
		return fmt.Errorf("pending dimensions: pod/live-set storage bound exceeded")
	}
	if err := validateLive(live); err != nil {
		return fmt.Errorf("pending dimensions: %w", err)
	}
	return nil
}

func validateLive(live []int) error {
	// pendingDimensions bounds the live set by sample.MaxNodes.
	for i, id := range live {
		if id < 0 || id >= sample.MaxNodes {
			return fmt.Errorf("pending live set: invalid replica %d", id)
		}
		if i > 0 && id <= live[i-1] {
			return fmt.Errorf("pending live set: require sorted unique replicas")
		}
	}
	return nil
}
