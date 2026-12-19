package driver

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/a4"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/multibind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/owner"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/stream"
)

func rankedConfig(arm Arm) ReplicaConfig {
	c := replicaConfig(ArmA1)
	c.Arm, c.Cp, c.Np = arm, .5, .04
	c.Nodes, c.NodeNames = nil, nil
	for i := 0; i < 200; i++ {
		c.Nodes = append(c.Nodes, agent.Node{Index: i, Allocatable: res.Resources{CPUm: 10, MemMi: 10, Slots: 10}})
		c.NodeNames = append(c.NodeNames, fmt.Sprintf("node-%d", i))
	}
	if arm.contextual() {
		c.Classes, c.Aggregator, c.Epoch = []res.Resources{resources(1), resources(2)}, 20, 9
	}
	return c
}
func commitFrom(t *testing.T, effects []Effect) CommitCall {
	t.Helper()
	check(t, len(effects) == 1, "commit effects: %v", effects)
	c, ok := effects[0].(CommitCall)
	check(t, ok, "expected CommitCall: %v", effects)
	return c
}
func startCommit(t *testing.T, r *Replica, uid string, now time.Time) CommitCall {
	t.Helper()
	return commitFrom(t, handle(t, r, pendingPod(uid), now))
}

type commitExecutor struct {
	outcome         bind.Outcome
	bindErr, getErr error
	exists          bool
	node            string
	reject          bool
	admitted        []agent.Reservation
	releases        []string
}

// Admit supplies deterministic fake admission with no transport.
func (f *commitExecutor) Admit(r agent.Reservation, now time.Time) (bool, error) {
	f.admitted = append(f.admitted, r)
	return !f.reject, nil
}

// Release retains the release identity and reason for assertions.
func (f *commitExecutor) Release(id, reason string, now time.Time) {
	f.releases = append(f.releases, id+":"+reason)
}

// Bind returns the injected authoritative outcome or internal failure.
func (f *commitExecutor) Bind(context.Context, bind.PodRef, string) (bind.Outcome, error) {
	return f.outcome, f.bindErr
}

