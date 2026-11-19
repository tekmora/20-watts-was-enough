package latebind

import (
	"testing"
	"time"
)

func TestCanProbeAndNoCandidates(t *testing.T) {
	for _, tc := range []struct {
		name    string
		attempt int
		now     time.Time
		bad     bool
	}{
		{name: "first", attempt: 1, now: epoch},
		{name: "zero", now: epoch, bad: true},
		{name: "out_of_sequence", attempt: 2, now: epoch, bad: true},
		{name: "cell_end", attempt: 1, now: epoch.Add(time.Hour), bad: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := newCoordinator(t)
			if err := c.CanProbe(tc.attempt, tc.now); (err != nil) != tc.bad {
				t.Fatalf("can probe %v", err)
			}
			actions, err := c.NoCandidates(tc.attempt, tc.now)
			if (err != nil) != tc.bad {
				t.Fatalf("no candidates %v", err)
			}
			if !tc.bad {
				assertEmptyRetry(t, c, actions)
			}
		})
	}
}

func assertEmptyRetry(t *testing.T, c *Coordinator, actions []Action) {
	t.Helper()
	if len(actions) != 1 || actions[0].Kind != Requeue || actions[0].At != epoch.Add(100*time.Millisecond) {
		t.Fatalf("empty retry %v", actions)
	}
	if err := c.CanProbe(2, epoch); err == nil {
		t.Fatal("early retry accepted")
	}
	if err := c.CanProbe(2, actions[0].At); err != nil {
		t.Fatal(err)
	}
	probe(t, c, actions[0].At, 2)
	if _, err := c.NoCandidates(3, epoch.Add(time.Minute)); err == nil {
		t.Fatal("live reservations discarded")
	}
}
