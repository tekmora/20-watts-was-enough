package driver

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"testing"
	"time"
)

func epoch() time.Time { return time.Date(2100, 1, 1, 0, 0, 0, 0, time.UTC) }
func check(t *testing.T, condition bool, format string, args ...any) {
	t.Helper()
	if !condition {
		t.Fatalf(format, args...)
	}
}

type fakeClock struct {
	now   time.Time
	calls int
}

func (c *fakeClock) Now() time.Time { c.calls++; return c.now }

type scheduled struct {
	at    time.Time
	event Event
}
type scriptedSource struct {
	clock  *fakeClock
	events []scheduled
	calls  int
	err    error
}

func (s *scriptedSource) Next(ctx context.Context, wake time.Time) (Event, error) {
	s.calls++
	if err := ctx.Err(); err != nil {
		return nil, fmt.Errorf("script cancelled: %w", err)
	}
	if !wake.IsZero() && (len(s.events) == 0 || !s.events[0].at.Before(wake)) {
		s.clock.now = wake
		return Timer{}, nil
	}
	if len(s.events) == 0 {
		if s.err != nil {
			return nil, fmt.Errorf("script exhausted: %w", s.err)
		}
		return nil, fmt.Errorf("script exhausted")
	}
	next := s.events[0]
	s.events = s.events[1:]
	s.clock.now = next.at
	return next.event, nil
}

type recordingSink struct {
	effects       []Effect
	calls, failAt int
	err           error
}

func (s *recordingSink) Do(effect Effect) error {
	s.calls++
	if s.calls == s.failAt {
		return fmt.Errorf("record effect: %w", s.err)
	}
	s.effects = append(s.effects, effect)
	return nil
}

type fakeRole struct {
	calls     int
	wakeCalls int
	effects   []Effect
	err       error
	wake      time.Time
	seen      []scheduled
}

func (r *fakeRole) Wake() time.Time { r.wakeCalls++; return r.wake }
func (r *fakeRole) Handle(ev Event, now time.Time) ([]Effect, error) {
	r.calls++
	r.seen = append(r.seen, scheduled{at: now, event: ev})
	if r.err != nil {
		return r.effects, fmt.Errorf("fake role: %w", r.err)
	}
	return r.effects, nil
}
func runFixture() (*fakeRole, *scriptedSource, *recordingSink, *fakeClock) {
	c := &fakeClock{now: epoch()}
	return &fakeRole{}, &scriptedSource{clock: c, events: []scheduled{{epoch(), Timer{}}, {epoch(), Timer{}}, {epoch(), Timer{}}}}, &recordingSink{}, c
}
func TestRunValidation(t *testing.T) {
	cases := []string{"bound", "ctx", "role", "source", "sink", "clock", "typed_ctx", "typed_role", "typed_source", "typed_sink", "typed_clock"}
	for _, name := range cases {
		t.Run(name, func(t *testing.T) { testRunInvalid(t, name) })
	}
}
func testRunInvalid(t *testing.T, name string) {
	t.Helper()
	r, s, k, c := runFixture()
	var ctx context.Context = context.Background()
	var role Role = r
	var src Source = s
	var sink Sink = k
	var clock Clock = c
	bound := 1
	switch name {
	case "bound":
		bound = 0
	case "ctx":
		ctx = nil
	case "typed_ctx":
		ctx = (*stoppedContext)(nil)
	case "role":
		role = nil
	case "source":
		src = nil
	case "sink":
		sink = nil
	case "clock":
		clock = nil
	default:
		role, src, sink, clock = invalidTyped(name, role, src, sink, clock)
	}
	err := Run(ctx, role, src, sink, clock, bound)
	check(t, err != nil, "accepted invalid %s", name)
	check(t, s.calls+r.calls+r.wakeCalls+k.calls+c.calls == 0, "invalid input caused calls")
}
func invalidTyped(name string, role Role, src Source, sink Sink, clock Clock) (Role, Source, Sink, Clock) {
	switch name {
	case "typed_role":
		role = (*fakeRole)(nil)
	case "typed_source":
		src = (*scriptedSource)(nil)
	case "typed_sink":
		sink = (*recordingSink)(nil)
	case "typed_clock":
		clock = (*fakeClock)(nil)
	}
	return role, src, sink, clock
}
func TestRunEventBound(t *testing.T) {
	for _, bound := range []int{1, 2} {
		t.Run(fmt.Sprint(bound), func(t *testing.T) {
			r, s, k, c := runFixture()
			err := Run(context.Background(), r, s, k, c, bound)
			check(t, errors.Is(err, ErrEventBound), "bound error: %v", err)
			check(t, r.calls == bound && s.calls == bound && c.calls == bound, "calls role/source/clock = %d/%d/%d", r.calls, s.calls, c.calls)
		})
	}
}
func TestRunSourceStops(t *testing.T) {
	for _, name := range []string{"cancelled", "deadline", "source", "unrelated_after_cancel"} {
		t.Run(name, func(t *testing.T) { testRunSourceStop(t, name) })
	}
}
func testRunSourceStop(t *testing.T, name string) {
	t.Helper()
	r, s, k, c := runFixture()
	s.events = nil
	fault := errors.New("source fault")
	s.err = fault
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	switch name {
	case "cancelled":
		cancel()
	case "deadline":
		ctx = &stoppedContext{Context: context.Background(), err: context.DeadlineExceeded}
	case "unrelated_after_cancel":
		cancel()
		err := Run(ctx, r, &errorSource{err: fault}, k, c, 1)
		check(t, errors.Is(err, fault), "unrelated source error: %v", err)
		return
	}
	err := Run(ctx, r, s, k, c, 1)
	if name == "source" {
		check(t, errors.Is(err, fault), "source error: %v", err)
	} else {
		check(t, err == nil, "cancel error: %v", err)
	}
	check(t, r.calls == 0, "handled after source stop")
}

