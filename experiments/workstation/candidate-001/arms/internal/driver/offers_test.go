package driver

import (
	"fmt"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
)

func tracked(id string, node, owner int, expires time.Time) agent.Offer {
	r := reservation(id, owner, 1)
	r.Node = node
	return agent.Offer{ID: id + "/offer", Reservation: r, Expires: expires}
}
func checkBook(t *testing.T, b *offerBook, want int) {
	t.Helper()
	check(t, len(b.heap) == want && len(b.byID) == want && len(b.byNode) == want && len(b.byReservation) == want, "offer indexes disagree: %d/%d/%d/%d want %d", len(b.heap), len(b.byID), len(b.byNode), len(b.byReservation), want)
	for i, entry := range b.heap {
		check(t, entry.index == i && b.byID[entry.offer.ID] == entry && b.byNode[entry.offer.Reservation.Node] == entry, "heap index %d inconsistent", i)
	}
}
func TestOfferBookReplacementAndRemoval(t *testing.T) {
	b := newOfferBook()
	for node := 0; node < 4; node++ {
		b.track(tracked(fmt.Sprint(node), node*4, node%2, epoch().Add(time.Duration(4-node)*time.Second)))
	}
	checkBook(t, &b, 4)
	b.track(tracked("replacement", 0, 2, epoch().Add(time.Second)))
	checkBook(t, &b, 4)
	check(t, b.byID["0/offer"] == nil, "replacement retained old ID")
	check(t, b.wake().Equal(epoch().Add(time.Second+time.Nanosecond)), "replacement heap.Fix wake")
	b.track(tracked("replacement-later", 0, 2, epoch().Add(5*time.Second)))
	checkBook(t, &b, 4)
	b.remove(b.byReservation["2"])
	checkBook(t, &b, 3)
	b.removeSet(b.byOwner[1])
	checkBook(t, &b, 1)
	b.removeSet(b.byUID["replacement-later"])
	checkBook(t, &b, 0)
	check(t, len(b.byUID) == 0 && len(b.byOwner) == 0 && b.wake().IsZero(), "secondary indexes leaked")
}
func TestOfferBookExpiryBoundary(t *testing.T) {
	b := newOfferBook()
	for node := 0; node < 4; node++ {
		b.track(tracked(fmt.Sprint(node), node*4, 1, epoch().Add(time.Second)))
	}
	b.expire(epoch().Add(time.Second))
	checkBook(t, &b, 4)
	b.expire(epoch().Add(time.Second + time.Nanosecond))
	checkBook(t, &b, 0)
	check(t, len(b.byUID) == 0 && len(b.byOwner) == 0, "expiry leaked secondary indexes")
}
