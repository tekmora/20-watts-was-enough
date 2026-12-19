package wire

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"testing"
	"time"
)

func closeForTest(t *testing.T, c interface{ Close() error }) {
	t.Helper()
	if err := c.Close(); err != nil {
		t.Errorf("close: %v", err)
	}
}
func pair(t *testing.T, ch Channel, deadline time.Duration) (*Conn, *Conn) {
	t.Helper()
	listener, err := Listen("127.0.0.1:0", 64, deadline, deadline)
	if err != nil {
		t.Logf("loopback unavailable: %v; using net.Pipe", err)
		left, right := net.Pipe()
		a, b := newConn(left, ch, deadline, deadline, &Counters{}), newConn(right, ch, deadline, deadline, &Counters{})
		t.Cleanup(func() { closeForTest(t, a); closeForTest(t, b) })
		return a, b
	}
	t.Cleanup(func() { closeForTest(t, listener) })
	a, err := Dial(t.Context(), listener.Addr().String(), ch, deadline, deadline)
	if err != nil {
		t.Fatal(err)
	}
	b, err := listener.Accept(ch)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { closeForTest(t, a); closeForTest(t, b) })
	return a, b
}
func trafficFor(s Snapshot, ch Channel) Traffic {
	switch ch {
	case ReplicaAgent:
		return s.ReplicaAgent
	case AgentReplica:
		return s.AgentReplica
	case ReplicaAggregator:
		return s.ReplicaAggregator
	case AgentAggregator:
		return s.AgentAggregator
	default:
		return s.AggregatorAgent
	}
}
func transfer(t *testing.T, from, to *Conn, msg Envelope) Envelope {
	t.Helper()
	done := make(chan error, 1)
	go func() { done <- from.Send(msg) }()
	got, err := to.Recv()
	if err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	return got
}
func TestRoundTrip(t *testing.T) {
	for _, msg := range messages() {
		env, err := Encode("id", msg)
		if err != nil {
			t.Fatal(err)
		}
		t.Run(env.Type, func(t *testing.T) {
			ch := messageChannel(env.Type)
			a, b := pair(t, ch, time.Second)
			got := transfer(t, a, b, env)
			again := transfer(t, b, a, got)
			if again.Type != env.Type || again.ID != env.ID || !bytes.Equal(again.Body, env.Body) {
				t.Fatalf("got=%+v", again)
			}
			assertRoundTripCounts(t, a, b, ch, env)
		})
	}
}
func frameBytes(t *testing.T, body []byte, length int) []byte {
	t.Helper()
	frame := make([]byte, 4+len(body))
	binary.BigEndian.PutUint32(frame, uint32(length))
	copy(frame[4:], body)
	return frame
}
func writeRaw(t *testing.T, c *Conn, frame []byte) <-chan error {
	t.Helper()
	done := make(chan error, 1)
	go func() {
		if err := c.socket.SetWriteDeadline(time.Now().Add(time.Second)); err != nil {
			done <- err
			return
		}
		n, err := c.socket.Write(frame)
		if err == nil && n != len(frame) {
			err = io.ErrShortWrite
		}
		done <- err
	}()
	return done
}
func TestFrameLengths(t *testing.T) {
	for _, length := range []int{0, 65536, 65537} {
		t.Run(fmt.Sprint(length), func(t *testing.T) { testFrameLength(t, length) })
	}
}
func testFrameLength(t *testing.T, length int) {
	t.Helper()
	a, b := pair(t, ReplicaAgent, time.Second)
	body := []byte(`{"t":"cancel","id":"r","b":{"ID":"r"}}`)
	if length == 0 {
		body = nil
	} else {
		body = append(body, bytes.Repeat([]byte(" "), length-len(body))...)
	}
	done := writeRaw(t, a, frameBytes(t, body, length))
	env, err := b.Recv()
	valid := length == 65536
	if (err == nil) != valid {
		t.Fatalf("length=%d accepted=%v err=%v", length, err == nil, err)
	}
	writeErr := <-done
	if valid && (writeErr != nil || env.Type != "cancel") {
		t.Fatalf("valid frame: %v %+v", writeErr, env)
	}
	assertFrameCounts(t, b, valid)
	if !valid {
		if _, err := b.Recv(); err == nil {
			t.Fatal("refused connection remained open")
		}
	}
}
func assertFrameCounts(t *testing.T, c *Conn, valid bool) {
	t.Helper()
	want := Traffic{Refused: 1, ReceivedBytes: 4}
	if valid {
		want = Traffic{Received: 1, ReceivedBytes: 65540}
	}
	if got := c.Counters().ReplicaAgent; got != want {
		t.Fatalf("counts=%+v want=%+v", got, want)
	}
}

