package driver

import (
	"fmt"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/wire"
)

func (a *Agent) frame(f Frame, now time.Time) ([]Effect, error) {
	msg, err := wire.Decode(f.Envelope)
	if err != nil {
		a.counts.fault("decode")
		return nil, nil
	}
	switch m := msg.(type) {
	case wire.Enqueue:
		return a.admission(f, m.Reservation, now, false)
	case wire.Admit:
		return a.admission(f, m.Reservation, now, true)
	case wire.Accept:
		return a.accept(f, m.OfferID, now)
	case wire.Cancel:
		a.withdraw(f.Peer, m.ID, "", now, true)
	case wire.Release:
		a.withdraw(f.Peer, m.ID, m.Reason, now, false)
	case wire.VersionedCode:
		a.contextFrame(f.Peer, m, now)
	default:
		a.counts.fault(f.Envelope.Type + "_unexpected")
	}
	return nil, nil
}
func (a *Agent) identity(peer Peer, owner int) error {
	if owner < 0 || owner >= a.replicas {
		return a.identityFault("owner_range")
	}
	if peer < 0 || (a.context != nil && peer == a.aggregator) {
		return a.identityFault("owner_mismatch")
	}
	if bound, ok := a.peers[peer]; ok && bound != owner {
		return a.identityFault("owner_mismatch")
	}
	if old, ok := a.owners[owner]; ok && old != peer {
		delete(a.peers, old)
		a.counts.PeerRebinds++
	}
	a.peers[peer], a.owners[owner] = owner, peer
	return nil
}
func (a *Agent) identityFault(reason string) error {
	a.counts.fault(reason)
	return fmt.Errorf("driver agent identity: %s", reason)
}
func (a *Agent) admission(f Frame, r agent.Reservation, now time.Time, synchronous bool) ([]Effect, error) {
	err := a.identity(f.Peer, r.Owner)
	accepted := false
	if err == nil {
		if synchronous {
			accepted, err = a.core.Admit(r, now)
		} else {
			err = a.core.Enqueue(r, now)
			accepted = err == nil
		}
	}
	return send(f.Peer, f.Envelope.ID, wire.AdmitResult{Accepted: accepted && err == nil, Error: errorText(err)})
}
func (a *Agent) accept(f Frame, id string, now time.Time) ([]Effect, error) {
	owner, bound := a.peers[f.Peer]
	if !bound {
		a.counts.fault("accept_unbound")
		return a.refuseAccept(f, id, "accept_unbound")
	}
	entry := a.offers.byID[id]
	if entry == nil {
		a.counts.AcceptsStale++
		return a.refuseAccept(f, id, "stale offer")
	}
	if entry.offer.Reservation.Owner != owner {
		a.counts.fault("accept_foreign")
		return a.refuseAccept(f, id, "accept_foreign")
	}
	ok, err := a.core.Accept(id, now)
	a.offers.remove(entry)
	return send(f.Peer, f.Envelope.ID, wire.AcceptResult{OfferID: id, Accepted: ok && err == nil, Error: errorText(err)})
}
func (a *Agent) refuseAccept(f Frame, id, reason string) ([]Effect, error) {
	return send(f.Peer, f.Envelope.ID, wire.AcceptResult{OfferID: id, Error: reason})
}
func (a *Agent) withdraw(peer Peer, id, reason string, now time.Time, cancel bool) {
	owner, bound := a.peers[peer]
	if !bound {
		if cancel {
			a.counts.fault("cancel_unbound")
		} else {
			a.counts.fault("release_unbound")
		}
		return
	}
	if trackedOwner, ok := a.core.Owner(id); ok && trackedOwner != owner {
		a.counts.fault("withdraw_foreign")
		return
	}
	if cancel {
		a.core.Cancel(id, now)
	} else {
		a.core.Release(id, reason, now)
	}
	a.offers.remove(a.offers.byReservation[id])
}
func (a *Agent) contextFrame(peer Peer, msg wire.VersionedCode, now time.Time) {
	if a.context == nil || peer != a.aggregator {
		a.counts.fault("context_foreign")
		return
	}
	v, err := msg.Versioned()
	if err != nil {
		a.counts.fault("context_decode")
		return
	}
	if a.context.AcceptContext(v, now) {
		a.counts.ContextAccepted++
	} else {
		a.counts.ContextRefused++
	}
}
