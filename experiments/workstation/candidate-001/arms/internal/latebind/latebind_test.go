package latebind

import (
	"reflect"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/bind"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
)

var epoch = time.Date(2100, 1, 1, 0, 0, 0, 0, time.UTC)

func newCoordinator(t *testing.T) *Coordinator {
	t.Helper()
	c, err := New(bind.Pod{Ref: bind.PodRef{UID: "pod"}, Req: res.Resources{CPUm: 1, MemMi: 1, Slots: 1}, Owner: 1, Deadline: epoch.Add(time.Hour)}, epoch)
	if err != nil {
		t.Fatal(err)
	}
	return c
}
func probe(t *testing.T, c *Coordinator, now time.Time, attempt int) []agent.Reservation {
	t.Helper()
	r, err := c.Probe([]int{0, 4}, attempt, now)
	if err != nil {
		t.Fatal(err)
	}
	return r
}
func offer(r agent.Reservation, now time.Time) agent.Offer {
	return agent.Offer{ID: r.ID + "/offer/1", Reservation: r, Expires: now.Add(2 * time.Second)}
}
func startBinding(t *testing.T, c *Coordinator, now time.Time) {
	t.Helper()
	r := probe(t, c, now, c.attempt+1)
	o := offer(r[0], now)
	c.OnOffer(o, now)
	actions, err := c.OnAccepted(o.ID, true, now)
	if err != nil || len(actions) != 1 || actions[0].Kind != Bind {
		t.Fatalf("bind action %v %v", actions, err)
	}
}
func has(actions []Action, kind Kind) bool {
	for _, a := range actions {
		if a.Kind == kind {
			return true
		}
	}
	return false
}

func TestFirstOfferWins(t *testing.T) {
	c := newCoordinator(t)
	r := probe(t, c, epoch, 1)
	assertIDs(t, r)
	o := offer(r[1], epoch)
	actions := c.OnOffer(o, epoch)
	if len(actions) != 2 || actions[0].Kind != Accept || actions[1].Kind != Cancel || actions[1].Reservation != r[0] {
		t.Fatalf("winner actions %v", actions)
	}
	losing := c.OnOffer(offer(r[0], epoch), epoch)
	if len(losing) != 1 || losing[0].Kind != Cancel {
		t.Fatal("second offer accepted")
	}
	actions, err := c.OnAccepted(o.ID, true, epoch)
	if err != nil || !has(actions, Bind) {
		t.Fatalf("accept ack %v %v", actions, err)
	}
	if _, err := c.OnAccepted(o.ID, true, epoch); err == nil {
		t.Fatal("duplicate accept ack")
	}
	assertCreated(t, c, r[0])
}

func assertCreated(t *testing.T, c *Coordinator, r agent.Reservation) {
	t.Helper()
	actions, err := c.OnBindOutcome(bind.Outcome{Class: bind.Created}, epoch)
	if err != nil || !has(actions, Placed) || has(actions, Release) {
		t.Fatalf("placement %v %v", actions, err)
	}
	if !has(c.OnOffer(offer(r, epoch), epoch), Cancel) {
		t.Fatal("placed pod accepted offer")
	}
	if c.Counters().Accepted != 1 {
		t.Fatal("accepted count")
	}
}

func TestReservationsGoneRetry(t *testing.T) {
	c := newCoordinator(t)
	r := probe(t, c, epoch, 1)
	actions, err := c.OnReservationGone(r[0].ID, epoch)
	if err != nil || len(actions) != 0 {
		t.Fatalf("early requeue %v %v", actions, err)
	}
	actions, err = c.OnReservationGone(r[1].ID, epoch)
	if err != nil || len(actions) != 1 || actions[0].Kind != Requeue || actions[0].At != epoch.Add(100*time.Millisecond) {
		t.Fatalf("requeue %v %v", actions, err)
	}
	if _, err := c.Probe([]int{0}, 2, epoch); err == nil {
		t.Fatal("early retry")
	}
	next := probe(t, c, actions[0].At, 2)
	if next[0].ID != "pod/1/2/0" {
		t.Fatal("retry ID")
	}
}

func TestStaleReservationGone(t *testing.T) {
	c := newCoordinator(t)
	if actions, err := c.OnReservationGone("old", epoch); err != nil || len(actions) != 0 {
		t.Fatal("stale gone")
	}
}