// Get returns the injected UID-verified state or unresolved GET failure.
func (f *commitExecutor) Get(context.Context, bind.PodRef) (bind.PodState, error) {
	return bind.PodState{Exists: f.exists, NodeName: f.node}, f.getErr
}
func (f *commitExecutor) execute(c CommitCall) CommitDone {
	result, err := multibind.Commit(context.Background(), f, f, f, c.Pod, c.Ranked, c.Attempt, c.Now)
	return CommitDone{Token: c.Token, Result: result, Err: err}
}
func TestReplicaA2SelectionView(t *testing.T) {
	cfg := rankedConfig(ArmA2)
	cfg.Cp, cfg.Np = 1, 1
	for i := range cfg.Nodes {
		cfg.Nodes[i].Allocatable = resources(1)
	}
	r := testReplica(t, cfg)
	now := epoch().Add(17 * time.Millisecond)
	rng := stream.New("replica-test")
	want, err := a4.Candidates(rng, newReplicaView(cfg.Nodes, cfg.MaxPods), resources(1), 1, 1, 3)
	check(t, err == nil, "reference rank: %v", err)
	first := startCommit(t, r, "first", now)
	check(t, first.Attempt == 1 && first.Now.Equal(now) && slices.Equal(first.Ranked, want), "first commit: %v", first)
	fake := &commitExecutor{outcome: bind.Outcome{Class: bind.Created}}
	done := fake.execute(first)
	check(t, done.Err == nil && done.Result.Kind == multibind.Bound, "executor: %v", done)
	handle(t, r, done, now)
	node := done.Result.Node
	check(t, r.view.Allocated(node) == r.view.Allocatable(node), "exact-fill assumption absent")
	want, err = a4.Candidates(rng, r.view, resources(1), 1, 1, 3)
	check(t, err == nil, "second reference: %v", err)
	second := startCommit(t, r, "second", now)
	check(t, slices.Equal(second.Ranked, want) && !slices.Contains(second.Ranked, node), "ranking ignored assumption: %v", second.Ranked)
	check(t, r.Counters().PlacedA2 == 1 && r.Counters().Bind.Accepted == 1, "placement accounting")
}
func TestReplicaA2FIFOTime(t *testing.T) {
	cfg := rankedConfig(ArmA2)
	cfg.MaxCalls = 1
	r := testReplica(t, cfg)
	first := startCommit(t, r, "first", epoch().Add(time.Millisecond))
	check(t, len(handle(t, r, pendingPod("second"), epoch().Add(2*time.Millisecond))) == 0, "cap exceeded")
	check(t, len(handle(t, r, pendingPod("third"), epoch().Add(3*time.Millisecond))) == 0, "FIFO bypass")
	f := &commitExecutor{outcome: bind.Outcome{Class: bind.Created}}
	now := epoch().Add(25 * time.Millisecond)
	second := commitFrom(t, handle(t, r, f.execute(first), now))
	check(t, second.Token == 2 && second.Pod == r.pods["second"].a2 && second.Now.Equal(now), "second dispatch: %v", second)
	check(t, second.Attempt == 1 && r.Counters().CallWaitTotal == 23*time.Millisecond, "queued time accounting")
	now = now.Add(10 * time.Millisecond)
	third := commitFrom(t, handle(t, r, f.execute(second), now))
	check(t, third.Token == 3 && third.Pod == r.pods["third"].a2 && third.Now.Equal(now), "third dispatch: %v", third)
}
func TestReplicaA2CachedCounters(t *testing.T) {
	r := testReplica(t, rankedConfig(ArmA2))
	c := startCommit(t, r, "pod", epoch())
	before := r.Counters()
	f := &commitExecutor{outcome: bind.Outcome{Class: bind.Created}}
	done := f.execute(c)
	check(t, c.Pod.Counters().Accepted == 1, "executor did not advance pod")
	check(t, reflect.DeepEqual(before, r.Counters()), "in-flight counters read worker state")
	handle(t, r, done, epoch())
	check(t, r.Counters().Bind.Accepted == 1 && r.Counters().CommitCalls == 1, "done did not refresh cache")
	handle(t, r, PodChange{Kind: PodDeleted, Ref: pendingPod("pod").Ref}, epoch())
	check(t, r.Counters().Bind.Accepted == 1, "retired counters lost")
}
func TestReplicaA2ResultKinds(t *testing.T) {
	cases := []struct {
		name      string
		kind      multibind.Kind
		counter   string
		phase     replicaPhase
		tombstone bool
	}{
		{"bound", multibind.Bound, "PlacedA2", 0, true},
		{"requeue", multibind.Requeue, "Requeues", replicaRetrying, false},
		{"pending", multibind.Pending, "PendingRetries", 0, true},
		{"dropped", multibind.Dropped, "Dropped", 0, true},
		{"409", multibind.Stopped409, "Stopped409", 0, true},
		{"elsewhere", multibind.Elsewhere, "Elsewhere", 0, true},
		{"unresolved", multibind.Unresolved, "ParkedEntries", replicaParked, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := testReplica(t, rankedConfig(ArmA2))
			c := startCommit(t, r, "pod", epoch())
			done := CommitDone{Token: c.Token, Result: multibind.Result{Kind: tc.kind, Node: c.Ranked[0], At: epoch().Add(100 * time.Millisecond), ReservationID: "r"}}
			check(t, len(handle(t, r, done, epoch())) == 0, "result effects")
			counts := r.Counters()
			check(t, reflect.ValueOf(counts).FieldByName(tc.counter).Uint() == 1, "counter %s: %v", tc.counter, counts)
			check(t, r.pods["pod"].phase == tc.phase && r.pods["pod"].tombstone == tc.tombstone, "result state")
			handle(t, r, done, epoch())
			check(t, r.Counters().CallResultsStale == 1, "duplicate completion accepted")
		})
	}
}
func TestReplicaA2RetryAt(t *testing.T) {
	r := testReplica(t, rankedConfig(ArmA2))
	c := startCommit(t, r, "pod", epoch().Add(7*time.Millisecond))
	f := &commitExecutor{reject: true}
	done := f.execute(c)
	check(t, done.Err == nil && done.Result.Kind == multibind.Requeue && done.Result.At.After(c.Now), "reject completion: %v", done)
	check(t, len(handle(t, r, done, c.Now)) == 0, "retry immediately")
	check(t, r.Wake().Equal(done.Result.At), "retry wake ignored Result.At: %v", r.Wake())
	check(t, len(handle(t, r, Timer{}, done.Result.At.Add(-time.Nanosecond))) == 0, "early retry")
	next := commitFrom(t, handle(t, r, Timer{}, done.Result.At))
	check(t, next.Attempt == 2 && next.Now.Equal(done.Result.At), "retry attempt/time: %v", next)
	handle(t, r, f.execute(next), next.Now)
	check(t, r.Counters().Requeues == 2, "second attempt not valid")
}
func TestReplicaA2BinderErrorFinishes(t *testing.T) {
	r := testReplica(t, rankedConfig(ArmA2))
	uid := ownershipUID(t, 0)
	c := startCommit(t, r, uid, epoch())
	f := &commitExecutor{bindErr: errors.New("broken Binder")}
	done := f.execute(c)
	check(t, done.Err != nil && len(f.releases) == 1, "internal error did not release")
	handle(t, r, done, epoch())
	index, ok := owner.Owner(uid, []int{0, 1})
	check(t, ok && index == 0, "ownership precondition")
	handle(t, r, twoLeases(), epoch())
	handle(t, r, Timer{}, epoch().Add(time.Second))
	handle(t, r, pendingPod(uid), epoch().Add(time.Second))
	cts := r.Counters()
	check(t, cts.InternalErrors == 1 && cts.PendingBinderError == 1 && cts.CommitCalls == 1 && cts.Requeues == 0, "Binder error restarted: %v", cts)
}

func TestReplicaA2ElsewhereCountsAndTombstone(t *testing.T) {
	r := testReplica(t, rankedConfig(ArmA2))
	call := startCommit(t, r, "elsewhere", epoch())
	done := CommitDone{Token: call.Token, Result: multibind.Result{Kind: multibind.Elsewhere}}
	check(t, len(handle(t, r, done, epoch())) == 0, "unexpected effects")
	counts := r.Counters()
	check(t, counts.Elsewhere == 1 && counts.BoundByOther == 1, "elsewhere counters: %v", counts)
	p := r.pods["elsewhere"]
	check(t, p.tombstone && p.phase == 0 && p.call == nil, "unfinished elsewhere record: %+v", p)
}
