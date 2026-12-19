package runner

import (
	"context"
	"fmt"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/driver"
)

type source struct {
	events    chan driver.Event
	local     []driver.PeerClosed // Loop-owned; at most one entry per known peer.
	localSeen map[driver.Peer]bool
	peerLimit int
	timing    Timing
	counts    *counts
}

func newSource(capacity, peers int, timing Timing, c *counts) *source {
	return &source{events: make(chan driver.Event, capacity), peerLimit: peers, timing: timing, counts: c, localSeen: make(map[driver.Peer]bool)}
}
func (s *source) emit(ctx context.Context, event driver.Event) bool {
	if ctx.Err() != nil {
		return false
	}
	select {
	case s.events <- event:
		s.counts.occupancy(len(s.events))
		return true
	default:
		s.counts.producerWaits.Add(1)
	}
	select {
	case s.events <- event:
		s.counts.occupancy(len(s.events))
		return true
	case <-ctx.Done():
		return false
	}
}
func (s *source) closed(peer driver.Peer) error {
	if peer < 0 || int(peer) >= s.peerLimit {
		return fmt.Errorf("runner local close: peer outside bound")
	}
	if !s.localSeen[peer] {
		s.localSeen[peer] = true
		s.local = append(s.local, driver.PeerClosed{Peer: peer})
	}
	return nil
}
func (s *source) next(ctx context.Context, wake time.Time) (driver.Event, error) {
	if err := ctx.Err(); err != nil {
		return nil, fmt.Errorf("runner source cancelled: %w", err)
	}
	if len(s.local) > 0 {
		event := s.local[0]
		s.local = s.local[1:]
		return event, nil
	}
	if !wake.IsZero() && !s.timing.Now().Before(wake) {
		return driver.Timer{}, nil
	}
	var timer <-chan time.Time
	if !wake.IsZero() {
		timer = s.timing.After(wake.Sub(s.timing.Now()))
		defer s.timing.Stop(timer)
	}
	return s.wait(ctx, timer)
}
func (s *source) wait(ctx context.Context, timer <-chan time.Time) (driver.Event, error) {
	for range s.peerLimit + 1 {
		select {
		case <-ctx.Done():
			return nil, fmt.Errorf("runner source wait: %w", ctx.Err())
		case event := <-s.events:
			if s.duplicateClosure(event) {
				continue
			}
			return event, nil
		case <-timer:
			return driver.Timer{}, nil
		}
	}
	return nil, fmt.Errorf("runner source: duplicate closure bound reached")
}
func (s *source) duplicateClosure(event driver.Event) bool {
	closed, ok := event.(driver.PeerClosed)
	if !ok || closed.Peer < 0 || int(closed.Peer) >= s.peerLimit {
		return false
	}
	if s.localSeen[closed.Peer] {
		return true
	}
	s.localSeen[closed.Peer] = true
	return false
}
