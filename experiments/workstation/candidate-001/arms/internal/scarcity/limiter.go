package scarcity

import (
	"fmt"
	"time"
)

// Cadence and Lifetime are the frozen reporting period and inclusive validity.
const (
	Cadence  = time.Second
	Lifetime = 3 * time.Second
)

// Limiter is a serialized token bucket, with capacity and refill in bits.
// Fractional tokens are retained as bit-nanoseconds, avoiding float rounding.
// Construct with NewLimiter; its zero value refuses sends.
type Limiter struct {
	capacity, rate, tokens int64
	last                   time.Time
	started                bool
}

// NewLimiter validates the frozen burst-one, 24-bit/s channel parameters.
func NewLimiter(capacity, rate int64) (*Limiter, error) {
	if capacity != MessageBits || rate != RateBits {
		return nil, fmt.Errorf("scarcity limiter: require capacity 24 bits and rate 24 bit/s")
	}
	return &Limiter{capacity: capacity, rate: rate, tokens: capacity * int64(time.Second)}, nil
}

// Allow consumes 24 bits only if available. A denied send retains no message.
// Backward timestamps neither refill nor consume tokens.
func (l *Limiter) Allow(now time.Time) bool {
	if l.capacity == 0 || l.started && now.Before(l.last) {
		return false
	}
	if l.started {
		// A full second fills this burst-one bucket; cap before multiplying.
		delta := min(now.Sub(l.last), Cadence)
		l.tokens = min(l.capacity*int64(time.Second), l.tokens+int64(delta)*l.rate)
	}
	l.last, l.started = now, true
	cost := int64(MessageBits) * int64(time.Second)
	if l.tokens < cost {
		return false
	}
	l.tokens -= cost
	return true
}
