package a4

import (
	"errors"
	"reflect"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/latebind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/stream"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/twolevel"
)

var epoch = time.Unix(0, 0)
var unit = res.Resources{CPUm: 1, MemMi: 1, Slots: 1}

type snapshot struct{ full bool }

func (snapshot) Len() int { return 100 }
func (snapshot) Allocatable(int) res.Resources {
	return res.Resources{CPUm: 8, MemMi: 8, Slots: 4}
}
func (s snapshot) Allocated(int) res.Resources {
	if s.full {
		return res.Resources{CPUm: 8, MemMi: 8, Slots: 4}
	}
	return res.Resources{}
}

func TestCandidatesReuseA2(t *testing.T) {
	for _, tc := range []struct {
		name string
		full bool
		want int
	}{
		{name: "rank_three", want: 3}, {name: "no_feasible", full: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			v := snapshot{full: tc.full}
			rng, reference := stream.New("a4-candidates-13"), stream.New("a4-candidates-13")
			got, err := Candidates(rng, v, unit, 1, 0.1, 3)
			if err != nil {
				t.Fatal(err)
			}
			nodes, err := twolevel.Sample(reference, v, unit, 1, 0.1)
			if err != nil {
				t.Fatal(err)
			}
			want, err := twolevel.Rank(reference, v, unit, nodes, 3)
			if err != nil || !reflect.DeepEqual(got, want) || len(got) != tc.want {
				t.Fatalf("A2 composition %v want %v: %v", got, want, err)
			}
			if rng.Uint64() != reference.Uint64() {
				t.Fatal("second sampling/ranking stream consumed")
			}
		})
	}
}

type failedSource struct{ cause error }

func (f failedSource) Bounded(uint64) (uint64, error) { return 0, f.cause }

func TestCandidatesValidation(t *testing.T) {
	for _, tc := range []struct {
		name string
		m    int
		cp   float64
	}{
		{name: "zero_m", cp: 1}, {name: "wrong_m", m: 2, cp: 1},
		{name: "invalid_fraction", m: 3},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := Candidates(stream.New("bad"), snapshot{}, unit, tc.cp, 1, tc.m); err == nil {
				t.Fatal("invalid selection accepted")
			}
		})
	}
	cause := errors.New("bounded source failed")
	if _, err := Candidates(failedSource{cause: cause}, snapshot{}, unit, 1, 1, 3); !errors.Is(err, cause) {
		t.Fatalf("lost source error %v", err)
	}
	if _, err := Candidates(nil, snapshot{}, unit, 1, 1, 3); err == nil {
		t.Fatal("nil source")
	}
}

func newReplica(t *testing.T) *Replica {
	t.Helper()
	r, err := New(bind.Pod{Ref: bind.PodRef{UID: "pod"}, Req: unit, Deadline: epoch.Add(time.Hour)}, epoch)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func requireNoError(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func requireSuccess(t *testing.T, ok bool, err error) {
	t.Helper()
	requireNoError(t, err)
	if !ok {
		t.Fatal("expected successful operation")
	}
}

func requireActions(t *testing.T, actions []latebind.Action, want []latebind.Kind) {
	t.Helper()
	kinds := make([]latebind.Kind, len(actions))
	// All callers supply a single event's at-most-four actions.
	for i, action := range actions {
		kinds[i] = action.Kind
	}
	if !reflect.DeepEqual(kinds, want) {
		t.Fatalf("actions %v want %v", kinds, want)
	}
}

func TestReplicaCommitsThroughLatebind(t *testing.T) {
	r := newReplica(t)
	rng := stream.New("a4-replica-13")
	attempt, err := r.Probe(rng, snapshot{}, 1, 0.1, 1, epoch)
	if err != nil || len(attempt.Reservations) != 3 || len(attempt.Actions) != 0 {
		t.Fatalf("ranked reservations %v %v", attempt, err)
	}
	o := agent.Offer{ID: "offer", Reservation: attempt.Reservations[1], Expires: epoch.Add(2 * time.Second)}
	actions := r.OnOffer(o, epoch)
	requireActions(t, actions, []latebind.Kind{latebind.Accept, latebind.Cancel, latebind.Cancel})
	if actions[0].Reservation != o.Reservation {
		t.Fatal("first late-binding offer did not win")
	}
	actions, err = r.OnAccepted(o.ID, true, epoch)
	requireNoError(t, err)
	requireActions(t, actions, []latebind.Kind{latebind.Bind})
	actions, err = r.OnBindOutcome(bind.Outcome{Class: bind.Timeout}, epoch)
	requireNoError(t, err)
	requireActions(t, actions, []latebind.Kind{latebind.Reconcile})
	actions, err = r.OnReconciled(bind.Unbound, epoch)
	requireNoError(t, err)
	requireActions(t, actions, []latebind.Kind{latebind.Release, latebind.Requeue})
	if actions[1].At != epoch.Add(100*time.Millisecond) || r.Counters() != (bind.Counters{AmbiguousUnbound: 1}) {
		t.Fatal("R21 schedule/accounting")
	}
	if _, err := r.Probe(rng, snapshot{}, 1, 0.1, 2, epoch); err == nil {
		t.Fatal("early R4 retry")
	}
	next, err := r.Probe(rng, snapshot{}, 1, 0.1, 2, actions[1].At)
	requireNoError(t, err)
	if len(next.Reservations) != 3 {
		t.Fatal("R21 did not permit next attempt")
	}
}

func TestReplicaNoReprobeWhileLive(t *testing.T) {
	r := newReplica(t)
	rng, reference := stream.New("a4-live-13"), stream.New("a4-live-13")
	if _, err := r.Probe(rng, snapshot{}, 1, 0.1, 1, epoch); err != nil {
		t.Fatal(err)
	}
	if _, err := Candidates(reference, snapshot{}, unit, 1, 0.1, 3); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Probe(rng, snapshot{}, 1, 0.1, 2, epoch.Add(time.Minute)); err == nil {
		t.Fatal("R14 live reservations re-probed")
	}
	if rng.Uint64() != reference.Uint64() {
		t.Fatal("R14 consumed a new sample while reservations live")
	}
}

func TestReplicaEmptySampleUsesR4(t *testing.T) {
	r := newReplica(t)
	now := epoch
	for attempt := 1; attempt <= 10; attempt++ {
		got, err := r.Probe(stream.New("a4-full-13"), snapshot{full: true}, 1, 1, attempt, now)
		if err != nil || len(got.Reservations) != 0 || len(got.Actions) != 1 {
			t.Fatalf("empty attempt %v %v", got, err)
		}
		if attempt == 10 {
			if got.Actions[0].Kind != latebind.Pending {
				t.Fatal("attempt bound did not settle pending")
			}
			break
		}
		if got.Actions[0].Kind != latebind.Requeue || !got.Actions[0].At.After(now) {
			t.Fatal("empty sample bypassed R4")
		}
		now = got.Actions[0].At
	}
	if _, err := New(bind.Pod{}, epoch); err == nil {
		t.Fatal("invalid pod accepted")
	}
}
