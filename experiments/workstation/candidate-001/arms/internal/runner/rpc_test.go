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

func loopback(t *testing.T, e *Executor, id driver.Peer) *wire.Conn {
	t.Helper()
	listener, err := wire.Listen("127.0.0.1:0", 1, time.Second, time.Second)
	require(t, err == nil, "loopback listener unavailable: %v", err)
	t.Cleanup(func() { require(t, listener.Close() == nil, "listener close") })
	client, err := wire.Dial(e.group.Context, listener.Addr().String(), wire.ReplicaAgent, time.Second, time.Second)
	require(t, err == nil, "loopback dial: %v", err)
	peer, err := listener.Accept(wire.ReplicaAgent)
	require(t, err == nil, "accept: %v", err)
	require(t, e.AddPeer(id, client) == nil, "add reader")
	return peer
}
func serveReply(t *testing.T, g *Group, peer *wire.Conn, accepted bool) {
	t.Helper()
	serveReplyOptional(t, g, peer, accepted, false)
}
func serveReplyOptional(t *testing.T, g *Group, peer *wire.Conn, accepted, optional bool) {
	t.Helper()
	err := g.Start("test-agent", func(ctx context.Context) error {
		request, err := recvTest(t, peer)
		if err != nil {
			// An optional request stays absent when the commit admission guard drops it;
			// fixture teardown then closes the socket before joining this task.
			if optional {
				return nil
			}
			return fmt.Errorf("test agent receive: %w", err)
		}
		if request.ID != "rpc/0/1" || request.Type != "admit" {
			return fmt.Errorf("test agent: wrong RPC identity %s/%s", request.ID, request.Type)
		}
		reply, err := wire.Encode(request.ID, wire.AdmitResult{Accepted: accepted})
		if err != nil {
			return fmt.Errorf("test reply encode: %w", err)
		}
		if err := peer.Send(reply); err != nil {
			return fmt.Errorf("test reply send: %w", err)
		}
		return nil
	})
	require(t, err == nil, "server task: %v", err)
}
func reservation() agent.Reservation {
	return agent.Reservation{ID: "pod/0/1/0", PodUID: "pod", Owner: 0, Node: 0, Req: res.Resources{CPUm: 1, MemMi: 1, Slots: 1}, Deadline: instant().Add(time.Hour)}
}
func rpcFor(t *testing.T, timing Timing) (*RPCClient, *Executor, *Group) {
	t.Helper()
	e, g := executorFor(t, 1, 8, timing, &fakeAPI{})
	client, err := NewRPCClient(e, 0, 10, [4]driver.Peer{0, 1, 2, 3})
	require(t, err == nil, "RPC client: %v", err)
	e.UseRPC(client)
	return client, e, g
}
func TestRPCAcceptedRejected(t *testing.T) {
	for _, accepted := range []bool{true, false} {
		t.Run(fmt.Sprint(accepted), func(t *testing.T) {
			client, e, g := rpcFor(t, fakeTiming())
			peer := loopback(t, e, 0)
			serveReply(t, g, peer, accepted)
			got, err := admitTest(t, client, reservation(), instant())
			require(t, err == nil && got == accepted, "admit: %v %v", got, err)
			require(t, e.Counters().AdmitTransport == 0 && len(client.waiting) == 0, "RPC counters: %+v", e.Counters())
			if accepted {
				client.Release(reservation().ID, "binding_completion", instant())
				env, err := recvTest(t, peer)
				require(t, err == nil, "release receive: %v", err)
				msg, err := wire.Decode(env)
				release, ok := msg.(wire.Release)
				require(t, err == nil && ok && release.ID == reservation().ID && release.Reason == "binding_completion", "release: %v %v", msg, err)
			}
		})
	}
}
func TestRPCTimeoutRelease(t *testing.T) {
	timeout := make(chan time.Time, 1)
	timing := fakeTiming()
	timing.After = func(time.Duration) <-chan time.Time { return timeout }
	client, e, g := rpcFor(t, timing)
	peer := loopback(t, e, 0)
	releases := make(chan wire.Release, 1)
	err := g.Start("test-timeout-agent", func(context.Context) error { return timeoutAgent(t, peer, timeout, releases) })
	require(t, err == nil, "agent: %v", err)
	accepted, err := admitTest(t, client, reservation(), instant())
	require(t, err == nil && !accepted, "timeout must reject without error: %v %v", accepted, err)
	release := receiveTest(t, "timeout Release", releases)
	require(t, release.ID == reservation().ID && release.Reason == "admit_timeout", "timeout debit leaked: %+v", release)
	require(t, e.Counters().AdmitTransport == 1 && len(client.waiting) == 0, "timeout counters: %+v", e.Counters())
}
func TestRPCStaleDropped(t *testing.T) {
	_, e, _ := rpcFor(t, fakeTiming())
	peer := loopback(t, e, 0)
	env, err := wire.Encode("rpc/0/999", wire.AdmitResult{Accepted: true})
	require(t, err == nil, "stale encode: %v", err)
	require(t, peer.Send(env) == nil, "stale send")
	barrier, err := wire.Encode("barrier", wire.AdmitResult{})
	require(t, err == nil && peer.Send(barrier) == nil, "barrier send: %v", err)
	event, err := nextTest(t, e, e.group.Context, time.Time{})
	frame, ok := event.(driver.Frame)
	require(t, err == nil && ok && frame.Envelope.ID == "barrier", "stale reply reached loop: %v %v", event, err)
	require(t, e.Counters().RPCStale == 1 && len(e.source.events) == 0, "stale accounting: %+v", e.Counters())
}
func TestRPCClosedPeer(t *testing.T) {
	client, e, _ := rpcFor(t, fakeTiming())
	peer := loopback(t, e, 0)
	require(t, peer.Close() == nil, "peer close")
	accepted, err := admitTest(t, client, reservation(), instant())
	require(t, err == nil && !accepted && e.Counters().AdmitTransport == 1, "closed peer: %v %v %+v", accepted, err, e.Counters())
}
func TestRPCInvalidAndUnreachable(t *testing.T) {
	client, e, _ := rpcFor(t, fakeTiming())
	r := reservation()
	r.Node = -1
	accepted, err := admitTest(t, client, r, instant())
	require(t, err != nil && !accepted && e.Counters().AdmitTransport == 0, "invalid reservation accepted")
	accepted, err = admitTest(t, client, reservation(), instant())
	require(t, err == nil && !accepted && e.Counters().AdmitTransport == 1, "missing peer: %v %v", accepted, err)
	client.Release("unknown", "test", instant())
	require(t, e.Counters().ReleaseUndeliverable == 1, "missing release route uncounted")
}