type stoppedContext struct {
	context.Context
	err error
}

func (c *stoppedContext) Err() error { return c.err }

type errorSource struct{ err error }

func (s *errorSource) Next(context.Context, time.Time) (Event, error) {
	return nil, fmt.Errorf("source: %w", s.err)
}
func TestRunHandleError(t *testing.T) {
	r, s, k, c := runFixture()
	fault := errors.New("handle fault")
	r.effects, r.err = []Effect{Send{}}, fault
	err := Run(context.Background(), r, s, k, c, 2)
	check(t, errors.Is(err, fault), "handle error: %v", err)
	check(t, k.calls == 0 && r.calls == 1, "effects escaped failed handle")
}
func TestRunSinkOrderAndFailure(t *testing.T) {
	for _, failAt := range []int{0, 2} {
		t.Run(fmt.Sprint(failAt), func(t *testing.T) {
			r, s, k, c := runFixture()
			fault := errors.New("sink fault")
			r.effects = []Effect{Send{Peer: 1}, Send{Peer: 2}, Send{Peer: 3}}
			k.failAt, k.err = failAt, fault
			err := Run(context.Background(), r, s, k, c, 1)
			want := 3
			if failAt == 2 {
				want = 1
				check(t, errors.Is(err, fault), "sink error: %v", err)
			} else {
				check(t, errors.Is(err, ErrEventBound), "run error: %v", err)
			}
			check(t, reflect.DeepEqual(k.effects, r.effects[:want]), "sink order: %v", k.effects)
			check(t, k.calls == want || k.calls == failAt, "unexpected sink calls %d", k.calls)
		})
	}
}
func TestRunTimer(t *testing.T) {
	r, s, k, c := runFixture()
	r.wake = epoch().Add(time.Second)
	s.events = []scheduled{{epoch().Add(2 * time.Second), NodeChange{}}}
	err := Run(context.Background(), r, s, k, c, 1)
	check(t, errors.Is(err, ErrEventBound), "run error: %v", err)
	check(t, reflect.DeepEqual(r.seen, []scheduled{{r.wake, Timer{}}}), "timer delivery: %v", r.seen)
}

func TestInitialWakeBeforeZeroTime(t *testing.T) {
	start := time.Date(0, 1, 1, 0, 0, 0, 0, time.UTC)
	cfg := agentConfig()
	cfg.CellStart, cfg.CellDeadline = start, start.Add(10*time.Second)
	a, err := NewAgent(cfg)
	check(t, err == nil, "early agent: %v", err)
	check(t, a.Wake().Equal(cfg.CellDeadline), "early agent wake: %v", a.Wake())
	gc := aggregatorConfig()
	gc.CellStart, gc.CellDeadline = cfg.CellStart, cfg.CellDeadline
	g, err := NewAggregator(gc)
	check(t, err == nil, "early aggregator: %v", err)
	check(t, g.Wake().Equal(start.Add(time.Second)), "early aggregator wake: %v", g.Wake())
}
func TestCadenceLongGap(t *testing.T) {
	start := time.Date(1600, 1, 1, 0, 0, 0, 500000000, time.UTC)
	now := time.Date(2100, 1, 1, 0, 0, 0, 250000000, time.UTC)
	c := newCadence(start, now.Add(time.Second))
	check(t, c.due(now), "long-gap boundary not due")
	check(t, c.wake().Equal(now.Add(250*time.Millisecond)), "long-gap boundary drift: %v", c.wake())
	check(t, !c.due(now), "long-gap boundary handled twice")
}
