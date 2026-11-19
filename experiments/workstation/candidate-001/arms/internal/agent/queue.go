package agent

import (
	"fmt"
	"math"
	"strconv"
	"time"
)

// Enqueue adds one reservation to its node FIFO; queues share a 4096-entry cap.
func (a *Agent) Enqueue(r Reservation, now time.Time) error {
	a.expire(now)
	if err := a.validate(r, now); err != nil {
		return fmt.Errorf("agent enqueue: %w", err)
	}
	if a.queued == QueueCapacity {
		a.counts.AgentRejects["queue_full"]++
		return fmt.Errorf("agent enqueue: queue_full")
	}
	a.entries[r.ID] = &entry{reservation: r}
	a.nodes[r.Node].queue = append(a.nodes[r.Node].queue, r.ID)
	a.queued++
	return nil
}

// Pump emits new offers in node-index order, never bypassing a FIFO head.
// Exactly two seconds is live; expiry is strictly after the offer deadline.
func (a *Agent) Pump(now time.Time) []Offer {
	a.expire(now)
	offers := make([]Offer, 0, len(a.order))
	// order is bounded by the constructor's sample.MaxNodes bound.
	for _, node := range a.order {
		if offer, ok := a.offerHead(node, now); ok {
			offers = append(offers, offer)
		}
	}
	return offers
}

func (a *Agent) offerHead(node int, now time.Time) (Offer, bool) {
	q := a.nodes[node].queue
	if len(q) == 0 || a.serial == math.MaxUint64 {
		return Offer{}, false
	}
	e := a.entries[q[0]]
	if e.offer != nil {
		return Offer{}, false
	}
	fits, err := a.fits(e.reservation)
	// Ownership is checked at insertion; failure refuses an offer, without debit.
	if err != nil || !fits {
		return Offer{}, false
	}
	if a.gate != nil && !a.gate.Allow(e.reservation, now) {
		return Offer{}, false
	}
	a.serial++
	offer := Offer{ID: e.reservation.ID + "/offer/" + strconv.FormatUint(a.serial, 10), Reservation: e.reservation, Expires: now.Add(OfferLifetime)}
	e.offer = &offer
	a.counts.Offers++
	return offer, true
}

// Accept rechecks joint fit; stale/expired offers are refused without a debit.
func (a *Agent) Accept(offerID string, now time.Time) (bool, error) {
	a.expire(now)
	// MaxTracked bounds the scan; offer IDs are unique per Agent lifetime.
	for id, e := range a.entries {
		if e.offer == nil || e.offer.ID != offerID {
			continue
		}
		fits, err := a.fits(e.reservation)
		if err != nil {
			return false, fmt.Errorf("agent accept: %w", err)
		}
		if !fits {
			a.remove(id, false)
			a.counts.AgentRejects["capacity"]++
			return false, nil
		}
		a.dequeue(e.reservation)
		e.offer = nil
		e.accepted = true
		a.counts.Accepts++
		return true, nil
	}
	return false, nil
}

// Cancel withdraws a reservation, counting only a still-live offered entry.
func (a *Agent) Cancel(id string, now time.Time) { a.expire(now); a.remove(id, true) }

// Admit is A2 synchronous admission, without a queue entry or an offer.
func (a *Agent) Admit(r Reservation, now time.Time) (bool, error) {
	a.expire(now)
	if err := a.validate(r, now); err != nil {
		return false, fmt.Errorf("agent admit: %w", err)
	}
	fits, err := a.fits(r)
	if err != nil {
		return false, fmt.Errorf("agent admit: %w", err)
	}
	if !fits {
		a.counts.AgentRejects["capacity"]++
		return false, nil
	}
	a.entries[r.ID] = &entry{reservation: r, accepted: true}
	a.counts.Accepts++
	return true, nil
}

func (a *Agent) dequeue(r Reservation) {
	q := a.nodes[r.Node].queue
	// A node queue has at most QueueCapacity entries.
	for i, id := range q {
		if id == r.ID {
			a.nodes[r.Node].queue = append(q[:i], q[i+1:]...)
			a.queued--
			return
		}
	}
}

func (a *Agent) remove(id string, countCancel bool) {
	e, ok := a.entries[id]
	if !ok {
		return
	}
	if countCancel && e.offer != nil {
		a.counts.OfferCancels++
	}
	if !e.accepted {
		a.dequeue(e.reservation)
	}
	delete(a.entries, id)
}

func (a *Agent) expire(now time.Time) {
	// Deletion during a Go map range is defined; at most MaxTracked entries.
	for id, e := range a.entries {
		if e.reservation.Deadline.Before(now) {
			a.remove(id, false)
			continue
		}
		if e.offer != nil && e.offer.Expires.Before(now) {
			a.counts.OfferExpiries++
			a.remove(id, false)
		}
	}
}
