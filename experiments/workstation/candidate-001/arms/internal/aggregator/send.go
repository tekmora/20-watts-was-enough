package aggregator

import (
	"fmt"
	"math"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/scarcity"
)

// Send offers one current frame to a destination on a one-second cadence.
// Each cadence publishes one snapshot/version shared by all destinations.
// Denied sends are deferred until the next call at a cadence tick; no queue.
func (a *Aggregator) Send(destination int, now time.Time) (scarcity.Versioned, bool, error) {
	if destination < 0 || destination >= len(a.destinations) {
		return scarcity.Versioned{}, false, fmt.Errorf("aggregator send: invalid destination %d", destination)
	}
	d := &a.destinations[destination]
	if d.set && now.Before(d.next) {
		return scarcity.Versioned{}, false, nil
	}
	if a.framed && now.Before(a.frameAt) {
		return scarcity.Versioned{}, false, fmt.Errorf("aggregator send: backward clock")
	}
	if err := a.publish(now); err != nil {
		return scarcity.Versioned{}, false, fmt.Errorf("aggregator send: %w", err)
	}
	d.next, d.set = now.Add(scarcity.Cadence), true
	if !d.limiter.Allow(now) {
		return scarcity.Versioned{}, false, nil
	}
	a.counts.AggregatorToAgent.Count++
	a.counts.AggregatorToAgent.Bytes += scarcity.MessageBits / 8
	return a.frame, true, nil
}

func (a *Aggregator) publish(now time.Time) error {
	if a.framed && now.Sub(a.frameAt) < scarcity.Cadence {
		return nil
	}
	if a.frame.Version == math.MaxUint16 {
		return fmt.Errorf("context version: uint16 exhausted within aggregator epoch")
	}
	a.frame = scarcity.Versioned{Code: a.Code(now), Version: a.frame.Version + 1}
	a.frameAt, a.framed = now, true
	return nil
}
