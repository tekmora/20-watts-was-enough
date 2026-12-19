package multibind

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/backoff"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
)

var epoch = time.Date(2100, 1, 1, 0, 0, 0, 0, time.UTC)
var unit = res.Resources{CPUm: 1, MemMi: 1, Slots: 1}
var _ AgentClient = (*agent.Agent)(nil)

type binding struct {
	outcomes []bind.Outcome
	calls    []string
	cause    error
}

func (b *binding) Bind(ctx context.Context, pod bind.PodRef, node string) (bind.Outcome, error) {
	if _, ok := ctx.Deadline(); !ok {
		return bind.Outcome{}, fmt.Errorf("fake binding: missing deadline")
	}
	b.calls = append(b.calls, node)
	if len(b.outcomes) == 0 {
		return bind.Outcome{Class: bind.Created}, b.cause
	}
	out := b.outcomes[0]
	b.outcomes = b.outcomes[1:]
	return out, b.cause
}

type getter struct {
	state bind.PodState
	cause error
	calls int
}

func (g *getter) Get(ctx context.Context, pod bind.PodRef) (bind.PodState, error) {
	g.calls++
	return g.state, g.cause
}

type releaseCall struct {
	id, reason string
	now        time.Time
}

type recordingClient struct {
	*agent.Agent
	admits   []agent.Reservation
	releases []releaseCall
}

func (c *recordingClient) Admit(r agent.Reservation, now time.Time) (bool, error) {
	c.admits = append(c.admits, r)
	return c.Agent.Admit(r, now)
}

func (c *recordingClient) Release(id, reason string, now time.Time) {
	c.releases = append(c.releases, releaseCall{id: id, reason: reason, now: now})
	c.Agent.Release(id, reason, now)
}

