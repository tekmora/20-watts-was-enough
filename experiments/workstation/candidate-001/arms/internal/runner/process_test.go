package runner

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/driver"
)

type idleRole struct{}

func (idleRole) Wake() time.Time                                         { return time.Time{} }
func (idleRole) Handle(driver.Event, time.Time) ([]driver.Effect, error) { return nil, nil }
func stopDependencies(t *testing.T, leaseLost bool, writes *int) Dependencies {
	t.Helper()
	return Dependencies{Timing: fakeTiming(), Write: func(path string, r Record) error { *writes++; return WriteCounters(path, r) }, Setup: func(ctx context.Context, p *Process) error {
		if err := p.InitExecutor(nil, nil, nil); err != nil {
			return err
		}
		p.Role = idleRole{}
		p.RoleCounters = func() any { return map[string]int{"events": 0} }
		if leaseLost {
			p.Group.Fail(StopError{Code: 1, Reason: "lease-lost"})
		} else {
			p.Group.Cancel()
		}
		return nil
	}}
}
func processConfig(t *testing.T) Config {
	t.Helper()
	c, err := Parse(AgentCommand, replaceFlag(flagArgs(AgentCommand, "A1"), "counters-out", filepath.Join(t.TempDir(), "counters.json")))
	require(t, err == nil, "flags: %v", err)
	return c
}
func TestStopCountersExclusive(t *testing.T) {
	c := processConfig(t)
	writes := 0
	rc := RunProcess(t.Context(), c, stopDependencies(t, false, &writes))
	require(t, rc == 0 && writes == 1, "stop rc=%d writes=%d", rc, writes)
	before, err := os.ReadFile(c.CountersOut)
	require(t, err == nil, "counters read: %v", err)
	var record Record
	require(t, json.Unmarshal(before, &record) == nil, "invalid JSON")
	require(t, record.Schema == "c001.arm-counters.v1" && record.Stop.Reason == "requested-stop" && record.Command == string(AgentCommand), "wrong counters: %+v", record)
	info, err := os.Stat(c.CountersOut)
	require(t, err == nil && info.Mode().Perm() == 0600, "counters mode: %v %v", info, err)
	rc = RunProcess(t.Context(), c, stopDependencies(t, false, &writes))
	after, err := os.ReadFile(c.CountersOut)
	require(t, rc == 4 && writes == 2 && err == nil && string(before) == string(after), "existing counters overwritten: rc=%d", rc)
}
func TestLeaseLossExitAndCounters(t *testing.T) {
	c := processConfig(t)
	writes := 0
	rc := RunProcess(t.Context(), c, stopDependencies(t, true, &writes))
	require(t, rc == 1 && writes == 1, "lease loss rc=%d writes=%d", rc, writes)
	file, err := os.ReadFile(c.CountersOut)
	require(t, err == nil, "read: %v", err)
	var record Record
	require(t, json.Unmarshal(file, &record) == nil && record.Stop.Reason == "lease-lost", "lease reason: %+v", record)
}
func TestFailureAndCounterWriteExit(t *testing.T) {
	for _, tc := range []struct {
		name       string
		writeError bool
		want       int
	}{{"run_failure", false, 3}, {"write_failure", true, 4}} {
		t.Run(tc.name, func(t *testing.T) {
			c := processConfig(t)
			d := Dependencies{Timing: fakeTiming(), Setup: func(context.Context, *Process) error { return errors.New("node set failure") }}
			writes := 0
			d.Write = func(path string, r Record) error {
				writes++
				if tc.writeError {
					return errors.New("write failure")
				}
				return WriteCounters(path, r)
			}
			require(t, RunProcess(t.Context(), c, d) == tc.want && writes == 1, "wrong failure exit")
		})
	}
}
func TestNodeSetCompleteAndFrozen(t *testing.T) {
	e, g := executorFor(t, 0, 8, fakeTiming(), nil)
	set, err := NewNodeSet(2, e)
	require(t, err == nil, "node set: %v", err)
	node := func(index int) Node { return Node{Index: index} }
	set.Change(g.Context, false, node(0))
	_, err = set.Freeze()
	require(t, err != nil, "incomplete node set accepted")
	set.Change(g.Context, false, node(1))
	nodes, err := set.Freeze()
	require(t, err == nil && len(nodes) == 2 && nodes[0].Index == 0 && nodes[1].Index == 1, "dense snapshot: %v %v", nodes, err)
	set.Change(g.Context, true, node(0))
	event, err := nextTest(t, e, g.Context, time.Time{})
	change, ok := event.(driver.NodeChange)
	require(t, err == nil && ok && change.Deleted && change.Node.Index == 0, "frozen change lost: %v %v", event, err)
}

func TestProcessCeiling(t *testing.T) {
	for _, tc := range []struct {
		name  string
		extra time.Duration
		want  int
	}{
		{"exact", 0, 0}, {"one_ns_later", time.Nanosecond, 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := processConfig(t)
			c.CellDeadline = instant().Add(ProcessCeiling - StopBound + tc.extra)
			writes := 0
			d := stopDependencies(t, false, &writes)
			setup := d.Setup
			d.Setup = func(ctx context.Context, p *Process) error {
				deadline, ok := ctx.Deadline()
				require(t, ok && deadline.Equal(c.CellDeadline.Add(StopBound)), "group deadline %v", deadline)
				return setup(ctx, p)
			}
			rc := RunProcess(t.Context(), c, d)
			require(t, rc == tc.want && writes == 1, "ceiling rc=%d writes=%d", rc, writes)
			data, err := os.ReadFile(c.CountersOut)
			require(t, err == nil, "ceiling counters: %v", err)
			var record Record
			err = json.Unmarshal(data, &record)
			require(t, err == nil && record.Command == string(AgentCommand), "ceiling record: %v", err)
			if tc.want == 2 {
				require(t, record.Stop.Reason == "process-ceiling", "reason: %s", record.Stop.Reason)
			}
		})
	}
}
func TestSignalRunDeadline(t *testing.T) {
	before := time.Now()
	rc := SignalRun(nil, func(ctx context.Context, _ []string) int {
		deadline, ok := ctx.Deadline()
		require(t, ok && !deadline.After(time.Now().Add(ProcessCeiling)) && !deadline.Before(before), "signal deadline %v", deadline)
		return 7
	})
	require(t, rc == 7, "signal entry rc %d", rc)
}
