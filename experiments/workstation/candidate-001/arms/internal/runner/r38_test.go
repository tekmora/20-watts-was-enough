// R38 startup and counters bounds; NO_RESULT development code.
package runner

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestCountersMaxBytes(t *testing.T) {
	c := processConfig(t)
	c.CountersMaxBytes = 1
	writes := 0
	rc := RunProcess(t.Context(), c, stopDependencies(t, false, &writes))
	require(t, rc == 4 && writes == 0, "oversize reached writer: rc=%d writes=%d", rc, writes)
	_, err := os.Stat(c.CountersOut)
	require(t, errors.Is(err, os.ErrNotExist), "oversize wrote output: %v", err)
	path := filepath.Join(t.TempDir(), "bound.json")
	record := Record{MaxBytes: 1}
	err = WriteCounters(path, record)
	require(t, err != nil, "writer accepted oversize")
	_, err = os.Stat(path)
	require(t, errors.Is(err, os.ErrNotExist), "writer created oversize file: %v", err)
}

func TestR38FlagBounds(t *testing.T) {
	for _, value := range []string{"0", "4097"} {
		_, err := Parse(ReplicaCommand, replaceFlag(flagArgs(ReplicaCommand, "A1"), "rehash-log-max", value))
		require(t, err != nil, "rehash bound %s accepted", value)
	}
	for _, command := range []Command{ReplicaCommand, AgentCommand, AggregatorCommand} {
		arm := "A1"
		if command == AggregatorCommand {
			arm = "A4"
		}
		for _, value := range []string{"0", "1048577"} {
			_, err := Parse(command, replaceFlag(flagArgs(command, arm), "counters-max-bytes", value))
			require(t, err != nil, "counters bound %s accepted", value)
		}
	}
}

func TestCountersExactByteBoundary(t *testing.T) {
	record := Record{MaxBytes: 1048576}
	payload, err := encodeCounters(record)
	require(t, err == nil, "encode: %v", err)
	record.MaxBytes = len(payload)
	path := filepath.Join(t.TempDir(), "exact.json")
	require(t, WriteCounters(path, record) == nil, "exact byte cap refused")
	data, err := os.ReadFile(path)
	require(t, err == nil && len(data) == record.MaxBytes, "exact bytes: %v", err)
	record.MaxBytes--
	path = filepath.Join(t.TempDir(), "small.json")
	require(t, WriteCounters(path, record) != nil, "one byte over cap accepted")
	_, err = os.Stat(path)
	require(t, errors.Is(err, os.ErrNotExist), "over-cap output created: %v", err)
}

func TestR38StartupSnapshot(t *testing.T) {
	e, group := executorFor(t, 0, 8, fakeTiming(), nil)
	p := &Process{Group: group, Executor: e, Config: Config{MaxEvents: 4, APIRequestTimeout: time.Second}, deps: Dependencies{Timing: fakeTiming()}, syncChecks: []func() bool{func() bool { return true }, func() bool { return true }, func() bool { return true }}}
	require(t, p.syncInformers() == nil, "ready informers refused")
	require(t, p.start.InformersSyncedAt != nil && p.start.InformersSyncedAt.Equal(instant()), "wrong sync timestamp: %+v", p.start)
	err := p.missing([]target{{peer: 0}, {peer: 1, connected: true}})
	require(t, err == nil && p.start.PeersClosedAtStart == 1, "startup closure count: %+v %v", p.start, err)
}
