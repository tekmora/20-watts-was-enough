package runner

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/agent"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/driver"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/res"
	"github.com/cordanaLLM/20-watts-was-enough/experiments/workstation/candidate-001/arms/internal/wire"
)

func cellProcess(t *testing.T, command Command, index int, now *time.Time) *Process {
	t.Helper()
	c, err := Parse(command, flagArgs(command, "A4"))
	require(t, err == nil, "cell config: %v", err)
	c.Index, c.Replicas = index, 1
	g, err := NewGroup(t.Context(), c.Workers+c.PeerLimit()+6)
	require(t, err == nil, "cell group: %v", err)
	timing := joinTiming()
	timing.Now = func() time.Time { return *now }
	p := &Process{Config: c, Group: g, deps: Dependencies{Timing: timing, Dial: wire.Dial, Listen: wire.Listen, Write: func(string, Record) error { return nil }}, Informers: make(map[string]func() any), listeners: make(map[string]*wire.Listener), dialed: make(map[string]driver.Peer)}
	require(t, p.InitExecutor(&fakeAPI{}, &fakeAPI{}, func() bool { return true }) == nil, "cell executor")
	nodes := make([]Node, c.Nodes)
	for i := range nodes {
		nodes[i] = Node{Index: i, Allocatable: res.Resources{CPUm: 100, MemMi: 100, Slots: 10}}
	}
	if command == AggregatorCommand {
		nodes = nil
	}
	require(t, p.SetRole(nodes) == nil, "cell role")
	t.Cleanup(func() {
		g.Cancel()
		require(t, p.Executor.Close() == nil, "cell close")
		for _, listener := range p.listeners {
			require(t, listener.Close() == nil, "cell listener close")
		}
		if !g.sealed {
			require(t, joinTest(t, g) == nil, "cell join")
		}
	})
	return p
}
func listenCell(t *testing.T, p *Process, channel wire.Channel, base driver.Peer) string {
	t.Helper()
	require(t, p.Listen(string(channel), "127.0.0.1:0", channel, base) == nil, "cell listen %s", channel)
	return p.listeners[string(channel)].Addr().String()
}
func dialCell(t *testing.T, p *Process) {
	t.Helper()
	targets := p.targets()
	for i := range targets {
		require(t, p.dial(&targets[i]) == nil && targets[i].connected, "cell dial %s", targets[i].label)
	}
}
func handleCell(t *testing.T, p *Process, event driver.Event, now time.Time) {
	t.Helper()
	effects, err := p.Role.Handle(event, now)
	require(t, err == nil, "cell handle: %v", err)
	for _, effect := range effects {
		require(t, p.Executor.Do(effect) == nil, "cell effect %T", effect)
	}
}
func frameCell(t *testing.T, p *Process, now time.Time) driver.Frame {
	t.Helper()
	event, err := nextTest(t, p.Executor, p.Group.Context, time.Time{})
	frame, ok := event.(driver.Frame)
	require(t, err == nil && ok, "cell frame: %T %v", event, err)
	handleCell(t, p, event, now)
	return frame
}
func TestA4LoopbackCell(t *testing.T) {
	for _, bound := range []int{agent.AgentsPerCell, agent.AgentsPerCell - 1} {
		t.Run(fmt.Sprintf("bound_%d", bound), func(t *testing.T) { testA4Cell(t, bound) })
	}
}
func testA4Cell(t *testing.T, bound int) {
	t.Helper()
	now := instant().Add(-time.Millisecond)
	aggregator := cellProcess(t, AggregatorCommand, 0, &now)
	replicasAddress := listenCell(t, aggregator, wire.ReplicaAggregator, 0)
	agentsAddress := listenCell(t, aggregator, wire.AgentAggregator, wire.MaxConnections)
	agents := make([]*Process, agent.AgentsPerCell)
	replica := cellProcess(t, ReplicaCommand, 0, &now)
	replica.Config.Aggregator, replica.Config.Agents = replicasAddress, nil
	for i := range agents {
		agents[i] = cellProcess(t, AgentCommand, i, &now)
		agents[i].Config.Aggregator = agentsAddress
		replica.Config.Agents = append(replica.Config.Agents, listenCell(t, agents[i], wire.ReplicaAgent, 0))
		dialCell(t, agents[i])
	}
	dialCell(t, replica)
	now = instant().Add(time.Second)
	assertCellReports(t, aggregator, replica, agents, bound, now)
	now = instant().Add(2 * time.Second)
	handleCell(t, aggregator, driver.Timer{}, now)
	for i := 0; i < bound; i++ {
		frame := frameCell(t, agents[i], now)
		require(t, frame.Envelope.Type == "versioned_code" && frame.Peer == agents[i].Config.AggregatorPeer(), "context route: %+v", frame)
		require(t, agents[i].RoleCounters().(driver.AgentCounters).ContextAccepted == 1, "context not applied")
	}
	counters := aggregator.RoleCounters().(driver.AggregatorCounters)
	require(t, counters.CodesSent == uint64(bound) && counters.CodesUndeliverable == uint64(2*agent.AgentsPerCell-bound), "codes: %+v", counters)
	require(t, aggregator.finish(nil) == 0, "aggregator close exit")
	for _, p := range agents {
		closeAggregatorCell(t, p, now)
	}
	now = instant().Add(3 * time.Second)
	for _, p := range agents {
		checkClosedCell(t, p, now)
	}
	now = replica.Config.CellDeadline
	for _, p := range append(agents, replica) {
		finishCell(t, p, now)
	}
}
func closeAggregatorCell(t *testing.T, p *Process, now time.Time) {
	t.Helper()
	event, err := nextTest(t, p.Executor, p.Group.Context, time.Time{})
	closed, ok := event.(driver.PeerClosed)
	require(t, err == nil && ok && closed.Peer == p.Config.AggregatorPeer(), "aggregator closure: %v %v", event, err)
	handleCell(t, p, event, now)
	require(t, p.Group.Context.Err() == nil, "cell stopped on transport loss")
}
func finishCell(t *testing.T, p *Process, now time.Time) {
	t.Helper()
	// Final due wake runs the normal executor/driver loop to cell cancellation.
	_, err := awaitTest(t, "cell deadline run", p.Group.Context, func(ctx context.Context) (struct{}, error) {
		err := driver.Run(ctx, p.Role, p.Executor, p.Executor, clock{p.deps.Timing}, p.Config.MaxEvents)
		return struct{}{}, err
	})
	require(t, err == nil, "cell run: %v", err)
	require(t, p.finish(nil) == 0 && now.Equal(p.Config.CellDeadline), "cell deadline exit")
}

