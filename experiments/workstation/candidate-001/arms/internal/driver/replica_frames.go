package driver

import (
	"fmt"
	"slices"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/wire"
)

func (r *Replica) agentIndex(peer Peer) (int, bool) {
	for i, configured := range r.cfg.AgentPeers {
		if peer == configured {
			return i, true
		}
	}
	return 0, false
}
func (r *Replica) message(ag int, id string, msg any) ([]Effect, error) {
	if r.closed[ag] {
		r.counts.MessagesUndeliverable++
		return nil, nil
	}
	effects, err := send(r.cfg.AgentPeers[ag], id, msg)
	if err != nil {
		return nil, fmt.Errorf("replica message: %w", err)
	}
	return effects, nil
}
func (r *Replica) frame(f Frame) ([]Effect, error) {
	ag, ok := r.agentIndex(f.Peer)
	if !ok || r.closed[ag] {
		r.counts.fault(f.Envelope.Type + "_peer")
		return nil, nil
	}
	msg, err := wire.Decode(f.Envelope)
	if err != nil {
		r.counts.fault("decode")
		return nil, nil
	}
	switch m := msg.(type) {
	case wire.AdmitResult:
		return r.admitted(f.Envelope.ID, m, ag)
	case wire.Offer:
		return r.offer(m.Offer, ag)
	case wire.AcceptResult:
		return r.accepted(m, ag)
	default:
		r.counts.fault(f.Envelope.Type + "_unexpected")
	}
	return nil, nil
}
func (r *Replica) enqueueReservations(p *replicaPod) ([]Effect, error) {
	var effects []Effect
	var gone []string
	for _, reservation := range p.reservations {
		ag := reservation.Node % agent.AgentsPerCell
		if r.closed[ag] {
			r.counts.EnqueuesUndeliverable++
			gone = append(gone, reservation.ID)
			continue
		}
		output, err := send(r.cfg.AgentPeers[ag], reservation.ID, wire.Enqueue{Reservation: reservation, Now: r.now})
		if err != nil {
			return nil, fmt.Errorf("enqueue reservation: %w", err)
		}
		r.enqueues[reservation.ID] = p
		r.counts.EnqueuesSent++
		effects = append(effects, output...)
	}
	for _, id := range gone {
		output, err := r.reservationGone(p, id)
		if err != nil {
			return nil, fmt.Errorf("undeliverable reservation: %w", err)
		}
		effects = append(effects, output...)
	}
	return effects, nil
}
func (r *Replica) admitted(id string, result wire.AdmitResult, ag int) ([]Effect, error) {
	p := r.enqueues[id]
	if p == nil || !reservationOnAgent(p, id, ag) {
		r.counts.AdmitResultsStale++
		return nil, nil
	}
	delete(r.enqueues, id)
	if result.Accepted {
		return nil, nil
	}
	r.counts.EnqueuesRefused++
	return r.reservationGone(p, id)
}
func reservationOnAgent(p *replicaPod, id string, ag int) bool {
	for _, reservation := range p.reservations {
		if reservation.ID == id {
			return reservation.Node%agent.AgentsPerCell == ag
		}
	}
	return false
}
func (r *Replica) reservationGone(p *replicaPod, id string) ([]Effect, error) {
	r.forgetReservation(p, id)
	actions, err := p.coordinator.OnReservationGone(id, r.now)
	if err != nil {
		return nil, fmt.Errorf("reservation gone: %w", err)
	}
	return r.apply(p, actions, "binding_completion")
}
func (r *Replica) offer(o agent.Offer, ag int) ([]Effect, error) {
	r.counts.OffersReceived++
	if o.Reservation.Owner != r.cfg.Index {
		r.counts.fault("offer_foreign")
		return nil, nil
	}
	node := o.Reservation.Node
	if node < 0 || node >= len(r.cfg.Nodes) || node%agent.AgentsPerCell != ag {
		r.counts.fault("offer_peer_mismatch")
		return nil, nil
	}
	p := r.pods[o.Reservation.PodUID]
	if p == nil || p.coordinator == nil {
		r.counts.OffersOrphaned++
		output, err := r.message(ag, o.Reservation.ID, wire.Cancel{ID: o.Reservation.ID, Now: r.now})
		if len(output) > 0 {
			r.counts.CancelsSent++
		}
		return output, err
	}
	return r.apply(p, p.coordinator.OnOffer(o, r.now), "binding_completion")
}
func (r *Replica) accepted(m wire.AcceptResult, ag int) ([]Effect, error) {
	// At most MaxPods active accepts; sorting makes matching deterministic.
	for _, uid := range r.sortedUIDs() {
		p := r.pods[uid]
		if p.phase != replicaAccepting || p.acceptID != m.OfferID || m.OfferID == "" {
			continue
		}
		if len(p.reservations) == 0 || p.reservations[0].Node%agent.AgentsPerCell != ag {
			break
		}
		p.acceptID = ""
		actions, err := p.coordinator.OnAccepted(m.OfferID, m.Accepted, r.now)
		if err != nil {
			return nil, fmt.Errorf("accept acknowledgement: %w", err)
		}
		if !m.Accepted {
			r.forgetReservation(p, p.reservations[0].ID)
		}
		reason := "binding_completion"
		if !r.now.Before(r.cfg.CellDeadline) {
			reason = "cell_deadline"
		}
		return r.apply(p, actions, reason)
	}
	r.counts.AcceptResultsStale++
	return nil, nil
}
func (r *Replica) closeAgent(peer Peer) ([]Effect, error) {
	if r.reporter != nil && peer == r.cfg.Aggregator {
		r.aggregatorClosed = true
		return nil, nil
	}
	ag, ok := r.agentIndex(peer)
	if !ok {
		r.counts.fault("peer_unknown")
		return nil, nil
	}
	r.closed[ag] = true
	var effects []Effect
	for _, uid := range r.sortedUIDs() {
		p := r.pods[uid]
		if p.coordinator == nil {
			continue
		}
		for _, reservation := range slices.Clone(p.reservations) {
			if reservation.Node%agent.AgentsPerCell != ag {
				continue
			}
			output, err := r.reservationGone(p, reservation.ID)
			if err != nil {
				return nil, fmt.Errorf("close agent pod %s: %w", uid, err)
			}
			effects = append(effects, output...)
		}
	}
	return effects, nil
}
