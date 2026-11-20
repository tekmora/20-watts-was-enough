package runner

import (
	"context"
	"errors"
	"fmt"
	"runtime"
	"sync/atomic"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/driver"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/multibind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/wire"
)

func instant() time.Time { return time.Date(2100, 1, 1, 0, 0, 0, 0, time.UTC) }
func fakeTiming() Timing {
	return Timing{Now: instant, After: func(time.Duration) <-chan time.Time { return nil }, Stop: func(<-chan time.Time) {}}
}
func joinTiming() Timing {
	timers := NewTimers(time.NewTimer)
	return Timing{Now: time.Now, After: timers.After, Stop: timers.Stop}
}
func require(t *testing.T, ok bool, format string, args ...any) {
	t.Helper()
	if !ok {
		t.Fatalf(format, args...)
	}
}

type fakeAPI struct {
	t       *testing.T
	calls   atomic.Int64
	gets    atomic.Int64
	entered chan struct{}
	hold    <-chan struct{}
}

func (f *fakeAPI) Bind(ctx context.Context, ref bind.PodRef, node string) (bind.Outcome, error) {
	if _, ok := ctx.Deadline(); !ok {
		return bind.Outcome{}, fmt.Errorf("fake binder: no deadline")
	}
	f.calls.Add(1)
	if f.entered != nil {
		select {
		case f.entered <- struct{}{}:
		default:
			return bind.Outcome{}, fmt.Errorf("fake binder: entry channel full")
		}
	}
	if f.hold != nil {
		_, err := awaitTest(f.t, "binder release or request deadline", ctx, func(ctx context.Context) (struct{}, error) {
			select {
			case <-f.hold:
				return struct{}{}, nil
			case <-ctx.Done():
				return struct{}{}, ctx.Err()
			}
		})
		if err != nil {
			return bind.Outcome{Class: bind.Timeout}, nil
		}
	}
	return bind.Outcome{Class: bind.Created, Code: 201}, nil
}
func (f *fakeAPI) Get(ctx context.Context, ref bind.PodRef) (bind.PodState, error) {
	if _, ok := ctx.Deadline(); !ok {
		return bind.PodState{}, fmt.Errorf("fake getter: no deadline")
	}
	f.gets.Add(1)
	return bind.PodState{Exists: true, NodeName: "node0"}, nil
}
func executorFor(t *testing.T, workers, queue int, timing Timing, api *fakeAPI) (*Executor, *Group) {
	t.Helper()
	if api != nil {
		api.t = t
	}
	group, err := NewGroup(t.Context(), workers+20)
	require(t, err == nil, "group: %v", err)
	e, err := NewExecutor(group, Options{Workers: workers, EventQueue: queue, MaxEvents: 1000, MaxPeers: 8, RequestTimeout: time.Second, Timing: timing, Binder: api, Getter: api, Leading: func() bool { return true }})
	require(t, err == nil, "executor: %v", err)
	t.Cleanup(func() {
		group.Cancel()
		require(t, e.Close() == nil, "close failed")
		require(t, joinTest(t, group) == nil, "join failed")
		cause := context.Cause(group.Context)
		require(t, errors.Is(cause, context.Canceled), "task failed: %v", cause)
	})
	return e, group
}
func TestExecutorDoneTokens(t *testing.T) {
	for _, kind := range []string{"bind", "reconcile", "commit"} {
		t.Run(kind, func(t *testing.T) {
			api := &fakeAPI{}
			e, g := executorFor(t, 1, 8, fakeTiming(), api)
			ref := bind.PodRef{UID: "pod", Namespace: "cell", Name: "pod"}
			var effect driver.Effect = driver.BindCall{Token: 7, Ref: ref, Node: "node0"}
			if kind == "reconcile" {
				effect = driver.ReconcileCall{Token: 7, Ref: ref, Node: "node0"}
			}
			if kind == "commit" {
				rpc, err := NewRPCClient(e, 0, 10, [4]driver.Peer{0, 1, 2, 3})
				require(t, err == nil, "rpc: %v", err)
				e.UseRPC(rpc)
				peer := loopback(t, e, 0)
				serveReply(t, g, peer, true)
				pod, err := multibind.New(bind.Pod{Ref: ref, Owner: 0, Req: res.Resources{CPUm: 1, MemMi: 1, Slots: 1}, Deadline: instant().Add(time.Hour)}, []string{"node0"}, instant())
				require(t, err == nil, "pod: %v", err)
				effect = driver.CommitCall{Token: 7, Pod: pod, Ranked: []int{0}, Attempt: 1, Now: instant()}
			}
			require(t, e.Do(effect) == nil, "dispatch failed")
			event, err := nextTest(t, e, g.Context, time.Time{})
			require(t, err == nil, "next: %v", err)
			assertDone(t, kind, event)
			require(t, len(e.source.events) == 0 && len(e.tokens) == 0, "duplicate completion or retained token")
			require(t, e.Counters().Jobs == 1, "job count: %+v", e.Counters())
		})
	}
}
func assertDone(t *testing.T, kind string, event driver.Event) {
	t.Helper()
	switch done := event.(type) {
	case driver.BindDone:
		require(t, kind == "bind", "kind: %s", kind)
		require(t, done.Token == 7, "token: %d", done.Token)
		require(t, done.Err == nil, "error: %v", done.Err)
		require(t, done.Outcome.Class == bind.Created, "outcome: %v", done.Outcome)
	case driver.ReconcileDone:
		require(t, kind == "reconcile", "kind: %s", kind)
		require(t, done.Token == 7, "token: %d", done.Token)
		require(t, done.Err == nil, "error: %v", done.Err)
		require(t, done.Result == bind.BoundHere, "result: %v", done.Result)
	case driver.CommitDone:
		require(t, kind == "commit", "kind: %s", kind)
		require(t, done.Token == 7, "token: %d", done.Token)
		require(t, done.Err == nil, "error: %v", done.Err)
		require(t, done.Result.Kind == multibind.Bound, "result: %v", done.Result)
	default:
		t.Fatalf("unexpected done: %T", event)
	}
}
func TestNotLeadingDrop(t *testing.T) {
	api := &fakeAPI{}
	e, g := executorFor(t, 1, 2, fakeTiming(), api)
	e.opts.Leading = func() bool { return false }
	event, drop, err := e.execute(g.Context, driver.BindCall{Token: 1, Node: "node0"})
	require(t, err == nil && drop && event == nil, "not leading: %v %v %v", event, drop, err)
	require(t, api.calls.Load() == 0 && len(e.source.events) == 0 && e.Counters().NotLeadingDrops == 1, "drop counters: %+v", e.Counters())
}
func TestOutstandingBound(t *testing.T) {
	held := make(chan struct{})
	api := &fakeAPI{entered: make(chan struct{}, 1), hold: held}
	e, g := executorFor(t, 1, 4, fakeTiming(), api)
	require(t, e.Do(driver.BindCall{Token: 1, Node: "node0"}) == nil, "first dispatch")
	receiveTest(t, "binder entered", api.entered)
	require(t, e.Do(driver.BindCall{Token: 2, Node: "node0"}) != nil, "workers+1 accepted")
	close(held)
	event, err := nextTest(t, e, g.Context, time.Time{})
	require(t, err == nil, "done: %v", err)
	done, ok := event.(driver.BindDone)
	require(t, ok && done.Token == 1, "wrong completion: %v", event)
	require(t, e.Do(driver.BindCall{Token: 2, Node: "node0"}) == nil, "slot not reclaimed")
}
func TestEventQueueBackpressure(t *testing.T) {
	e, g := executorFor(t, 0, 1, fakeTiming(), nil)
	require(t, e.Emit(g.Context, driver.NodeChange{}), "first event")
	started := make(chan struct{})
	finished := make(chan struct{})
	err := g.Start("test-producer", func(ctx context.Context) error {
		close(started)
		if !e.Emit(ctx, driver.PodChange{}) {
			return fmt.Errorf("producer cancelled")
		}
		close(finished)
		return nil
	})
	require(t, err == nil, "producer: %v", err)
	receiveTest(t, "producer started", started)
	for range 100000 {
		if e.Counters().ProducerWaits == 1 {
			break
		}
		runtime.Gosched()
	}
	require(t, e.Counters().ProducerWaits == 1 && e.Counters().QueueMax == 1, "backpressure: %+v", e.Counters())
	first, err := nextTest(t, e, g.Context, time.Time{})
	require(t, err == nil, "first: %v", err)
	receiveTest(t, "producer finished", finished)
	second, err := nextTest(t, e, g.Context, time.Time{})
	require(t, err == nil, "second: %v", err)
	_, firstOK := first.(driver.NodeChange)
	_, secondOK := second.(driver.PodChange)
	require(t, firstOK && secondOK, "events lost: %T %T", first, second)
}
func TestSendFailureLocalPriority(t *testing.T) {
	e, g := executorFor(t, 0, 4, fakeTiming(), nil)
	require(t, e.Emit(g.Context, driver.NodeChange{}), "queued event")
	env, err := wire.Encode("x", wire.Release{ID: "x", Reason: "test", Now: instant()})
	require(t, err == nil, "encode: %v", err)
	require(t, e.Do(driver.Send{Peer: 3, Envelope: env}) == nil, "send failure surfaced as invariant error")
	event, err := nextTest(t, e, g.Context, time.Time{})
	require(t, err == nil, "local close: %v", err)
	closed, ok := event.(driver.PeerClosed)
	require(t, ok && closed.Peer == 3, "channel drained before local close: %T", event)
	event, err = nextTest(t, e, g.Context, time.Time{})
	_, ok = event.(driver.NodeChange)
	require(t, err == nil && ok, "channel event lost")
}
func TestExecutorGoroutinesJoined(t *testing.T) {
	baseline := runtime.NumGoroutine()
	g, err := NewGroup(t.Context(), 4)
	require(t, err == nil, "group: %v", err)
	e, err := NewExecutor(g, Options{Workers: 2, EventQueue: 2, MaxEvents: 10, MaxPeers: 4, RequestTimeout: time.Second, Timing: fakeTiming(), Binder: &fakeAPI{}, Getter: &fakeAPI{}, Leading: func() bool { return true }})
	require(t, err == nil, "executor: %v", err)
	stoppedAt := time.Now()
	g.Cancel()
	require(t, e.Close() == nil && joinTest(t, g) == nil, "join failed")
	for range 100000 {
		if runtime.NumGoroutine() <= baseline {
			require(t, time.Since(stoppedAt) <= 5*time.Second, "stop exceeded five seconds")
			return
		}
		runtime.Gosched()
	}
	t.Fatalf("goroutines: baseline %d current %d", baseline, runtime.NumGoroutine())
}
func TestSourceCancellationAndWake(t *testing.T) {
	fired := make(chan time.Time, 1)
	called := 0
	timing := fakeTiming()
	timing.After = func(d time.Duration) <-chan time.Time {
		called++
		require(t, d == time.Second, "wake duration %v", d)
		return fired
	}
	e, g := executorFor(t, 0, 2, timing, nil)
	fired <- instant().Add(time.Second)
	event, err := nextTest(t, e, g.Context, instant().Add(time.Second))
	_, timer := event.(driver.Timer)
	require(t, err == nil && timer && called == 1, "timer seam: %T %v", event, err)
	e.opts.CellDeadline = instant().Add(2 * time.Second)
	e.Emit(g.Context, driver.NodeChange{})
	_, err = nextTest(t, e, g.Context, time.Time{})
	require(t, err == nil && called == 1, "zero wake created a timer")
	ctx, cancel := context.WithCancel(g.Context)
	cancel()
	_, err = nextTest(t, e, ctx, time.Time{})
	require(t, errors.Is(err, context.Canceled), "cancellation: %v", err)
}