func checkClosedCell(t *testing.T, p *Process, now time.Time) {
	t.Helper()
	handleCell(t, p, driver.Timer{}, now)
	require(t, p.Executor.Emit(p.Group.Context, driver.NodeChange{}), "cell sentinel")
	event, err := nextTest(t, p.Executor, p.Group.Context, time.Time{})
	_, sentinel := event.(driver.NodeChange)
	require(t, err == nil && sentinel, "duplicate aggregator PeerClosed: %T %v", event, err)
	handleCell(t, p, event, now)
}

func assertCellReports(t *testing.T, aggregator, replica *Process, agents []*Process, bound int, now time.Time) {
	t.Helper()
	handleCell(t, aggregator, driver.Timer{}, now)
	handleCell(t, replica, driver.Timer{}, now)
	for i := 0; i < bound; i++ {
		handleCell(t, agents[i], driver.Timer{}, now)
	}
	reports := make(map[string]int, 2)
	for range bound + 1 {
		reports[frameCell(t, aggregator, now).Envelope.Type]++
	}
	require(t, reports["replica_report"] == 1 && reports["agent_report"] == bound, "reports: %v", reports)
	counters := aggregator.RoleCounters().(driver.AggregatorCounters)
	require(t, counters.Observed == uint64(bound+1) && len(counters.ProtocolFaults) == 0, "aggregator: %+v", counters)
}
