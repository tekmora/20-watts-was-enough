package backoff

import (
	"math"
	"testing"
	"time"
)

func TestDelay(t *testing.T) {
	for _, tc := range []struct {
		name    string
		attempt int
		ms      int64
		bad     bool
	}{
		{name: "first", attempt: 1, ms: 100}, {name: "second", attempt: 2, ms: 200},
		{name: "third", attempt: 3, ms: 400}, {name: "fourth", attempt: 4, ms: 800},
		{name: "fifth", attempt: 5, ms: 1600}, {name: "sixth", attempt: 6, ms: 3200},
		{name: "seventh", attempt: 7, ms: 3200}, {name: "last", attempt: 10, ms: 3200},
		{name: "zero", bad: true}, {name: "eleven", attempt: 11, bad: true}, {name: "negative", attempt: -1, bad: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := Delay(tc.attempt)
			if (err != nil) != tc.bad || got != time.Duration(tc.ms)*time.Millisecond {
				t.Fatalf("delay %v %v", got, err)
			}
		})
	}
}

func TestParamsAndNext(t *testing.T) {
	for _, p := range []Params{{}, {Base: -1, MaxAttempts: 1}, {Base: 1, CapExponent: -1, MaxAttempts: 1}, {Base: 1, MaxAttempts: 0}, {Base: math.MaxInt64, CapExponent: 1, MaxAttempts: 2}, {Base: 1, CapExponent: 63, MaxAttempts: 64}} {
		if err := p.Validate(); err == nil {
			t.Fatalf("accepted invalid %v", p)
		}
		if _, err := p.Delay(1); err == nil {
			t.Fatal("delay accepted invalid params")
		}
	}
	if err := Default().Validate(); err != nil {
		t.Fatal(err)
	}
}

func TestNext(t *testing.T) {
	now := time.Unix(0, 0)
	at, pending, err := Next(1, now)
	if err != nil || pending || at != now.Add(100*time.Millisecond) {
		t.Fatalf("next %v %v %v", at, pending, err)
	}
	at, pending, err = Next(10, now)
	if err != nil || !pending || !at.IsZero() {
		t.Fatalf("final %v %v %v", at, pending, err)
	}
	if _, _, err := Next(11, now); err == nil {
		t.Fatal("attempt 11")
	}
}
