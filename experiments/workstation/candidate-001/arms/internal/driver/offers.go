package driver

import (
	"container/heap"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
)

type trackedOffer struct {
	offer agent.Offer
	index int
}
type offerHeap []*trackedOffer

// Len returns the current bounded offer count.
func (h offerHeap) Len() int { return len(h) }

// Less orders by expiry, breaking ties by node index.
func (h offerHeap) Less(i, j int) bool {
	if h[i].offer.Expires.Equal(h[j].offer.Expires) {
		return h[i].offer.Reservation.Node < h[j].offer.Reservation.Node
	}
	return h[i].offer.Expires.Before(h[j].offer.Expires)
}

// Swap updates both indexed heap positions.
func (h offerHeap) Swap(i, j int) { h[i], h[j] = h[j], h[i]; h[i].index = i; h[j].index = j }

// Push appends a previously untracked offer.
func (h *offerHeap) Push(x any) { e := x.(*trackedOffer); e.index = len(*h); *h = append(*h, e) }

// Pop removes and clears the final heap slot.
func (h *offerHeap) Pop() any {
	old := *h
	n := len(old) - 1
	e := old[n]
	old[n] = nil
	*h = old[:n]
	e.index = -1
	return e
}

type offerBook struct {
	heap          offerHeap
	byID          map[string]*trackedOffer
	byNode        map[int]*trackedOffer
	byReservation map[string]*trackedOffer
	byUID         map[string]map[string]*trackedOffer
	byOwner       map[int]map[string]*trackedOffer
}

func newOfferBook() offerBook {
	return offerBook{byID: make(map[string]*trackedOffer), byNode: make(map[int]*trackedOffer),
		byReservation: make(map[string]*trackedOffer), byUID: make(map[string]map[string]*trackedOffer), byOwner: make(map[int]map[string]*trackedOffer)}
}
func (b *offerBook) track(o agent.Offer) {
	e := b.byNode[o.Reservation.Node]
	if e != nil {
		b.unindex(e)
		e.offer = o
		heap.Fix(&b.heap, e.index)
	} else {
		e = &trackedOffer{offer: o}
		heap.Push(&b.heap, e)
	}
	b.byID[o.ID], b.byNode[o.Reservation.Node], b.byReservation[o.Reservation.ID] = e, e, e
	if b.byUID[o.Reservation.PodUID] == nil {
		b.byUID[o.Reservation.PodUID] = make(map[string]*trackedOffer)
	}
	if b.byOwner[o.Reservation.Owner] == nil {
		b.byOwner[o.Reservation.Owner] = make(map[string]*trackedOffer)
	}
	b.byUID[o.Reservation.PodUID][o.ID], b.byOwner[o.Reservation.Owner][o.ID] = e, e
}
func (b *offerBook) unindex(e *trackedOffer) {
	o := e.offer
	r := o.Reservation
	delete(b.byID, o.ID)
	delete(b.byNode, r.Node)
	delete(b.byReservation, r.ID)
	delete(b.byUID[r.PodUID], o.ID)
	delete(b.byOwner[r.Owner], o.ID)
	if len(b.byUID[r.PodUID]) == 0 {
		delete(b.byUID, r.PodUID)
	}
	if len(b.byOwner[r.Owner]) == 0 {
		delete(b.byOwner, r.Owner)
	}
}
func (b *offerBook) remove(e *trackedOffer) {
	if e == nil {
		return
	}
	heap.Remove(&b.heap, e.index)
	b.unindex(e)
}
func (b *offerBook) removeSet(entries map[string]*trackedOffer) {
	// Entries are a subset of the at-most-one-offer-per-owned-node index.
	for _, e := range entries {
		b.remove(e)
	}
}
func (b *offerBook) expire(now time.Time) {
	// Each iteration removes one entry; initial heap length <= owned nodes.
	bound := len(b.heap)
	for n := 0; n < bound && len(b.heap) > 0; n++ {
		e := b.heap[0]
		if !e.offer.Expires.Before(now) {
			return
		}
		b.remove(e)
	}
}
func (b *offerBook) wake() time.Time {
	if len(b.heap) == 0 {
		return time.Time{}
	}
	return b.heap[0].offer.Expires.Add(time.Nanosecond)
}