func timeoutAgent(t *testing.T, peer *wire.Conn, timeout chan<- time.Time, releases chan<- wire.Release) error {
	request, err := recvTest(t, peer)
	if err != nil {
		return fmt.Errorf("timeout receive: %w", err)
	}
	if request.Type != "admit" {
		return fmt.Errorf("timeout expected admit")
	}
	timeout <- instant()
	env, err := recvTest(t, peer)
	if err != nil {
		return fmt.Errorf("timeout release: %w", err)
	}
	msg, err := wire.Decode(env)
	if err != nil {
		return fmt.Errorf("timeout invalid release: %w", err)
	}
	release, ok := msg.(wire.Release)
	if !ok {
		return fmt.Errorf("timeout wrong release type %T", msg)
	}
	releases <- release
	return nil
}

func TestRPCWaitingAndRouteBounds(t *testing.T) {
	client, _, _ := rpcFor(t, fakeTiming())
	id, _, err := client.register(0, "first")
	require(t, err == nil, "register: %v", err)
	_, _, err = client.register(1, "second")
	require(t, err != nil && len(client.waiting) == 1, "waiting map exceeded Workers")
	client.finishCall(id, "first", false)
	require(t, len(client.routes) == 0 && len(client.waiting) == 0, "rejected route retained")
	client.maxPods = 1
	id, _, err = client.register(0, "first")
	require(t, err == nil, "register route: %v", err)
	client.remove(id)
	_, _, err = client.register(0, "second")
	require(t, err != nil && len(client.routes) == 1, "route bound exceeded")
}

type admitAnswer struct {
	accepted bool
	err      error
}

func startAdmit(t *testing.T, c *RPCClient, g *Group) <-chan admitAnswer {
	t.Helper()
	done := make(chan admitAnswer, 1)
	err := g.Start("test-admit", func(context.Context) error {
		accepted, err := c.Admit(reservation(), instant())
		done <- admitAnswer{accepted, err}
		return nil
	})
	require(t, err == nil, "start admit: %v", err)
	return done
}
func TestRPCReplyPeer(t *testing.T) {
	for _, tc := range []struct {
		name     string
		peer     driver.Peer
		accepted bool
	}{
		{"wrong_peer", 1, false}, {"matching_peer", 0, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			timer := make(chan time.Time, 1)
			timing := fakeTiming()
			timing.After = func(time.Duration) <-chan time.Time { return timer }
			client, e, g := rpcFor(t, timing)
			peers := [2]*wire.Conn{loopback(t, e, 0), loopback(t, e, 1)}
			done := startAdmit(t, client, g)
			request, err := recvTest(t, peers[0])
			require(t, err == nil, "admit request: %v", err)
			reply, err := wire.Encode(request.ID, wire.AdmitResult{Accepted: true})
			require(t, err == nil && peers[tc.peer].Send(reply) == nil, "reply: %v", err)
			barrier, err := wire.Encode("barrier", wire.AdmitResult{})
			require(t, err == nil && peers[tc.peer].Send(barrier) == nil, "barrier: %v", err)
			event, err := nextTest(t, e, g.Context, time.Time{})
			frame, ok := event.(driver.Frame)
			require(t, err == nil && ok && frame.Envelope.ID == "barrier", "reply barrier: %v %v", event, err)
			if !tc.accepted {
				require(t, e.Counters().RPCStale == 1, "wrong peer not stale: %+v", e.Counters())
				select {
				case answer := <-done:
					t.Fatalf("wrong peer settled call: %+v", answer)
				default:
				}
				client.mu.Lock()
				waiting := len(client.waiting)
				client.mu.Unlock()
				require(t, waiting == 1, "wrong peer removed waiter")
				timer <- instant().Add(e.opts.RequestTimeout)
			}
			answer := receiveTest(t, "RPC reply or request timeout", done)
			require(t, answer.err == nil && answer.accepted == tc.accepted, "reply answer: %+v", answer)
			require(t, e.Counters().AdmitTransport == uint64(1-boolInt(tc.accepted)), "timeout accounting: %+v", e.Counters())
		})
	}
}
func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}
