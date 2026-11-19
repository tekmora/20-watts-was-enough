package bind

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
)

type getFunc func(context.Context, PodRef) (PodState, error)

func (f getFunc) Get(ctx context.Context, pod PodRef) (PodState, error) { return f(ctx, pod) }

func TestClassify(t *testing.T) {
	for _, tc := range []struct {
		name  string
		state PodState
		node  string
		want  ReconcileResult
	}{
		{name: "here", state: PodState{Exists: true, NodeName: "n"}, node: "n", want: BoundHere},
		{name: "elsewhere", state: PodState{Exists: true, NodeName: "other"}, node: "n", want: BoundElsewhere},
		{name: "unbound", state: PodState{Exists: true}, node: "n", want: Unbound},
		{name: "gone", node: "n", want: Gone},
		{name: "empty_nodes", state: PodState{Exists: true}, want: Unbound},
		{name: "gone_wins", state: PodState{NodeName: "n"}, node: "n", want: Gone},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := Classify(tc.state, tc.node); got != tc.want {
				t.Fatalf("classify %v, want %v", got, tc.want)
			}
		})
	}
}

func TestReconcile(t *testing.T) {
	for _, tc := range []struct {
		name  string
		state PodState
		cause error
		want  ReconcileResult
	}{
		{name: "here", state: PodState{Exists: true, NodeName: "n"}, want: BoundHere},
		{name: "elsewhere", state: PodState{Exists: true, NodeName: "other"}, want: BoundElsewhere},
		{name: "unbound", state: PodState{Exists: true}, want: Unbound},
		{name: "gone", want: Gone},
		{name: "failure", cause: errors.New("get failed"), want: Unresolved},
		{name: "timeout", cause: context.DeadlineExceeded, want: Unresolved},
	} {
		t.Run(tc.name, func(t *testing.T) {
			getter := getFunc(func(ctx context.Context, pod PodRef) (PodState, error) {
				deadline, ok := ctx.Deadline()
				if !ok || time.Until(deadline) > 2*time.Second {
					t.Fatal("missing two-second deadline")
				}
				return tc.state, tc.cause
			})
			got, err := Reconcile(context.Background(), getter, PodRef{UID: "u"}, "n")
			if got != tc.want || (err != nil) != (tc.cause != nil) {
				t.Fatalf("reconcile %v %v", got, err)
			}
			if tc.cause != nil && !errors.Is(err, tc.cause) {
				t.Fatal("lost cause")
			}
		})
	}
}

func TestReconcileDeadlineAndInvalid(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	parent, _ := ctx.Deadline()
	getter := getFunc(func(child context.Context, pod PodRef) (PodState, error) {
		deadline, ok := child.Deadline()
		if !ok || deadline != parent {
			t.Fatal("did not preserve earlier deadline")
		}
		return PodState{Exists: true, NodeName: "n"}, nil
	})
	if _, err := Reconcile(ctx, getter, PodRef{}, "n"); err != nil {
		t.Fatal(err)
	}
	cancel()
	if got, err := Reconcile(ctx, getter, PodRef{}, "n"); got != Unresolved || !errors.Is(err, context.Canceled) {
		t.Fatalf("cancel %v %v", got, err)
	}
	if _, err := Reconcile(nil, getter, PodRef{}, "n"); err == nil {
		t.Fatal("nil context")
	}
	if _, err := Reconcile(ctx, nil, PodRef{}, "n"); err == nil {
		t.Fatal("nil getter")
	}
	if _, err := Reconcile(ctx, getter, PodRef{}, ""); err == nil {
		t.Fatal("empty node")
	}
}

func TestInterpret(t *testing.T) {
	for _, tc := range []struct {
		name                                               string
		out                                                Outcome
		rec                                                ReconcileResult
		status                                             Status
		release, api, accepted, elsewhere, unbound, parked bool
	}{
		{name: "created", out: Outcome{Class: Created}, status: Placed, accepted: true},
		{name: "conflict", out: Outcome{Class: Conflict}, status: Stopped409, release: true, api: true},
		{name: "404", out: Outcome{Class: NotFound}, status: Dropped, release: true, api: true},
		{name: "rejected", out: Outcome{Class: Rejected, Code: 500}, status: Retry, release: true, api: true},
		{name: "here", out: Outcome{Class: Timeout}, rec: BoundHere, status: Placed, accepted: true},
		{name: "elsewhere", out: Outcome{Class: Timeout}, rec: BoundElsewhere, status: FinishedElsewhere, release: true, elsewhere: true},
		{name: "unbound", out: Outcome{Class: Timeout}, rec: Unbound, status: Retry, release: true, unbound: true},
		{name: "unresolved", out: Outcome{Class: Timeout}, rec: Unresolved, status: Parked, parked: true},
		{name: "gone", out: Outcome{Class: Timeout}, rec: Gone, status: Dropped, release: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			results := []ReconcileResult{tc.rec}
			if tc.out.Class != Timeout {
				results = []ReconcileResult{BoundHere, BoundElsewhere, Unbound, Gone, Unresolved}
			}
			for _, result := range results {
				d, err := Interpret(tc.out, result)
				if err != nil || d != (Decision{Status: tc.status, Release: tc.release, APIRejected: tc.api, Accepted: tc.accepted, AmbiguousElsewhere: tc.elsewhere, AmbiguousUnbound: tc.unbound, AmbiguousParked: tc.parked}) {
					t.Fatalf("decision for reconcile %v: %v %v", result, d, err)
				}
			}
		})
	}
	for _, out := range []Outcome{{}, {Class: Rejected, Code: 201}, {Class: Rejected, Code: 409}, {Class: Rejected, Code: 404}, {Class: Rejected, Code: 0}, {Class: Timeout}} {
		if d, err := Interpret(out, 0); err == nil || d.AmbiguousParked {
			t.Fatalf("accepted invalid %v", out)
		}
	}
}

func TestCountersAndPod(t *testing.T) {
	var c Counters
	if c.Kappa() != 0 {
		t.Fatal("empty kappa")
	}
	c.Record(Decision{Accepted: true})
	c.Record(Decision{APIRejected: true})
	c.Record(Decision{AmbiguousElsewhere: true})
	c.Record(Decision{AmbiguousUnbound: true})
	c.Record(Decision{AmbiguousParked: true})
	if c.Kappa() != 1000 || c.AmbiguousElsewhere != 1 || c.AmbiguousUnbound != 1 || c.AmbiguousParked != 1 {
		t.Fatalf("counts %v", c)
	}
	now := time.Unix(0, 0)
	p := Pod{Ref: PodRef{UID: "u"}, Req: res.Resources{CPUm: 1, MemMi: 1, Slots: 1}, Deadline: now.Add(time.Hour)}
	if err := p.Validate(now); err != nil {
		t.Fatal(err)
	}
	for _, change := range []func(*Pod){func(p *Pod) { p.Ref.UID = "" }, func(p *Pod) { p.Owner = -1 }, func(p *Pod) { p.Deadline = now }, func(p *Pod) { p.Req.CPUm = 0 }} {
		bad := p
		change(&bad)
		if err := bad.Validate(now); err == nil {
			t.Fatalf("accepted %v", bad)
		}
	}
}
