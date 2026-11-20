package wire

import (
	"context"
	"io"
	"net"
	"testing"
	"time"
)

func TestListenAddresses(t *testing.T) {
	for _, addr := range []string{"0.0.0.0:0", "localhost:0", "[::1]:0", "127.0.0.2:0", "127.0.0.1", "127.0.0.1:", "127.0.0.1:-1", "127.0.0.1:65536"} {
		l, err := Listen(addr, 64, time.Second)
		if l != nil {
			closeForTest(t, l)
		}
		if err == nil {
			t.Fatalf("accepted address %q", addr)
		}
	}
	for _, max := range []int{0, 65, -1} {
		if l, err := Listen("127.0.0.1:0", max, time.Second); err == nil {
			closeForTest(t, l)
			t.Fatal("invalid limit")
		}
	}
	if l, err := Listen("127.0.0.1:0", 1, 0); err == nil {
		closeForTest(t, l)
		t.Fatal("zero deadline")
	}
}

// pipeListener replaces only the socket when sandbox loopback is unavailable;
// capacity/refusal accounting still runs through Listener.Accept unchanged.
type pipeListener struct {
	queue  chan net.Conn
	closed chan struct{}
}

func (p *pipeListener) Accept() (net.Conn, error) {
	select {
	case c := <-p.queue:
		return c, nil
	case <-p.closed:
		return nil, net.ErrClosed
	}
}
func (p *pipeListener) Close() error   { close(p.closed); return nil }
func (p *pipeListener) Addr() net.Addr { return &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)} }
func limitListener(t *testing.T) (*Listener, func() net.Conn) {
	t.Helper()
	l, err := Listen("127.0.0.1:0", 64, time.Second)
	if err != nil {
		t.Logf("loopback unavailable: %v; using net.Pipe listener", err)
		p := &pipeListener{queue: make(chan net.Conn, 1), closed: make(chan struct{})}
		l = &Listener{listener: p, max: 64, deadline: time.Second, active: make(map[*Conn]bool)}
		return l, func() net.Conn { a, b := net.Pipe(); p.queue <- b; return a }
	}
	return l, func() net.Conn {
		c, err := net.DialTimeout("tcp4", l.Addr().String(), time.Second)
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
}
func TestListenerLimits(t *testing.T) {
	l, connect := limitListener(t)
	t.Cleanup(func() { closeForTest(t, l) })
	peers := make([]net.Conn, 0, 65)
	accepted := make([]*Conn, 0, 64)
	defer func() {
		for _, p := range peers {
			closeForTest(t, p)
		}
	}()
	for range 64 {
		peers = append(peers, connect())
		c, err := l.Accept(ReplicaAgent)
		if err != nil {
			t.Fatal(err)
		}
		accepted = append(accepted, c)
	}
	extra := connect()
	peers = append(peers, extra)
	if _, err := l.Accept(ReplicaAgent); err == nil {
		t.Fatal("65th connection admitted")
	}
	if err := extra.SetReadDeadline(time.Now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	var one [1]byte
	if _, err := extra.Read(one[:]); err != io.EOF {
		t.Fatalf("extra connection not closed: %v", err)
	}
	if l.Counters().RefusedConnections != 1 {
		t.Fatal("missing refused connection count")
	}
	closeForTest(t, accepted[0])
	peers = append(peers, connect())
	c, err := l.Accept(ReplicaAgent)
	if err != nil {
		t.Fatalf("permit not released: %v", err)
	}
	closeForTest(t, c)
	closeForTest(t, l)
	if _, err := l.Accept(ReplicaAgent); err == nil {
		t.Fatal("accepted after close")
	}
}
func TestDialInvalid(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	cases := []struct {
		ctx      context.Context
		addr     string
		ch       Channel
		deadline time.Duration
	}{
		{nil, "127.0.0.1:0", ReplicaAgent, time.Second},
		{t.Context(), "0.0.0.0:0", ReplicaAgent, time.Second},
		{t.Context(), "127.0.0.1:0", "unknown", time.Second},
		{t.Context(), "127.0.0.1:0", ReplicaAgent, 0},
		{ctx, "127.0.0.1:0", ReplicaAgent, time.Second},
	}
	for _, tc := range cases {
		c, err := Dial(tc.ctx, tc.addr, tc.ch, tc.deadline)
		if c != nil {
			closeForTest(t, c)
		}
		if err == nil {
			t.Fatal("invalid dial accepted")
		}
	}
	l, connect := limitListener(t)
	defer closeForTest(t, l)
	if _, err := l.Accept("unknown"); err == nil {
		t.Fatal("invalid accept channel")
	}
	p := connect()
	defer closeForTest(t, p)
	c, err := l.Accept(ReplicaAgent)
	if err != nil {
		t.Fatal(err)
	}
	if c.Counters() != (Snapshot{}) {
		t.Fatal("empty counters")
	}
}