func setup(t *testing.T) (*Pod, *agent.Agent) {
	t.Helper()
	names := make([]string, 9)
	for i := range names {
		names[i] = fmt.Sprintf("node%d", i)
	}
	p, err := New(bind.Pod{Ref: bind.PodRef{UID: "pod"}, Req: unit, Owner: 1, Deadline: epoch.Add(time.Hour)}, names, epoch)
	if err != nil {
		t.Fatal(err)
	}
	a, err := agent.New(0, []agent.Node{{Index: 0, Allocatable: unit}, {Index: 4, Allocatable: unit}, {Index: 8, Allocatable: unit}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	return p, a
}
func commit(t *testing.T, p *Pod, a AgentClient, b *binding, g *getter, nodes []int, attempt int, now time.Time) Result {
	t.Helper()
	result, err := Commit(context.Background(), a, b, g, p, nodes, attempt, now)
	if err != nil {
		t.Fatal(err)
	}
	return result
}
func occupy(t *testing.T, a *agent.Agent, node int) {
	t.Helper()
	if err := a.ObserveBound(fmt.Sprint(node), node, unit, epoch); err != nil {
		t.Fatal(err)
	}
}
func left(t *testing.T, a *agent.Agent, node int) res.Resources {
	t.Helper()
	r, err := a.Residual(node)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func TestCapacityRejectNextCandidate(t *testing.T) {
	p, a := setup(t)
	occupy(t, a, 0)
	b := &binding{}
	g := &getter{}
	result := commit(t, p, a, b, g, []int{0, 4}, 1, epoch)
	if result.Kind != Bound || result.Node != 4 || len(b.calls) != 1 || b.calls[0] != "node4" {
		t.Fatalf("next candidate %v calls %v", result, b.calls)
	}
	if a.Counters().AgentRejects["capacity"] != 1 || p.Counters().APIRejected != 0 || p.Counters().Accepted != 1 {
		t.Fatal("counts")
	}
	again := commit(t, p, a, b, g, []int{0, 4}, 2, epoch)
	if again != result || len(b.calls) != 1 {
		t.Fatal("rebound placed pod")
	}
}

func TestAllRejectedRequeueAndPending(t *testing.T) {
	for _, tc := range []struct {
		name     string
		nodes    []int
		occupied bool
	}{
		{name: "capacity", nodes: []int{0, 4, 8}, occupied: true}, {name: "no_eligible", nodes: []int{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p, a := setup(t)
			if tc.occupied {
				occupy(t, a, 0)
				occupy(t, a, 4)
				occupy(t, a, 8)
			}
			b, g := &binding{}, &getter{}
			assertRejectedAttempts(t, p, a, b, g, tc.nodes)
			if len(b.calls) != 0 || p.Counters().APIRejected != 0 {
				t.Fatal("capacity/no eligible sent Binding")
			}
		})
	}
}

func TestAuthoritativeOutcomes(t *testing.T) {
	for _, tc := range []struct {
		name  string
		out   bind.Outcome
		want  Kind
		calls int
	}{
		{name: "409", out: bind.Outcome{Class: bind.Conflict}, want: Stopped409, calls: 1},
		{name: "404", out: bind.Outcome{Class: bind.NotFound}, want: Dropped, calls: 1},
		{name: "500_next", out: bind.Outcome{Class: bind.Rejected, Code: 500}, want: Bound, calls: 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p, a := setup(t)
			b := &binding{outcomes: []bind.Outcome{tc.out}}
			g := &getter{}
			result := commit(t, p, a, b, g, []int{0, 4}, 1, epoch)
			if result.Kind != tc.want || len(b.calls) != tc.calls {
				t.Fatalf("result %v calls %v", result, b.calls)
			}
			if left(t, a, 0) != unit {
				t.Fatal("authoritative failure retained debit")
			}
			if p.Counters().APIRejected != 1 {
				t.Fatal("API rejection count")
			}
			if tc.want == Bound && p.Counters().Kappa() != 1000 {
				t.Fatal("kappa")
			}
		})
	}
}

func TestFewerCandidatesAndFinalRejection(t *testing.T) {
	p, a := setup(t)
	if result := commit(t, p, a, &binding{}, &getter{}, []int{8}, 1, epoch); result.Kind != Bound || result.Node != 8 {
		t.Fatalf("single %v", result)
	}
	p, a = setup(t)
	now := epoch
	for attempt := 1; attempt <= 10; attempt++ {
		result := commit(t, p, a, &binding{outcomes: []bind.Outcome{{Class: bind.Rejected, Code: 503}}}, &getter{}, []int{0}, attempt, now)
		if result.Kind == Pending {
			if attempt != 10 {
				t.Fatal("early pending")
			}
			return
		}
		now = result.At
	}
	t.Fatal("attempt 10 not pending")
}

func TestTimeoutReconcile(t *testing.T) {
	for _, tc := range []struct {
		name    string
		state   bind.PodState
		cause   error
		want    Kind
		release bool
		counts  bind.Counters
	}{
		{name: "here", state: bind.PodState{Exists: true, NodeName: "node0"}, want: Bound, counts: bind.Counters{Accepted: 1}},
		{name: "elsewhere", state: bind.PodState{Exists: true, NodeName: "node4"}, want: Elsewhere, release: true, counts: bind.Counters{AmbiguousElsewhere: 1}},
		{name: "gone", want: Dropped, release: true},
		{name: "unbound", state: bind.PodState{Exists: true}, want: Bound, release: true, counts: bind.Counters{Accepted: 1, AmbiguousUnbound: 1}},
		{name: "error", cause: errors.New("get failed"), want: Unresolved, counts: bind.Counters{AmbiguousParked: 1}},
		{name: "timeout", cause: context.DeadlineExceeded, want: Unresolved, counts: bind.Counters{AmbiguousParked: 1}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p, a := setup(t)
			b := &binding{outcomes: []bind.Outcome{{Class: bind.Timeout}}}
			g := &getter{state: tc.state, cause: tc.cause}
			client := &recordingClient{Agent: a}
			result, err := Commit(context.Background(), client, b, g, p, []int{0, 4}, 1, epoch)
			if result.Kind != tc.want || err != nil {
				t.Fatalf("timeout %v %v", result, err)
			}
			calls := 1
			if tc.name == "unbound" {
				calls = 2
			}
			if (left(t, a, 0) == unit) != tc.release || len(b.calls) != calls {
				t.Fatal("timeout release/second candidate")
			}
			if p.Counters() != tc.counts {
				t.Fatalf("reconcile counters %v, want %v", p.Counters(), tc.counts)
			}
			assertParkedCommit(t, client, g, result)
			assertNoSecondBinding(t, p, a, b, g, result)
		})
	}
}

func assertParkedCommit(t *testing.T, client *recordingClient, g *getter, result Result) {
	t.Helper()
	if result.Kind != Unresolved {
		return
	}
	if len(client.releases) != 0 || g.calls != 1 || result.ReservationID != "pod/1/1/0" {
		t.Fatalf("parked released or missing reconcile identity: %v %v", client.releases, result)
	}
}

func TestUnresolvedWatchAndCellDeadline(t *testing.T) {
	for _, tc := range []struct {
		name  string
		state bind.PodState
		now   time.Time
		want  Kind
	}{
		{name: "watch_here", state: bind.PodState{Exists: true, NodeName: "node0"}, now: epoch, want: Bound},
		{name: "watch_elsewhere", state: bind.PodState{Exists: true, NodeName: "node4"}, now: epoch, want: Elsewhere},
		{name: "watch_delete", now: epoch, want: Dropped},
		{name: "still_unbound", state: bind.PodState{Exists: true}, now: epoch, want: Requeue},
		{name: "deadline", state: bind.PodState{Exists: true}, now: epoch.Add(time.Hour), want: Pending},
	} {
		t.Run(tc.name, func(t *testing.T) {
			checkUnresolvedWatchAndCellDeadline(t, tc.name, tc.state, tc.now, tc.want)
		})
	}
}

func TestInputValidation(t *testing.T) {
	p, a := setup(t)
	for _, nodes := range [][]int{{-1}, {9}, {0, 0}, {0, 4, 8, 0}} {
		if _, err := Commit(context.Background(), a, &binding{}, &getter{}, p, nodes, 1, epoch); err == nil {
			t.Fatal("invalid candidates")
		}
	}
	if _, err := Commit(nil, a, &binding{}, &getter{}, p, nil, 1, epoch); err == nil {
		t.Fatal("nil context")
	}
	if _, err := New(bind.Pod{}, []string{"n"}, epoch); err == nil {
		t.Fatal("invalid pod")
	}
	if _, err := New(p.request, nil, epoch); err == nil {
		t.Fatal("missing names")
	}
	if _, err := p.Observe(a, bind.PodState{}, epoch); err == nil {
		t.Fatal("unexpected watch")
	}
}

func TestBinderError(t *testing.T) {
	for _, tc := range []struct {
		name string
		out  bind.Outcome
	}{
		{name: "created", out: bind.Outcome{Class: bind.Created}},
		{name: "timeout", out: bind.Outcome{Class: bind.Timeout}},
		{name: "invalid", out: bind.Outcome{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p, a := setup(t)
			client := &recordingClient{Agent: a}
			cause := errors.New("invalid binding input")
			b := &binding{outcomes: []bind.Outcome{tc.out}, cause: cause}
			g := &getter{state: bind.PodState{Exists: true}}
			result, err := Commit(context.Background(), client, b, g, p, []int{0, 4}, 1, epoch)
			if result != (Result{Kind: Pending}) || !errors.Is(err, cause) || err == cause {
				t.Fatalf("binder error %v %v", result, err)
			}
			assertBinderErrorStopped(t, p, client, b, g)
			again := commit(t, p, client, b, g, []int{4}, 2, epoch)
			if again != result {
				t.Fatal("pending binder error retried")
			}
			assertBinderErrorStopped(t, p, client, b, g)
		})
	}
}

func assertBinderErrorStopped(t *testing.T, p *Pod, client *recordingClient, b *binding, g *getter) {
	t.Helper()
	if g.calls != 0 {
		t.Fatalf("binder error reconciled: GET calls %d", g.calls)
	}
	if len(client.admits) != 1 || len(b.calls) != 1 {
		t.Fatalf("binder error tried next candidate: admits %v, bindings %v", client.admits, b.calls)
	}
	if len(client.releases) != 1 || client.releases[0] != (releaseCall{id: "pod/1/1/0", reason: "binder_error", now: epoch}) {
		t.Fatalf("binder error release %v", client.releases)
	}
	if left(t, client.Agent, 0) != unit || p.Counters() != (bind.Counters{}) {
		t.Fatalf("binder error retained debit or counted completion: %v", p.Counters())
	}
}

func assertNoSecondBinding(t *testing.T, p *Pod, a *agent.Agent, b *binding, g *getter, result Result) {
	t.Helper()
	if result.Kind != Unresolved {
		return
	}
	again := commit(t, p, a, b, g, []int{4}, 2, epoch.Add(time.Minute))
	if again != result || len(b.calls) != 1 {
		t.Fatal("second unresolved Binding")
	}
}

func TestNewNodeNames(t *testing.T) {
	for _, tc := range []struct {
		name    string
		names   []string
		wantErr string
	}{
		{"valid", []string{"a"}, ""},
		{"empty_last", []string{"a", ""}, "multibind new: empty node name"},
		{"empty_first", []string{"", "a"}, "multibind new: empty node name"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			request := bind.Pod{Ref: bind.PodRef{UID: "pod"}, Req: unit, Owner: 1, Deadline: epoch.Add(time.Hour)}
			pod, err := New(request, tc.names, epoch)
			if tc.wantErr == "" {
				if err != nil || pod == nil {
					t.Fatalf("pod=%v err=%v", pod, err)
				}
				return
			}
			if err == nil || err.Error() != tc.wantErr || pod != nil {
				t.Fatalf("pod=%v err=%v want=%s", pod, err, tc.wantErr)
			}
		})
	}
}