func TestInvalidFrames(t *testing.T) {
	bodies := []string{
		`{"t":"unknown","id":"r","b":{}}`,
		`{"t":"cancel","id":"r","b":{},"extra":true}`,
		`{"t":"cancel","id":"r","b":{"extra":true}}`,
		`{"t":"cancel","id":"r","b":null}`,
		`{"t":"cancel","b":{}}`,
		`{"t":"cancel","id":"r","b":{}} {}`,
		`{"t":"agent_report","id":"r","b":{}}`,
		`{`,
	}
	for i, body := range bodies {
		t.Run(fmt.Sprint(i), func(t *testing.T) {
			a, b := pair(t, ReplicaAgent, time.Second)
			done := writeRaw(t, a, frameBytes(t, []byte(body), len(body)))
			if _, err := b.Recv(); err == nil {
				t.Fatal("invalid frame accepted")
			}
			if err := <-done; err != nil {
				t.Logf("peer closed while refusing: %v", err)
			}
			if b.Counters().ReplicaAgent.Refused != 1 {
				t.Fatal("missing refusal count")
			}
		})
	}
}
func TestReadDeadline(t *testing.T) {
	a, b := pair(t, ReplicaAgent, 10*time.Millisecond)
	if _, err := b.Recv(); err == nil {
		t.Fatal("silent peer did not time out")
	} else {
		var timed interface{ Timeout() bool }
		if !errors.As(err, &timed) || !timed.Timeout() {
			t.Fatalf("not deadline: %v", err)
		}
	}
	if b.Counters().ReplicaAgent.Received != 0 {
		t.Fatal("timeout counted as frame")
	}
	closeForTest(t, a)
}
func TestBrokenConnection(t *testing.T) {
	a, b := pair(t, ReplicaAgent, time.Second)
	closeForTest(t, a)
	if _, err := b.Recv(); err == nil {
		t.Fatal("broken connection accepted")
	}
	env, err := Encode("r", Cancel{ID: "r"})
	if err != nil {
		t.Fatal(err)
	}
	if err := a.Send(env); err == nil {
		t.Fatal("broken connection write accepted")
	}
}
func TestSendInvalid(t *testing.T) {
	for _, env := range []Envelope{
		{Type: "unknown", ID: "r", Body: json.RawMessage(`{}`)},
		{Type: "agent_report", ID: "r", Body: json.RawMessage(`{}`)},
		{Type: "cancel", ID: "r", Body: json.RawMessage(`{"ID":"` + string(bytes.Repeat([]byte("x"), 65536)) + `"}`)},
	} {
		a, b := pair(t, ReplicaAgent, time.Second)
		if err := a.Send(env); err == nil {
			t.Fatal("invalid send accepted")
		}
		if a.Counters().ReplicaAgent.Refused != 1 {
			t.Fatal("send refusal not counted")
		}
		if _, err := b.Recv(); err == nil {
			t.Fatal("refusal did not close")
		}
	}
}

func TestDuplexCounters(t *testing.T) {
	a, b := pair(t, ReplicaAgent, time.Second)
	request, err := Encode("r", Admit{})
	if err != nil {
		t.Fatal(err)
	}
	reply, err := Encode("r", AdmitResult{Accepted: true})
	if err != nil {
		t.Fatal(err)
	}
	transfer(t, a, b, request)
	transfer(t, b, a, reply)
	if c := a.Counters(); c.ReplicaAgent.Sent != 1 || c.AgentReplica.Received != 1 || c.ReplicaAgent.Received != 0 || c.AgentReplica.Sent != 0 {
		t.Fatalf("directions=%+v", c)
	}
}
func TestWriteDeadline(t *testing.T) {
	left, right := net.Pipe()
	a := newConn(left, ReplicaAgent, 10*time.Millisecond, time.Second, &Counters{})
	defer closeForTest(t, a)
	defer closeForTest(t, right)
	msg, err := Encode("r", Cancel{ID: "r"})
	if err != nil {
		t.Fatal(err)
	}
	err = a.Send(msg)
	var timed interface{ Timeout() bool }
	if !errors.As(err, &timed) {
		t.Fatalf("not deadline: %v", err)
	}
	if !timed.Timeout() || a.Counters().ReplicaAgent.Sent != 0 {
		t.Fatal("silent peer write did not time out")
	}
}

