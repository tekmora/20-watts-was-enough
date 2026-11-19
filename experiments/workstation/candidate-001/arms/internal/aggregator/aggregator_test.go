package aggregator

import (
	"math"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/sample"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/scarcity"
)

var epoch = time.Unix(0, 0)
var unit = res.Resources{CPUm: 1, MemMi: 1, Slots: 1}

func newAggregator(t *testing.T) *Aggregator {
	t.Helper()
	a, err := New([]res.Resources{unit})
	if err != nil {
		t.Fatal(err)
	}
	return a
}

func observe(t *testing.T, a *Aggregator, report any) {
	t.Helper()
	if ok, err := a.Observe(report); err != nil || !ok {
		t.Fatalf("observe %v %v", ok, err)
	}
}

func TestCodeThresholds(t *testing.T) {
	for _, tc := range []struct {
		name   string
		demand uint16
		free   int64
		want   uint8
	}{
		{name: "no_demand", free: 4}, {name: "both_zero"},
		{name: "no_free", demand: 1, want: 3},
		{name: "below_quarter", demand: 1, free: 5},
		{name: "exact_quarter", demand: 1, free: 4, want: 1},
		{name: "between_quarter_half", demand: 2, free: 5, want: 1},
		{name: "exact_half", demand: 1, free: 2, want: 2},
		{name: "between_half_full", demand: 2, free: 3, want: 2},
		{name: "exact_full", demand: 1, free: 1, want: 3},
		{name: "above_full", demand: 2, free: 1, want: 3},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := newAggregator(t)
			observe(t, a, ReplicaReport{SentAt: epoch, Pending: []uint16{tc.demand}})
			observe(t, a, AgentReport{SentAt: epoch, Free: []res.Resources{{CPUm: tc.free, MemMi: tc.free, Slots: tc.free}}})
			want := scarcity.Code{CPU: tc.want, Mem: tc.want, Slots: tc.want}
			if got := a.Code(epoch); got != want {
				t.Fatalf("threshold %v want %v", got, want)
			}
		})
	}
}

func TestReportStaleness(t *testing.T) {
	for _, tc := range []struct {
		name      string
		age       time.Duration
		demandOld bool
		want      uint8
	}{
		{name: "demand_exact", age: 3 * time.Second, demandOld: true, want: 1},
		{name: "demand_expired", age: 3*time.Second + time.Nanosecond, demandOld: true},
		{name: "free_exact", age: 3 * time.Second, want: 1},
		{name: "free_expired", age: 3*time.Second + time.Nanosecond, want: 3},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := newAggregator(t)
			demandAt, freeAt := epoch.Add(tc.age), epoch
			if tc.demandOld {
				demandAt, freeAt = freeAt, demandAt
			}
			observe(t, a, ReplicaReport{SentAt: demandAt, Pending: []uint16{1}})
			observe(t, a, AgentReport{SentAt: freeAt, Free: []res.Resources{{CPUm: 4, MemMi: 4, Slots: 4}}})
			if got := a.Code(epoch.Add(tc.age)); got != (scarcity.Code{CPU: tc.want, Mem: tc.want, Slots: tc.want}) {
				t.Fatalf("staleness %v", got)
			}
		})
	}
}

func TestObserveOrdering(t *testing.T) {
	for _, channel := range []string{"replica", "agent"} {
		t.Run(channel, func(t *testing.T) {
			a := newAggregator(t)
			for _, tc := range []struct {
				name       string
				epoch, seq uint64
				want       bool
			}{
				{name: "first", epoch: 1, seq: 10, want: true},
				{name: "equal", epoch: 1, seq: 10},
				{name: "smaller", epoch: 1, seq: 9},
				{name: "newer_seq", epoch: 1, seq: 11, want: true},
				{name: "epoch_bump", epoch: 2, seq: 0, want: true},
				{name: "old_epoch_high_seq", epoch: 1, seq: math.MaxUint64},
			} {
				t.Run(tc.name, func(t *testing.T) {
					var report any = ReplicaReport{Epoch: tc.epoch, Seq: tc.seq, SentAt: epoch, Pending: []uint16{1}}
					if channel == "agent" {
						report = AgentReport{Epoch: tc.epoch, Seq: tc.seq, SentAt: epoch, Free: []res.Resources{unit}}
					}
					if ok, err := a.Observe(report); err != nil || ok != tc.want {
						t.Fatalf("order %v %v", ok, err)
					}
				})
			}
			if a.counts.ReplicaToAggregator.Count+a.counts.AgentToAggregator.Count != 6 {
				t.Fatal("ignored transmissions not charged")
			}
		})
	}
}