func assertRejectedAttempts(t *testing.T, p *Pod, a *agent.Agent, b *binding, g *getter, nodes []int) {
	t.Helper()
	now := epoch
	for attempt := 1; attempt <= 10; attempt++ {
		result := commit(t, p, a, b, g, nodes, attempt, now)
		if attempt == 10 {
			if result.Kind != Pending {
				t.Fatalf("final %v", result)
			}
			break
		}
		delay := 100 * time.Millisecond << min(attempt-1, 5)
		if result.Kind != Requeue || result.At != now.Add(delay) {
			t.Fatalf("retry %v", result)
		}
		now = result.At
	}
}

func TestObserveUnboundRetrySchedule(t *testing.T) {
	cases := []struct {
		name      string
		attempt   int
		remaining time.Duration
		want      Kind
	}{
		{"retry", 1, time.Hour, Requeue},
		{"final_attempt", backoff.Default().MaxAttempts, time.Hour, Pending},
		{"at_deadline", 1, 100 * time.Millisecond, Pending},
		{"after_deadline", 1, time.Nanosecond, Pending},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			checkObserveUnboundRetrySchedule(t, tc.attempt, tc.remaining, tc.want)
		})
	}
}

func assertRetryAt(t *testing.T, result Result, attempt int, now time.Time) {
	t.Helper()
	at, pending, err := backoff.Next(attempt, now)
	if err != nil || pending || !result.At.Equal(at) {
		t.Fatalf("retry time: got %v want %v (%v)", result.At, at, err)
	}
}

