package driver

import (
	"fmt"
	"slices"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/owner"
)

func (r *Replica) sortedUIDs() []string {
	uids := make([]string, 0, len(r.pods))
	// MaxPods bounds this map; sort before any effect-producing traversal.
	for uid := range r.pods {
		uids = append(uids, uid)
	}
	slices.Sort(uids)
	return uids
}
func (r *Replica) snapshotLeases(leases []owner.Lease) {
	r.leases = make([]owner.Lease, 0, len(leases))
	// Input snapshot length bounds validation, as in the agent role.
	for _, lease := range leases {
		if lease.Replica < 0 || lease.Replica >= r.cfg.Replicas {
			r.counts.fault("lease_range")
			continue
		}
		r.leases = append(r.leases, lease)
	}
}
func (r *Replica) timeWork() ([]Effect, error) {
	if !r.now.Before(r.cfg.CellDeadline) {
		return r.deadlineWork()
	}
	var effects []Effect
	live := owner.Live(r.leases, r.now)
	if !slices.Equal(live, r.live) {
		r.live = live
		r.counts.RehashPasses++
		r.recordRehash()
		output, err := r.rehash()
		if err != nil {
			return nil, fmt.Errorf("rehash: %w", err)
		}
		effects = append(effects, output...)
	}
	if !r.started && !r.now.Before(r.cfg.CellStart) {
		r.started = true
		output, err := r.startTracked()
		if err != nil {
			return nil, fmt.Errorf("cell start: %w", err)
		}
		effects = append(effects, output...)
	}
	output, err := r.retryDue()
	if err != nil {
		return nil, fmt.Errorf("due retries: %w", err)
	}
	effects = append(effects, output...)
	output, err = r.report()
	if err != nil {
		return nil, fmt.Errorf("pending report: %w", err)
	}
	return append(effects, output...), nil
}
func (r *Replica) rehash() ([]Effect, error) {
	var effects []Effect
	for _, uid := range r.sortedUIDs() {
		output, err := r.rehashPod(r.pods[uid])
		if err != nil {
			return nil, fmt.Errorf("rehash pod %s: %w", uid, err)
		}
		effects = append(effects, output...)
	}
	return effects, nil
}
func (r *Replica) rehashPod(p *replicaPod) ([]Effect, error) {
	if p.tombstone || p.call != nil {
		return nil, nil
	}
	if p.a2 != nil {
		return r.rehashA2(p)
	}
	if !r.owns(p) {
		if p.coordinator != nil {
			return r.loseOwnership(p)
		}
		return nil, nil
	}
	if p.coordinator != nil {
		return nil, nil
	}
	effects, err := r.start(p)
	if err != nil {
		return nil, fmt.Errorf("gain ownership: %w", err)
	}
	if p.coordinator != nil || p.a2 != nil {
		r.counts.OwnershipGained++
	}
	return effects, nil
}
func (r *Replica) startTracked() ([]Effect, error) {
	var effects []Effect
	for _, uid := range r.sortedUIDs() {
		output, err := r.start(r.pods[uid])
		if err != nil {
			return nil, fmt.Errorf("start pod %s: %w", uid, err)
		}
		effects = append(effects, output...)
	}
	return effects, nil
}
func (r *Replica) retryDue() ([]Effect, error) {
	var effects []Effect
	// One retry per pod per event; Probe cannot immediately schedule another.
	bound := len(r.retries.heap)
	for n := 0; n < bound && len(r.retries.heap) > 0; n++ {
		e := r.retries.heap[0]
		if e.at.After(r.now) {
			break
		}
		p := r.pods[e.uid]
		output, err := r.probe(p)
		if err != nil {
			return nil, fmt.Errorf("retry pod %s: %w", e.uid, err)
		}
		effects = append(effects, output...)
	}
	return effects, nil
}
func (r *Replica) deadlineWork() ([]Effect, error) {
	if r.deadlineRan {
		return nil, nil
	}
	effects, err := r.deadline()
	if err != nil {
		return nil, fmt.Errorf("deadline work: %w", err)
	}
	reports, err := r.report()
	if err != nil {
		return nil, fmt.Errorf("deadline report: %w", err)
	}
	return append(effects, reports...), nil
}
func (r *Replica) deadline() ([]Effect, error) {
	if r.deadlineRan {
		return nil, nil
	}
	r.deadlineRan = true
	r.dropQueued()
	var effects []Effect
	for _, uid := range r.sortedUIDs() {
		p := r.pods[uid]
		if (p.coordinator == nil && p.a2 == nil) || p.call != nil {
			continue
		}
		output, err := r.expirePod(p)
		if err != nil {
			return nil, fmt.Errorf("deadline pod %s: %w", uid, err)
		}
		effects = append(effects, output...)
	}
	return effects, nil
}

// Wake returns the next retry, strict lease expiry, cell start or cell deadline.
func (r *Replica) Wake() time.Time {
	if r.deadlineRan {
		return time.Time{}
	}
	wake := earlier(r.cfg.CellDeadline, r.retries.wake())
	if r.reporter != nil {
		wake = earlier(wake, r.cadence.wake())
	}
	if r.now.Before(r.cfg.CellStart) && len(r.pods) > 0 {
		wake = earlier(wake, r.cfg.CellStart)
	}
	// Snapshot length bounds traversal; exact lease expiry remains live.
	for _, lease := range r.leases {
		expiry := lease.RenewTime.Add(lease.Duration)
		if !expiry.Before(r.now) {
			wake = earlier(wake, expiry.Add(time.Nanosecond))
		}
	}
	return wake
}

func (r *Replica) recordRehash() {
	if len(r.counts.RehashLog) >= r.cfg.RehashLogMax {
		r.counts.RehashLogDropped++
		return
	}
	r.counts.RehashLog = append(r.counts.RehashLog, RehashEntry{At: r.now, Live: slices.Clone(r.live)})
}
