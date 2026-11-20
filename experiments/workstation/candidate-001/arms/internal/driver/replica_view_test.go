package driver

import (
	"math"
	"slices"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/a4"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/stream"
)

func TestReplicaViewAssumedObserved(t *testing.T) {
	r := testReplica(t, rankedConfig(ArmA2))
	call := startCommit(t, r, "pod", epoch())
	f := &commitExecutor{outcome: bind.Outcome{Class: bind.Created}}
	done := f.execute(call)
	node := done.Result.Node
	check(t, r.view.Allocated(node) == (res.Resources{}), "in-flight job assumed early")
	handle(t, r, done, epoch())
	check(t, r.view.Allocated(node) == resources(1), "assumed missing")
	e := pendingPod("pod")
	e.Kind, e.Node = PodBound, node
	handle(t, r, e, epoch())
	check(t, r.view.Allocated(node) == resources(1) && len(r.view.assumed) == 0, "assumed double counted after Bound")
	handle(t, r, e, epoch())
	check(t, r.view.Allocated(node) == resources(1), "repeated Bound doubled view")
	handle(t, r, PodChange{Kind: PodDeleted, Ref: e.Ref}, epoch())
	check(t, r.view.Allocated(node) == (res.Resources{}), "Deleted did not subtract stored Req")
}
func TestReplicaViewUntrackedHeld(t *testing.T) {
	r := testReplica(t, rankedConfig(ArmA2))
	e := pendingPod("untracked")
	e.Kind, e.Node = PodBound, 0
	handle(t, r, e, epoch())
	check(t, r.view.Allocated(0) == e.Req && r.Counters().PodsTracked == 0, "untracked Bound ignored")
	c := startCommit(t, r, "pod", epoch())
	e = pendingPod("pod")
	e.Kind, e.Node = PodBound, c.Ranked[0]
	handle(t, r, e, epoch())
	check(t, r.Counters().EventsHeld == 1 && r.view.Allocated(e.Node) == e.Req, "view held behind job")
	handle(t, r, PodChange{Kind: PodDeleted, Ref: e.Ref}, epoch())
	check(t, r.view.Allocated(e.Node) == (res.Resources{}), "held Deleted ignored view")
	f := &commitExecutor{outcome: bind.Outcome{Class: bind.Created}}
	handle(t, r, f.execute(c), epoch())
	check(t, len(r.view.assumed) == 0 && len(r.view.observed) == 1, "settle replayed held view events")
}
func TestReplicaViewCapAndMove(t *testing.T) {
	cfg := rankedConfig(ArmA2)
	cfg.MaxPods = 1
	r := testReplica(t, cfg)
	e := pendingPod("one")
	e.Kind, e.Node = PodBound, 0
	handle(t, r, e, epoch())
	other := e
	other.Ref.UID, other.Node = "two", 1
	handle(t, r, other, epoch())
	check(t, r.Counters().ViewRefused == 1 && r.view.Allocated(1) == (res.Resources{}), "view cap failed")
	e.Node, e.Req = 2, resources(2)
	handle(t, r, e, epoch())
	check(t, r.view.Allocated(0) == (res.Resources{}) && r.view.Allocated(2) == resources(2), "existing UID not replaced at cap")
	handle(t, r, PodChange{Kind: PodDeleted, Ref: e.Ref}, epoch())
	handle(t, r, other, epoch())
	check(t, r.view.Allocated(1) == other.Req && len(r.view.observed) == 1, "cap did not recover")
}
func TestReplicaViewTerminalRemoval(t *testing.T) {
	r := testReplica(t, rankedConfig(ArmA2))
	node, id := parkedA2(t, r, "pod")
	e := pendingPod("pod")
	e.Kind, e.Node = PodBound, (node+1)%len(r.cfg.Nodes)
	releaseFor(t, handle(t, r, e, epoch()), r, node, id, "binding_completion")
	check(t, r.view.Allocated(node) == (res.Resources{}) && r.view.Allocated(e.Node) == e.Req, "terminal assumed removal")
}
func TestReplicaViewExactBoundary(t *testing.T) {
	r := testReplica(t, rankedConfig(ArmA2))
	e := pendingPod("filled")
	e.Kind, e.Node = PodBound, 0
	e.Req = r.cfg.Nodes[0].Allocatable
	handle(t, r, e, epoch())
	nodes, err := a4.Candidates(stream.New("boundary"), r.view, resources(1), 1, 1, 3)
	check(t, err == nil && !slices.Contains(nodes, 0), "filled node eligible: %v %v", nodes, err)
	check(t, r.view.Allocated(0) == r.view.Allocatable(0), "boundary debit")
}
func TestReplicaViewArithmeticErrors(t *testing.T) {
	t.Run("overflow", func(t *testing.T) {
		r := testReplica(t, rankedConfig(ArmA2))
		e := pendingPod("one")
		e.Kind, e.Req = PodBound, res.Resources{CPUm: math.MaxInt64, MemMi: 1, Slots: 1}
		handle(t, r, e, epoch())
		e.Ref.UID, e.Req = "two", resources(1)
		effects, err := r.Handle(e, epoch().Add(time.Millisecond))
		check(t, err != nil && len(effects) == 0, "overflow not returned")
	})
	t.Run("underflow", func(t *testing.T) {
		r := testReplica(t, rankedConfig(ArmA2))
		e := pendingPod("pod")
		e.Kind = PodBound
		handle(t, r, e, epoch())
		r.view.allocated[0] = res.Resources{}
		effects, err := r.Handle(PodChange{Kind: PodDeleted, Ref: e.Ref}, epoch())
		check(t, err != nil && len(effects) == 0, "underflow not returned")
	})
}

func TestReplicaViewHeldAtCap(t *testing.T) {
	cfg := rankedConfig(ArmA2)
	cfg.MaxPods = 1
	r := testReplica(t, cfg)
	e := pendingPod("untracked")
	e.Kind = PodBound
	handle(t, r, e, epoch())
	c := startCommit(t, r, "tracked", epoch())
	e = pendingPod("tracked")
	e.Kind, e.Node = PodBound, c.Ranked[0]
	handle(t, r, e, epoch())
	check(t, r.Counters().ViewRefused == 1, "cap fixture not refused")
	f := &commitExecutor{outcome: bind.Outcome{Class: bind.Created}}
	handle(t, r, f.execute(c), epoch())
	check(t, len(r.view.assumed) == 0 && r.Counters().PodsTracked == 0, "held refused Bound left stale assumption")
}
