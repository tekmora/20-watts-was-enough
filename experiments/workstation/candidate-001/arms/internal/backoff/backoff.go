// Package backoff implements candidate-001 shared retries. See
// experiments/candidates/001-adaptive-topology.md, Cluster-placement track, Arms.
// This is NO_RESULT development code; it supplies no scientific evidence.
package backoff

import (
	"fmt"
	"math"
	"time"
)

// Params is value-owned; no global mutable retry configuration exists.
type Params struct {
	Base                     time.Duration
	CapExponent, MaxAttempts int
}

// Default returns the frozen R4 schedule (attempts are one-based).
func Default() Params { return Params{Base: 100 * time.Millisecond, CapExponent: 5, MaxAttempts: 10} }

// Validate rejects invalid bounds and duration overflow at the largest exponent.
func (p Params) Validate() error {
	if p.Base <= 0 || p.CapExponent < 0 || p.MaxAttempts < 1 {
		return fmt.Errorf("backoff params: invalid base, cap exponent or max attempts")
	}
	exponent := min(p.CapExponent, p.MaxAttempts-1)
	if exponent > 62 || int64(p.Base) > math.MaxInt64>>exponent {
		return fmt.Errorf("backoff params: duration overflow")
	}
	return nil
}

// Delay returns the frozen schedule for a failed attempt in [1,10].
func Delay(attempt int) (time.Duration, error) { return Default().Delay(attempt) }

// Delay returns Base * 2^min(attempt-1, CapExponent).
func (p Params) Delay(attempt int) (time.Duration, error) {
	if err := p.Validate(); err != nil {
		return 0, fmt.Errorf("backoff delay: %w", err)
	}
	if attempt < 1 || attempt > p.MaxAttempts {
		return 0, fmt.Errorf("backoff delay: attempt %d outside [1,%d]", attempt, p.MaxAttempts)
	}
	return p.Base << min(attempt-1, p.CapExponent), nil
}

// Next returns the retry time, or pending after the final failed attempt.
func Next(attempt int, now time.Time) (at time.Time, pending bool, err error) {
	delay, err := Delay(attempt)
	if err != nil {
		return time.Time{}, false, fmt.Errorf("backoff next: %w", err)
	}
	if attempt == Default().MaxAttempts {
		return time.Time{}, true, nil
	}
	return now.Add(delay), false, nil
}