func TestSendFailureOnRealConnection(t *testing.T) {
	e, g := executorFor(t, 0, 8, fakeTiming(), nil)
	loopback(t, e, 0)
	e.Emit(g.Context, driver.NodeChange{})
	require(t, e.peer(0).close() == nil, "close connection")
	env, err := wire.Encode("lost", wire.Release{ID: "lost", Reason: "test", Now: instant()})
	require(t, err == nil, "encode: %v", err)
	require(t, e.Do(driver.Send{Peer: 0, Envelope: env}) == nil, "transport returned invariant error")
	event, err := nextTest(t, e, g.Context, time.Time{})
	closed, ok := event.(driver.PeerClosed)
	require(t, err == nil && ok && closed.Peer == 0, "local closure lost: %T %v", event, err)
	event, err = nextTest(t, e, g.Context, time.Time{})
	_, ok = event.(driver.NodeChange)
	require(t, err == nil && ok, "priority or queued event lost: %T %v", event, err)
}
func TestCellDeadlineFinalTimer(t *testing.T) {
	e, g := executorFor(t, 0, 8, fakeTiming(), nil)
	e.opts.CellDeadline = instant()
	require(t, e.PeerClosed(2) == nil, "queue priority close")
	event, err := nextTest(t, e, g.Context, instant())
	_, closed := event.(driver.PeerClosed)
	require(t, err == nil && closed, "deadline bypassed local close: %T", event)
	event, err = nextTest(t, e, g.Context, instant())
	_, timer := event.(driver.Timer)
	require(t, err == nil && timer, "missing final timer: %T %v", event, err)
	_, err = nextTest(t, e, g.Context, time.Time{})
	require(t, errors.Is(err, context.Canceled), "cell did not stop: %v", err)
}

