package runner

import (
	"fmt"
	"sync"
	"time"
)

// Timing injects all executor clocks; Stop cancels an unused After timer.
type Timing struct {
	Now   func() time.Time                     // Receiver clock.
	After func(time.Duration) <-chan time.Time // Bounded timer factory.
	Stop  func(<-chan time.Time)               // Releases a fired or abandoned timer.
}

func (t Timing) validate() error {
	if t.Now == nil || t.After == nil || t.Stop == nil {
		return fmt.Errorf("runner timing: now, after and stop required")
	}
	return nil
}

// Timers retains only concurrently active timers; each caller must call Stop.
// The executor's Workers and task bounds bound concurrent callers.
type Timers struct {
	mu        sync.Mutex
	makeTimer func(time.Duration) *time.Timer
	active    map[<-chan time.Time]*time.Timer
}

// NewTimers adapts cmd's time.NewTimer to the injectable After/Stop seam.
func NewTimers(makeTimer func(time.Duration) *time.Timer) *Timers {
	return &Timers{makeTimer: makeTimer, active: make(map[<-chan time.Time]*time.Timer)}
}

// After creates one cmd-owned timer, released with Stop even when fired.
func (t *Timers) After(d time.Duration) <-chan time.Time {
	timer := t.makeTimer(d)
	t.mu.Lock()
	t.active[timer.C] = timer
	t.mu.Unlock()
	return timer.C
}

// Stop stops an abandoned timer and removes its retained state.
func (t *Timers) Stop(ch <-chan time.Time) {
	t.mu.Lock()
	timer := t.active[ch]
	delete(t.active, ch)
	t.mu.Unlock()
	if timer != nil {
		timer.Stop()
	}
}

type clock struct{ timing Timing }

func (c clock) Now() time.Time { return c.timing.Now() }