func assertRoundTripCounts(t *testing.T, a, b *Conn, ch Channel, env Envelope) {
	t.Helper()
	raw, err := json.Marshal(env)
	if err != nil {
		t.Fatal(err)
	}
	want := Traffic{Sent: 1, Received: 1, SentBytes: uint64(len(raw) + 4), ReceivedBytes: uint64(len(raw) + 4)}
	if got := trafficFor(a.Counters(), ch); got != want {
		t.Fatalf("client=%+v want=%+v", got, want)
	}
	if got := trafficFor(b.Counters(), ch); got != want {
		t.Fatalf("server=%+v want=%+v", got, want)
	}
}

func tcpPair(t *testing.T, ioDeadline, idleDeadline time.Duration) (*Conn, *Conn) {
	t.Helper()
	listener, err := Listen("127.0.0.1:0", 2, ioDeadline, idleDeadline)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { closeForTest(t, listener) })
	if err := listener.listener.(*net.TCPListener).SetDeadline(time.Now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	a, err := Dial(t.Context(), listener.Addr().String(), ReplicaAgent, ioDeadline, idleDeadline)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { closeForTest(t, a) })
	b, err := listener.Accept(ReplicaAgent)
	if err != nil {
		t.Fatal(err)
	}
	return a, b
}

func TestIdleBeforeFrame(t *testing.T) {
	a, b := tcpPair(t, 50*time.Millisecond, 400*time.Millisecond)
	env, err := Encode("r", Cancel{ID: "r"})
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		time.Sleep(200 * time.Millisecond)
		done <- a.Send(env)
	}()
	got, readErr := b.Recv()
	writeErr := <-done
	if readErr != nil || writeErr != nil || got.Type != env.Type || got.ID != env.ID || !bytes.Equal(got.Body, env.Body) {
		t.Fatalf("frame=%+v read=%v write=%v", got, readErr, writeErr)
	}
	raw, err := json.Marshal(env)
	if err != nil {
		t.Fatal(err)
	}
	want := Traffic{Received: 1, ReceivedBytes: uint64(len(raw) + 4)}
	if got := b.Counters().ReplicaAgent; got != want {
		t.Fatalf("counts=%+v want=%+v", got, want)
	}
}

func TestReadTimeoutCloses(t *testing.T) {
	for _, tc := range []struct {
		name    string
		prefix  []byte
		minimum time.Duration
	}{
		{"idle", nil, 400 * time.Millisecond},
		{"partial_prefix", []byte{0}, 50 * time.Millisecond},
	} {
		t.Run(tc.name, func(t *testing.T) { testReadTimeoutCloses(t, tc.prefix, tc.minimum) })
	}
}

func testReadTimeoutCloses(t *testing.T, prefix []byte, minimum time.Duration) {
	t.Helper()
	a, b := tcpPair(t, 50*time.Millisecond, 400*time.Millisecond)
	if len(prefix) != 0 {
		if err := <-writeRaw(t, a, prefix); err != nil {
			t.Fatal(err)
		}
	}
	deadlines := &readDeadlineConn{Conn: b.socket, want: []time.Duration{400 * time.Millisecond, 50 * time.Millisecond}}
	if len(prefix) == 0 {
		deadlines.want = deadlines.want[:1]
	}
	b.socket = deadlines
	start := time.Now()
	_, err := b.Recv()
	var timed interface{ Timeout() bool }
	if !errors.As(err, &timed) || !timed.Timeout() || time.Since(start) < minimum {
		t.Fatalf("read error=%v elapsed=%s", err, time.Since(start))
	}
	if len(deadlines.want) != 0 {
		t.Fatalf("missing read deadline calls: %v", deadlines.want)
	}
	b.socket = deadlines.Conn
	if _, err := b.Recv(); !errors.Is(err, net.ErrClosed) {
		t.Fatalf("connection not closed: %v", err)
	}
	want := Traffic{ReceivedBytes: uint64(len(prefix))}
	if got := b.Counters().ReplicaAgent; got != want {
		t.Fatalf("counts=%+v want=%+v", got, want)
	}
}