func TestCommitLeadingAdmission(t *testing.T) {
	for _, leading := range []bool{false, true} {
		t.Run(fmt.Sprint(leading), func(t *testing.T) {
			api := &fakeAPI{}
			timing := fakeTiming()
			e, g := executorFor(t, 1, 8, timing, api)
			e.opts.Leading = func() bool { return leading }
			rpc, err := NewRPCClient(e, 0, 10, [4]driver.Peer{0, 1, 2, 3})
			require(t, err == nil, "rpc: %v", err)
			e.UseRPC(rpc)
			peer := loopback(t, e, 0)
			serveReplyOptional(t, g, peer, leading, !leading)
			pod, err := multibind.New(bind.Pod{Ref: bind.PodRef{UID: "pod", Namespace: "cell", Name: "pod"}, Owner: 0, Req: res.Resources{CPUm: 1, MemMi: 1, Slots: 1}, Deadline: instant().Add(time.Hour)}, []string{"node0"}, instant())
			require(t, err == nil, "pod: %v", err)
			event, drop, err := e.commit(g.Context, driver.CommitCall{Token: 7, Pod: pod, Ranked: []int{0}, Attempt: 1, Now: instant()})
			require(t, err == nil && drop != leading, "commit: %v %v %v", event, drop, err)
			if leading {
				assertDone(t, "commit", event)
				require(t, api.calls.Load() == 1 && e.Counters().NotLeadingDrops == 0, "leading counters: %+v", e.Counters())
			} else {
				require(t, event == nil && api.calls.Load() == 0 && e.Counters().NotLeadingDrops == 1, "not leading counters: %+v", e.Counters())
				require(t, e.peer(0).conn.Counters().ReplicaAgent.Sent == 0, "not leading sent RPC frames")
			}
		})
	}
}