func TestSumAllSendersShardsAndCopy(t *testing.T) {
	classes := []res.Resources{{CPUm: 1, MemMi: 2, Slots: 1}, {CPUm: 2, MemMi: 1, Slots: 1}}
	a, err := New(classes)
	if err != nil {
		t.Fatal(err)
	}
	classes[0].CPUm = 1000
	pending := []uint16{1, 1}
	observe(t, a, ReplicaReport{SentAt: epoch, Pending: pending})
	observe(t, a, ReplicaReport{Sender: 1, SentAt: epoch, Pending: pending})
	pending[0] = 65535
	free := []res.Resources{{CPUm: 4, MemMi: 4, Slots: 4}, {CPUm: 4, MemMi: 4, Slots: 4}}
	for sender := range 4 {
		observe(t, a, AgentReport{Sender: sender, SentAt: epoch, Free: free})
	}
	free[0].CPUm = 0
	if code := a.Code(epoch); code != (scarcity.Code{}) {
		t.Fatalf("sum/copy %v", code)
	}
	c := a.Counters()
	if c.ReplicaToAggregator != (scarcity.Traffic{Count: 2, Bytes: 8}) ||
		c.AgentToAggregator != (scarcity.Traffic{Count: 4, Bytes: 192}) {
		t.Fatalf("payload accounting %v", c)
	}
	c.ReplicaToAggregator.Count = 100
	if a.Counters().ReplicaToAggregator.Count != 2 {
		t.Fatal("counter snapshot aliases state")
	}
}

func TestCodeOverflowSafe(t *testing.T) {
	a, err := New([]res.Resources{{CPUm: math.MaxInt64, MemMi: math.MaxInt64, Slots: 1}})
	if err != nil {
		t.Fatal(err)
	}
	observe(t, a, ReplicaReport{SentAt: epoch, Pending: []uint16{65535}})
	for sender := range 4 {
		observe(t, a, AgentReport{Sender: sender, SentAt: epoch, Free: []res.Resources{{CPUm: math.MaxInt64, MemMi: math.MaxInt64, Slots: math.MaxInt64}}})
	}
	if got := a.Code(epoch); got != (scarcity.Code{CPU: 3, Mem: 3}) {
		t.Fatalf("overflow changed code %v", got)
	}
}

func TestObserveValidation(t *testing.T) {
	a := newAggregator(t)
	for _, tc := range []struct {
		name   string
		report any
	}{
		{name: "type", report: "report"},
		{name: "replica_sender", report: ReplicaReport{Sender: -1, Pending: []uint16{1}}},
		{name: "replica_bound", report: ReplicaReport{Sender: sample.MaxNodes, Pending: []uint16{1}}},
		{name: "classes", report: ReplicaReport{}},
		{name: "agent_sender", report: AgentReport{Sender: 4}},
		{name: "negative_free", report: AgentReport{Free: []res.Resources{{CPUm: -1}}}},
		{name: "shard_bound", report: AgentReport{Free: make([]res.Resources, sample.MaxNodes/100+2)}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if ok, err := a.Observe(tc.report); ok || err == nil {
				t.Fatal("invalid report accepted")
			}
		})
	}
	if a.Counters() != (Counters{}) {
		t.Fatal("invalid input charged as typed payload")
	}
	if _, err := New(nil); err == nil {
		t.Fatal("empty classes")
	}
	if _, err := New([]res.Resources{{}}); err == nil {
		t.Fatal("invalid class")
	}
}