func checkUnresolvedWatchAndCellDeadline(t *testing.T, name string, state bind.PodState, now time.Time, want Kind) {
	t.Helper()
	p, a := setup(t)
	b := &binding{outcomes: []bind.Outcome{{Class: bind.Timeout}}}
	g := &getter{cause: errors.New("get failed")}
	if result, err := Commit(context.Background(), a, b, g, p, []int{0}, 1, epoch); err != nil || result.Kind != Unresolved {
		t.Fatalf("initial unresolved %v %v", result, err)
	}
	result, err := p.Observe(a, state, now)
	if err != nil || result.Kind != want {
		t.Fatalf("watch %v %v", result, err)
	}
	if name == "still_unbound" {
		assertRetryAt(t, result, 1, now)
	}
	if want != Bound && left(t, a, 0) != unit {
		t.Fatal("watch did not release")
	}
}

func checkObserveUnboundRetrySchedule(t *testing.T, attempt int, remaining time.Duration, want Kind) {
	t.Helper()
	p, a := setup(t)
	client := &recordingClient{Agent: a}
	p.request.Deadline = epoch.Add(remaining)
	p.attempt = attempt - 1
	b := &binding{outcomes: []bind.Outcome{{Class: bind.Timeout}}}
	got, err := Commit(context.Background(), client, b, &getter{cause: errors.New("unresolved")}, p, []int{0}, attempt, epoch)
	if err != nil || got.Kind != Unresolved {
		t.Fatalf("commit: %v %v", got, err)
	}
	got, err = p.Observe(client, bind.PodState{Exists: true}, epoch)
	if err != nil || got.Kind != want {
		t.Fatalf("observe: %v %v", got, err)
	}
	if len(client.releases) != 1 || left(t, a, 0) != unit {
		t.Fatalf("release: %v", client.releases)
	}
	if want == Requeue {
		assertRetryAt(t, got, attempt, epoch)
	}
}