func TestAuthoritativeCompletions(t *testing.T) {
	for _, tc := range []struct {
		name string
		out  bind.Outcome
		want Kind
	}{
		{name: "409", out: bind.Outcome{Class: bind.Conflict}, want: Stopped409},
		{name: "404", out: bind.Outcome{Class: bind.NotFound}, want: Dropped},
		{name: "500", out: bind.Outcome{Class: bind.Rejected, Code: 500}, want: Requeue},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := newCoordinator(t)
			startBinding(t, c, epoch)
			actions, err := c.OnBindOutcome(tc.out, epoch)
			if err != nil || !has(actions, tc.want) || !has(actions, Release) {
				t.Fatalf("completion %v %v", actions, err)
			}
			if c.Counters().APIRejected != 1 {
				t.Fatal("kappa numerator")
			}
			if _, err := c.OnBindOutcome(tc.out, epoch); err == nil {
				t.Fatal("duplicate completion")
			}
			if c.Counters().APIRejected != 1 {
				t.Fatal("kappa counted twice")
			}
		})
	}
}

func TestTimeoutBranches(t *testing.T) {
	for _, tc := range []struct {
		name    string
		rec     bind.ReconcileResult
		want    Kind
		release bool
	}{
		{name: "here", rec: bind.BoundHere, want: Placed},
		{name: "elsewhere", rec: bind.BoundElsewhere, want: Elsewhere, release: true},
		{name: "gone", rec: bind.Gone, want: Dropped, release: true},
		{name: "unbound", rec: bind.Unbound, want: Requeue, release: true},
		{name: "failed", rec: bind.Unresolved, want: Unresolved},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := newCoordinator(t)
			startBinding(t, c, epoch)
			actions, err := c.OnBindOutcome(bind.Outcome{Class: bind.Timeout}, epoch)
			if err != nil || !has(actions, Reconcile) {
				t.Fatalf("reconcile action %v %v", actions, err)
			}
			actions, err = c.OnReconciled(tc.rec, epoch)
			if err != nil || !has(actions, tc.want) || has(actions, Release) != tc.release {
				t.Fatalf("resolved %v %v", actions, err)
			}
			assertReconciledCounters(t, c.Counters(), tc.rec)
			if tc.rec == bind.Unbound {
				probe(t, c, epoch.Add(100*time.Millisecond), 2)
			}
			if tc.want == Unresolved {
				assertParked(t, c)
			}
		})
	}
}

func assertReconciledCounters(t *testing.T, counts bind.Counters, result bind.ReconcileResult) {
	t.Helper()
	if counts.APIRejected != 0 {
		t.Fatal("timeout counted as kappa")
	}
	if (counts.AmbiguousElsewhere == 1) != (result == bind.BoundElsewhere) {
		t.Fatal("ambiguous elsewhere")
	}
	if (counts.AmbiguousUnbound == 1) != (result == bind.Unbound) {
		t.Fatal("ambiguous unbound")
	}
	if (counts.AmbiguousParked == 1) != (result == bind.Unresolved) {
		t.Fatal("ambiguous parked")
	}
}

func reconcilingCoordinator(t *testing.T) *Coordinator {
	t.Helper()
	c := newCoordinator(t)
	startBinding(t, c, epoch)
	if _, err := c.OnBindOutcome(bind.Outcome{Class: bind.Timeout}, epoch); err != nil {
		t.Fatal(err)
	}
	return c
}

func TestObserveUnbound(t *testing.T) {
	for _, tc := range []struct {
		name string
		now  time.Time
	}{
		{name: "retry", now: epoch},
		{name: "cell_end", now: epoch.Add(time.Hour)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			watched, reconciled := reconcilingCoordinator(t), reconcilingCoordinator(t)
			if _, err := watched.OnReconciled(bind.Unresolved, epoch); err != nil {
				t.Fatal(err)
			}
			want, err := reconciled.OnReconciled(bind.Unbound, tc.now)
			if err != nil {
				t.Fatal(err)
			}
			got, err := watched.ObserveUnbound(tc.now)
			if err != nil || !reflect.DeepEqual(got, want) {
				t.Fatalf("watch %v, reconcile %v, error %v", got, want, err)
			}
			if len(got) != 2 || got[0] != (Action{Kind: Release, Reservation: watched.chosen.Reservation}) {
				t.Fatalf("chosen release %v", got)
			}
			if watched.Counters() != (bind.Counters{AmbiguousUnbound: 1, AmbiguousParked: 1}) {
				t.Fatalf("watch counters %v", watched.Counters())
			}
			assertDuplicateUnbound(t, watched, tc.now)
		})
	}
}

func assertDuplicateUnbound(t *testing.T, c *Coordinator, now time.Time) {
	t.Helper()
	before := c.Counters()
	if actions, err := c.ObserveUnbound(now); err == nil || len(actions) != 0 || c.Counters() != before {
		t.Fatalf("duplicate watch %v %v", actions, err)
	}
}

