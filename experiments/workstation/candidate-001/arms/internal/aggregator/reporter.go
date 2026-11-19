package aggregator

import (
	"fmt"
	"math"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/sample"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/scarcity"
)

type cadence struct {
	seq  uint64
	next time.Time
	set  bool
}

// Reporter emits at most one report/channel/second, on caller-supplied ticks.
// Sender epochs change only by constructing a new reporter. No retries queue.
type Reporter struct {
	sender         int
	epoch          uint64
	replica, agent cadence
	counts         Counters
}

func NewReporter(sender int, epoch uint64) (*Reporter, error) {
	if sender < 0 || sender >= sample.MaxNodes {
		return nil, fmt.Errorf("reporter new: invalid sender %d", sender)
	}
	return &Reporter{sender: sender, epoch: epoch}, nil
}

// Replica copies a per-class R16 snapshot into the next upward report.
func (r *Reporter) Replica(pending []uint16, now time.Time) (ReplicaReport, bool, error) {
	if len(pending) == 0 || len(pending) > sample.MaxNodes {
		return ReplicaReport{}, false, fmt.Errorf("replica report: invalid class count")
	}
	ok, err := r.replica.tick(now)
	if err != nil || !ok {
		return ReplicaReport{}, false, reportError("replica", err)
	}
	r.counts.ReplicaToAggregator.Count++
	r.counts.ReplicaToAggregator.Bytes += uint64(2 * len(pending))
	return ReplicaReport{Sender: r.sender, Epoch: r.epoch, Seq: r.replica.seq,
		SentAt: now, Pending: append([]uint16{}, pending...)}, true, nil
}

// Agent copies R17 per-shard free resources into the next upward report.
func (r *Reporter) Agent(free []res.Resources, now time.Time) (AgentReport, bool, error) {
	if err := validateFree(r.sender, free); err != nil {
		return AgentReport{}, false, fmt.Errorf("agent report: %w", err)
	}
	ok, err := r.agent.tick(now)
	if err != nil || !ok {
		return AgentReport{}, false, reportError("agent", err)
	}
	r.counts.AgentToAggregator.Count++
	r.counts.AgentToAggregator.Bytes += uint64(24 * len(free))
	return AgentReport{Sender: r.sender, Epoch: r.epoch, Seq: r.agent.seq,
		SentAt: now, Free: append([]res.Resources{}, free...)}, true, nil
}

func (c *cadence) tick(now time.Time) (bool, error) {
	if c.set && now.Before(c.next) {
		return false, nil
	}
	if c.seq == math.MaxUint64 {
		return false, fmt.Errorf("report sequence: uint64 exhausted")
	}
	c.seq++
	c.next, c.set = now.Add(scarcity.Cadence), true
	return true, nil
}

func reportError(channel string, err error) error {
	if err != nil {
		return fmt.Errorf("%s report: %w", channel, err)
	}
	return nil
}

// Counters is a sender-side snapshot; do not add it to receiver accounting
// for the same messages when computing the F9 channel totals.
func (r *Reporter) Counters() Counters { return r.counts }
