package scarcity

import "time"

// Receiver retains the largest version within one aggregator epoch.
// Expiry does not reset the high-water mark; replay cannot revive old context.
type Receiver struct {
	last Versioned
	at   time.Time
	set  bool
}

// Accept ignores equal/smaller versions and invalid codes without refreshing age.
func (r *Receiver) Accept(v Versioned, now time.Time) bool {
	if _, err := v.Code.Encode(); err != nil {
		return false
	}
	if r.set && (v.Version <= r.last.Version || now.Before(r.at)) {
		return false
	}
	r.last, r.at, r.set = v, now, true
	return true
}

// Current returns zero once the last accepted code is older than three seconds.
// Exactly three seconds is live; a timestamp before receipt has no context.
func (r *Receiver) Current(now time.Time) Code {
	if !r.set || now.Before(r.at) || now.Sub(r.at) > Lifetime {
		return Code{}
	}
	return r.last.Code
}
