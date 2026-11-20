package driver

import (
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/multibind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/wire"
)

func parkedA2(t *testing.T, r *Replica, uid string) (int, string) {
	t.Helper()
	c := startCommit(t, r, uid, epoch())
	f := &commitExecutor{outcome: bind.Outcome{Class: bind.Timeout}, getErr: errors.New("GET unavailable")}
	done := f.execute(c)
	check(t, done.Err == nil && done.Result.Kind == multibind.Unresolved, "park completion: %v", done)
	check(t, len(handle(t, r, done, epoch())) == 0 && r.Counters().ParkedEntries == 1, "park effects")
	return done.Result.Node, done.Result.ReservationID
}
func releaseFor(t *testing.T, effects []Effect, r *Replica, node int, id, reason string) {
	t.Helper()
	check(t, len(effects) > 0, "missing release")
	s, msg := decoded[wire.Release](t, effects[0])
	check(t, s.Peer == r.cfg.AgentPeers[node%4] && msg.ID == id && s.Envelope.ID == id && msg.Reason == reason, "parked release route/identity: %v %v", s, msg)
}
func TestReplicaA2ParkedWatch(t *testing.T) {
	for _, name := range []string{"here", "elsewhere", "pending", "deleted", "deadline"} {
		t.Run(name, func(t *testing.T) { checkA2ParkedWatch(t, name) })
	}
}
func checkA2ParkedWatch(t *testing.T, name string) {
	t.Helper()
	r := testReplica(t, rankedConfig(ArmA2))
	node, id := parkedA2(t, r, "pod")
	event := pendingPod("pod")
	event.Kind, event.Node = PodBound, node
	now := epoch()
	var ev Event = event
	switch name {
	case "elsewhere":
		event.Node = (node + 1) % len(r.cfg.Nodes)
		ev = event
	case "pending":
		ev = pendingPod("pod")
	case "deleted":
		event.Kind = PodDeleted
		ev = event
	case "deadline":
		ev, now = Timer{}, r.cfg.CellDeadline
	}
	effects := handle(t, r, ev, now)
	c := r.Counters()
	if name == "here" {
		check(t, len(effects) == 0 && c.PlacedA2 == 1 && c.Bind.Accepted == 1, "parked bound: %v", c)
		check(t, r.view.Allocated(node) == resources(1), "bound not counted once")
		return
	}
	reason := "binding_completion"
	if name == "deadline" {
		reason = "cell_deadline"
	}
	releaseFor(t, effects, r, node, id, reason)
	check(t, (c.Elsewhere == 1) == (name == "elsewhere"), "elsewhere count")
	check(t, (c.PendingDeadline == 1) == (name == "deadline"), "deadline count")
	check(t, (c.Requeues == 1) == (name == "pending"), "pending retry count")
	check(t, (c.Dropped == 1) == (name == "deleted"), "deleted completion")
	check(t, r.view.Allocated(node) == (res.Resources{}), "terminal/retry retained assumption")
}
func TestReplicaA2ParkedOwnership(t *testing.T) {
	r := testReplica(t, rankedConfig(ArmA2))
	uid := ownershipUID(t, 1)
	node, id := parkedA2(t, r, uid)
	check(t, len(handle(t, r, twoLeases(), epoch())) == 0, "ownership loss released parked A2")
	check(t, r.pods[uid].phase == replicaParked && r.Counters().ReleasesSent == 0, "parked state lost")
	ev := pendingPod(uid)
	ev.Kind, ev.Node = PodBound, (node+1)%len(r.cfg.Nodes)
	releaseFor(t, handle(t, r, ev, epoch()), r, node, id, "binding_completion")
	check(t, r.Counters().Elsewhere == 1, "unowned parked watch not observed")
}
func TestReplicaA2RecorderMisuse(t *testing.T) {
	t.Run("Admit", func(t *testing.T) {
		r := testReplica(t, rankedConfig(ArmA2))
		parkedA2(t, r, "pod")
		recorder := &replicaRecorder{role: r, pod: r.pods["pod"]}
		ok, err := recorder.Admit(agent.Reservation{}, epoch())
		check(t, !ok && err != nil && recorder.err != nil && r.Counters().InternalErrors == 1, "recorder admitted")
	})
	t.Run("foreign id through Handle", func(t *testing.T) {
		r := testReplica(t, rankedConfig(ArmA2))
		c := startCommit(t, r, "pod", epoch())
		f := &commitExecutor{outcome: bind.Outcome{Class: bind.Timeout}, getErr: errors.New("GET unavailable")}
		done := f.execute(c)
		done.Result.ReservationID += "/foreign"
		handle(t, r, done, epoch())
		effects, err := r.Handle(pendingPod("pod"), epoch())
		check(t, err != nil && len(effects) == 0 && r.Counters().InternalErrors == 1, "foreign recorder id accepted: %v", err)
	})
}
func TestReplicaA2ClosedRelease(t *testing.T) {
	r := testReplica(t, rankedConfig(ArmA2))
	node, id := parkedA2(t, r, "pod")
	handle(t, r, PeerClosed{Peer: r.cfg.AgentPeers[node%4]}, epoch())
	check(t, r.Counters().ReleasesSent == 0 && r.Counters().MessagesUndeliverable == 0, "close resolved A2")
	check(t, len(handle(t, r, Timer{}, r.cfg.CellDeadline)) == 0, "closed agent got release")
	check(t, id != "" && r.Counters().MessagesUndeliverable == 1 && r.Counters().PendingDeadline == 1, "closed release accounting")
}
func TestReplicaA2DeadlineCalls(t *testing.T) {
	cfg := rankedConfig(ArmA2)
	cfg.MaxCalls = 1
	r := testReplica(t, cfg)
	first := startCommit(t, r, "first", epoch())
	handle(t, r, pendingPod("second"), epoch())
	handle(t, r, PodChange{Kind: PodDeleted, Ref: pendingPod("second").Ref}, epoch())
	check(t, len(handle(t, r, Timer{}, cfg.CellDeadline)) == 0, "deadline emitted queued commit")
	c := r.Counters()
	check(t, c.CallsDroppedAtDeadline == 1 && c.PendingDeadline == 1 && c.PodsTracked == 1 && r.Wake().IsZero(), "queued deadline: %v", c)
	done := CommitDone{Token: first.Token, Result: multibind.Result{Kind: multibind.Requeue, At: cfg.CellDeadline.Add(time.Second)}}
	handle(t, r, done, cfg.CellDeadline)
	check(t, r.Counters().PendingDeadline == 2 && r.Counters().CommitCalls == 1, "outstanding completion not expired")
}
func TestReplicaA2RetryDeadline(t *testing.T) {
	r := testReplica(t, rankedConfig(ArmA2))
	c := startCommit(t, r, "pod", epoch())
	f := &commitExecutor{reject: true}
	handle(t, r, f.execute(c), epoch())
	handle(t, r, Timer{}, r.cfg.CellDeadline)
	check(t, r.Counters().PendingDeadline == 1 && len(r.retries.heap) == 0, "retry not cleared at deadline")
}
func TestReplicaA2OwnershipRetry(t *testing.T) {
	r := testReplica(t, rankedConfig(ArmA2))
	uid := ownershipUID(t, 1)
	call := startCommit(t, r, uid, epoch())
	f := &commitExecutor{reject: true}
	handle(t, r, twoLeases(), epoch())
	check(t, r.Counters().OwnershipLost == 0, "ownership interrupted job")
	handle(t, r, f.execute(call), epoch())
	check(t, r.Counters().OwnershipLost == 1 && len(r.retries.heap) == 0, "retrying unowned pod kept")
	call = commitFrom(t, handle(t, r, Timer{}, epoch().Add(time.Second+time.Nanosecond)))
	check(t, call.Attempt == 1 && r.Counters().OwnershipGained == 1, "regain did not restart")
}
func TestReplicaA2Exhausted(t *testing.T) {
	r := testReplica(t, rankedConfig(ArmA2))
	c := startCommit(t, r, "pod", epoch())
	f := &commitExecutor{reject: true}
	for attempt := 1; attempt <= 10; attempt++ {
		done := f.execute(c)
		check(t, done.Err == nil, "attempt %d: %v", attempt, done.Err)
		handle(t, r, done, c.Now)
		if attempt < 10 {
			c = commitFrom(t, handle(t, r, Timer{}, r.Wake()))
		}
	}
	check(t, r.Counters().PendingRetries == 1 && r.Counters().CommitCalls == 10, "exhaustion: %v", r.Counters())
}
func TestReplicaA2ResultAtDeadline(t *testing.T) {
	for _, kind := range []multibind.Kind{multibind.Bound, multibind.Pending, multibind.Unresolved} {
		t.Run(fmt.Sprint(kind), func(t *testing.T) {
			r := testReplica(t, rankedConfig(ArmA2))
			c := startCommit(t, r, "pod", epoch())
			f := &commitExecutor{outcome: bind.Outcome{Class: bind.Created}}
			if kind == multibind.Unresolved {
				f.outcome.Class, f.getErr = bind.Timeout, errors.New("GET unavailable")
			}
			done := f.execute(c)
			if kind == multibind.Pending {
				done.Result.Kind = kind
			}
			effects := handle(t, r, done, r.cfg.CellDeadline)
			if kind == multibind.Unresolved {
				assertRelease(t, effects, "cell_deadline")
			}
			check(t, (r.Counters().PlacedA2 == 1) == (kind == multibind.Bound), "late placed count")
			check(t, (r.Counters().PendingDeadline == 1) == (kind != multibind.Bound), "late deadline count")
		})
	}
}

func TestReplicaA2QueuedUnowned(t *testing.T) {
	cfg := rankedConfig(ArmA2)
	cfg.MaxCalls = 1
	r := testReplica(t, cfg)
	first := startCommit(t, r, ownershipUID(t, 0), epoch())
	uid := ownershipUID(t, 1)
	handle(t, r, pendingPod(uid), epoch())
	handle(t, r, twoLeases(), epoch())
	f := &commitExecutor{outcome: bind.Outcome{Class: bind.Created}}
	check(t, len(handle(t, r, f.execute(first), epoch())) == 0, "dispatched unowned queued commit")
	check(t, r.Counters().CommitCalls == 1 && r.Counters().OwnershipLost == 1, "queued ownership counts")
	next := commitFrom(t, handle(t, r, Timer{}, epoch().Add(time.Second+time.Nanosecond)))
	check(t, next.Attempt == 1 && next.Pod == r.pods[uid].a2, "queued ownership regain")
}
