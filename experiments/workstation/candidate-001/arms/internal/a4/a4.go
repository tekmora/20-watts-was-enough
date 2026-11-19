// Package a4 composes A2 selection with F4 late-binding offers. See
// experiments/candidates/001-adaptive-topology.md (Cluster-placement track,
// Arms, A4) and experiments/candidates/013-deficit-capability-routing.md
// (State and units). NO_RESULT development code; no scientific evidence.
package a4

import (
	"fmt"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/latebind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/sample"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/twolevel"
)

const RankedCandidates = 3

// Candidates uses the same caller-owned stream for A2 sampling and ranking.
// A4 fixes m=3; fewer feasible candidates are retained without replacement.
func Candidates(rng sample.BoundedSource, view twolevel.View, pod res.Resources, cp, np float64, m int) ([]int, error) {
	if m != RankedCandidates {
		return nil, fmt.Errorf("a4 candidates: require m=3")
	}
	nodes, err := twolevel.Sample(rng, view, pod, cp, np)
	if err != nil {
		return nil, fmt.Errorf("a4 candidates sample: %w", err)
	}
	ranked, err := twolevel.Rank(rng, view, pod, nodes, m)
	if err != nil {
		return nil, fmt.Errorf("a4 candidates rank: %w", err)
	}
	return ranked, nil
}

// Replica owns one pod's existing F4 state machine. All offer, accept,
// reconciliation, cancellation and R4/R5 decisions remain in latebind.
type Replica struct {
	*latebind.Coordinator
	pod bind.Pod
}

func New(pod bind.Pod, now time.Time) (*Replica, error) {
	c, err := latebind.New(pod, now)
	if err != nil {
		return nil, fmt.Errorf("a4 new: %w", err)
	}
	return &Replica{Coordinator: c, pod: pod}, nil
}

// Attempt contains either ranked-node reservations or R4 retry actions.
type Attempt struct {
	Reservations []agent.Reservation
	Actions      []latebind.Action
}

// Probe ranks at most three nodes, then reserves through latebind. Calling
// this while all reservations remain live/abstained fails without re-probing.
func (r *Replica) Probe(rng sample.BoundedSource, view twolevel.View, cp, np float64, attempt int, now time.Time) (Attempt, error) {
	if err := r.Coordinator.CanProbe(attempt, now); err != nil {
		return Attempt{}, fmt.Errorf("a4 probe state: %w", err)
	}
	nodes, err := Candidates(rng, view, r.pod.Req, cp, np, RankedCandidates)
	if err != nil {
		return Attempt{}, fmt.Errorf("a4 probe: %w", err)
	}
	if len(nodes) == 0 {
		actions, err := r.Coordinator.NoCandidates(attempt, now)
		if err != nil {
			return Attempt{}, fmt.Errorf("a4 empty probe: %w", err)
		}
		return Attempt{Actions: actions}, nil
	}
	reservations, err := r.Coordinator.Probe(nodes, attempt, now)
	if err != nil {
		return Attempt{}, fmt.Errorf("a4 reserve: %w", err)
	}
	return Attempt{Reservations: reservations}, nil
}