func TestObserveUnboundRequiresParked(t *testing.T) {
	for _, tc := range []struct {
		name  string
		phase phase
	}{
		{name: "idle", phase: idle},
		{name: "probing", phase: waiting},
		{name: "accepting", phase: accepting},
		{name: "binding", phase: binding},
		{name: "reconciling", phase: reconciling},
		{name: "retrying", phase: retrying},
		{name: "finished", phase: finished},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := reconcilingCoordinator(t)
			c.phase = tc.phase
			c.counts = bind.Counters{AmbiguousUnbound: 1}
			before := *c
			live, order := make(map[string]agent.Reservation, len(c.live)), append([]string{}, c.order...)
			for id, r := range c.live { // Probe bounds live to sample.MaxNodes.
				live[id] = r
			}
			actions, err := c.ObserveUnbound(epoch)
			if err == nil || len(actions) != 0 {
				t.Fatalf("non-parked watch %v %v", actions, err)
			}
			if !reflect.DeepEqual(*c, before) || !reflect.DeepEqual(c.live, live) || !reflect.DeepEqual(c.order, order) {
				t.Fatal("non-parked watch changed state or counters")
			}
		})
	}
}

func assertParked(t *testing.T, c *Coordinator) {
	t.Helper()
	if _, err := c.Probe([]int{4}, 2, epoch.Add(time.Minute)); err == nil {
		t.Fatal("second Binding while unresolved")
	}
	actions, err := c.OnReservationGone(c.chosen.Reservation.ID, epoch)
	if err != nil || has(actions, Requeue) {
		t.Fatal("unresolved reservation loss requeued")
	}
	// Watch, rather than reservation loss, resolves the parked state.
	actions, err = c.ObserveBound(4, epoch)
	if err != nil || !has(actions, Elsewhere) || !has(actions, Release) {
		t.Fatalf("watch %v %v", actions, err)
	}
}

func TestAttemptsPendingAndExpiry(t *testing.T) {
	c := newCoordinator(t)
	now := epoch
	for attempt := 1; attempt <= 10; attempt++ {
		r := probe(t, c, now, attempt)
		if _, err := c.OnReservationGone(r[0].ID, now); err != nil {
			t.Fatal(err)
		}
		actions, err := c.OnReservationGone(r[1].ID, now)
		if err != nil {
			t.Fatal(err)
		}
		if attempt == 10 {
			if !has(actions, Pending) {
				t.Fatal("attempt 10 not pending")
			}
			break
		}
		if !has(actions, Requeue) {
			t.Fatal("missing retry")
		}
		now = actions[0].At
	}
}

func TestUnresolvedCellExpiry(t *testing.T) {
	c := newCoordinator(t)
	startBinding(t, c, epoch)
	if _, err := c.OnBindOutcome(bind.Outcome{Class: bind.Timeout}, epoch); err != nil {
		t.Fatal(err)
	}
	if _, err := c.OnReconciled(bind.Unresolved, epoch); err != nil {
		t.Fatal(err)
	}
	if len(c.Expire(epoch.Add(time.Hour-time.Nanosecond))) != 0 {
		t.Fatal("early expiry")
	}
	actions := c.Expire(epoch.Add(time.Hour))
	if !has(actions, Pending) || !has(actions, Release) {
		t.Fatalf("deadline %v", actions)
	}
}

func TestInvalidAndRejectedAccept(t *testing.T) {
	if _, err := New(bind.Pod{}, epoch); err == nil {
		t.Fatal("invalid pod")
	}
	c := newCoordinator(t)
	for _, nodes := range [][]int{nil, {1, 1}, {-1}} {
		if _, err := c.Probe(nodes, 1, epoch); err == nil {
			t.Fatal("invalid probes")
		}
	}
	if _, err := c.Probe([]int{0}, 11, epoch); err == nil {
		t.Fatal("invalid attempt")
	}
	r := probe(t, c, epoch, 1)
	o := offer(r[0], epoch)
	stale := o
	stale.Expires = epoch.Add(-time.Nanosecond)
	if !has(c.OnOffer(stale, epoch), Cancel) {
		t.Fatal("expired offer accepted")
	}
	forged := o
	forged.Reservation.Owner = 2
	if !has(c.OnOffer(forged, epoch), Cancel) {
		t.Fatal("foreign reservation accepted")
	}
	c.OnOffer(o, epoch)
	actions, err := c.OnAccepted(o.ID, false, epoch)
	if err != nil || !has(actions, Requeue) {
		t.Fatalf("agent rejection %v %v", actions, err)
	}
	if _, err := c.OnReconciled(bind.BoundHere, epoch); err == nil {
		t.Fatal("unexpected reconcile")
	}
}

func assertIDs(t *testing.T, r []agent.Reservation) {
	t.Helper()
	if r[0].ID != "pod/1/1/0" || r[1].ID != "pod/1/1/1" {
		t.Fatal("reservation IDs")
	}
}