// Observe deadline selection synchronously; scheduler delays can only shorten
// time.Until, so the check needs no wall-clock upper bound on test execution.
type readDeadlineConn struct {
	net.Conn
	want []time.Duration
}

func (c *readDeadlineConn) SetReadDeadline(deadline time.Time) error {
	if len(c.want) == 0 {
		return fmt.Errorf("fixture read deadline: unexpected call")
	}
	limit := c.want[0]
	c.want = c.want[1:]
	if time.Until(deadline) > limit {
		return fmt.Errorf("fixture read deadline: exceeds %s", limit)
	}
	if err := c.Conn.SetReadDeadline(deadline); err != nil {
		return fmt.Errorf("fixture read deadline: %w", err)
	}
	return nil
}

func aggregatorPair(t *testing.T) (*Conn, *Conn) {
	t.Helper()
	listener, err := Listen("127.0.0.1:0", 1, time.Second, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { closeForTest(t, listener) })
	if err := listener.listener.(*net.TCPListener).SetDeadline(time.Now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	dialing, err := Dial(t.Context(), listener.Addr().String(), AgentAggregator, time.Second, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { closeForTest(t, dialing) })
	accepting, err := listener.Accept(AgentAggregator)
	if err != nil {
		t.Fatal(err)
	}
	return dialing, accepting
}
func TestAggregatorDuplex(t *testing.T) {
	dialing, accepting := aggregatorPair(t)
	report, err := Encode("report", AgentReport{})
	if err != nil {
		t.Fatal(err)
	}
	code, err := Encode("code", VersionedCode{})
	if err != nil {
		t.Fatal(err)
	}
	if err := dialing.Send(report); err != nil {
		t.Fatal(err)
	}
	got, err := accepting.Recv()
	if err != nil || got.Type != "agent_report" {
		t.Fatalf("report: %+v %v", got, err)
	}
	if err := accepting.Send(code); err != nil {
		t.Fatal(err)
	}
	got, err = dialing.Recv()
	if err != nil || got.Type != "versioned_code" {
		t.Fatalf("code: %+v %v", got, err)
	}
	assertAggregatorCounts(t, dialing.Counters(), accepting.Counters(), report, code)
}
func assertAggregatorCounts(t *testing.T, dialing, accepting Snapshot, report, code Envelope) {
	t.Helper()
	reportJSON, err := json.Marshal(report)
	if err != nil {
		t.Fatal(err)
	}
	codeJSON, err := json.Marshal(code)
	if err != nil {
		t.Fatal(err)
	}
	up := uint64(len(reportJSON) + 4)
	down := uint64(len(codeJSON) + 4)
	if dialing.AgentAggregator != (Traffic{Sent: 1, SentBytes: up}) || accepting.AgentAggregator != (Traffic{Received: 1, ReceivedBytes: up}) {
		t.Fatalf("up counters: %+v %+v", dialing, accepting)
	}
	if dialing.AggregatorAgent != (Traffic{Received: 1, ReceivedBytes: down}) || accepting.AggregatorAgent != (Traffic{Sent: 1, SentBytes: down}) {
		t.Fatalf("down counters: %+v %+v", dialing, accepting)
	}
}
func TestAggregatorChannelRefusals(t *testing.T) {
	for _, tc := range []struct {
		name    string
		channel Channel
		message any
	}{
		{"replica_code", ReplicaAggregator, VersionedCode{}},
		{"agent_admit", AgentAggregator, Admit{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dialing, accepting := pair(t, tc.channel, time.Second)
			env, err := Encode("refused", tc.message)
			if err != nil {
				t.Fatal(err)
			}
			if err := accepting.Send(env); err == nil {
				t.Fatal("incompatible message accepted")
			}
			if got := trafficFor(accepting.Counters(), tc.channel); got.Refused != 1 {
				t.Fatalf("refusal: %+v", got)
			}
			if _, err := dialing.Recv(); err == nil {
				t.Fatal("refusal left connection open")
			}
		})
	}
}
