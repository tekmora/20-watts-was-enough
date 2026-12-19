package wire

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"sync"
	"time"
)

// Conn permits one concurrent reader and one writer. R30(f) bounds idle wait
// separately; the first prefix byte starts the frame-I/O deadline.
// No worker goroutine is created. The caller closes it on context cancellation.
type Conn struct {
	socket          net.Conn
	channel         Channel
	deadline        time.Duration
	idleDeadline    time.Duration
	counters        *Counters
	readMu, writeMu sync.Mutex
	closeOnce       sync.Once
	closeErr        error
	release         func()
}

func newConn(socket net.Conn, channel Channel, deadline, idleDeadline time.Duration, counters *Counters) *Conn {
	return &Conn{socket: socket, channel: channel, deadline: deadline, idleDeadline: idleDeadline, counters: counters}
}
func (c *Conn) Counters() Snapshot { return c.counters.Snapshot() }
func (c *Conn) Close() error {
	c.closeOnce.Do(func() {
		c.closeErr = c.socket.Close()
		if c.release != nil {
			c.release()
		}
	})
	if c.closeErr != nil {
		return fmt.Errorf("wire connection close: %w", c.closeErr)
	}
	return nil
}
func (c *Conn) metric(ch Channel) *traffic {
	// Sources are validated at construction or by Decode before this call.
	switch ch {
	case ReplicaAgent:
		return &c.counters.channels[0]
	case AgentReplica:
		return &c.counters.channels[1]
	case ReplicaAggregator:
		return &c.counters.channels[2]
	case AgentAggregator:
		return &c.counters.channels[3]
	default: // Only AggregatorAgent remains in the validated vocabulary.
		return &c.counters.channels[4]
	}
}
func (c *Conn) refuse(err error) error {
	c.metric(c.channel).refused.Add(1)
	return errors.Join(fmt.Errorf("wire refused frame: %w", err), c.Close())
}
func (c *Conn) Send(msg Envelope) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if _, err := Decode(msg); err != nil {
		return c.refuse(err)
	}
	channel := messageChannel(msg.Type)
	if !compatible(c.channel, channel) {
		return c.refuse(fmt.Errorf("message outside control channel"))
	}
	body, err := json.Marshal(msg)
	if err != nil {
		return c.refuse(fmt.Errorf("marshal envelope: %w", err))
	}
	if len(body) < 1 || len(body) > MaxBody {
		return c.refuse(fmt.Errorf("body length %d", len(body)))
	}
	frame := make([]byte, 4+len(body))
	binary.BigEndian.PutUint32(frame, uint32(len(body))) //#nosec G115 -- 1 <= len(body) <= MaxBody (65536) is checked just above
	copy(frame[4:], body)
	if err := c.socket.SetWriteDeadline(time.Now().Add(c.deadline)); err != nil {
		return fmt.Errorf("wire write deadline: %w", err)
	}
	n, err := c.socket.Write(frame)
	metric := c.metric(channel)
	metric.sentBytes.Add(byteCount(n))
	if err != nil {
		return errors.Join(fmt.Errorf("wire write frame: %w", err), c.Close())
	}
	if n != len(frame) {
		return errors.Join(fmt.Errorf("wire write frame: %w", io.ErrShortWrite), c.Close())
	}
	metric.sent.Add(1)
	return nil
}
func (c *Conn) Recv() (Envelope, error) {
	c.readMu.Lock()
	defer c.readMu.Unlock()
	body, size, err := c.readFrame()
	if err != nil {
		c.metric(c.channel).receivedBytes.Add(byteCount(size))
		return Envelope{}, err
	}
	var msg Envelope
	if err := strictJSON(body, &msg); err != nil {
		c.metric(c.channel).receivedBytes.Add(byteCount(size))
		return Envelope{}, c.refuse(err)
	}
	channel := messageChannel(msg.Type)
	if _, err := Decode(msg); err != nil {
		c.metric(c.channel).receivedBytes.Add(byteCount(size))
		return Envelope{}, c.refuse(err)
	}
	if !compatible(c.channel, channel) {
		c.metric(c.channel).receivedBytes.Add(byteCount(size))
		return Envelope{}, c.refuse(fmt.Errorf("message outside control channel"))
	}
	metric := c.metric(channel)
	metric.receivedBytes.Add(byteCount(size))
	metric.received.Add(1)
	return msg, nil
}

// byteCount converts an io byte or queue count to uint64; a negative count, which the io contracts exclude, counts 0.
func byteCount(n int) uint64 {
	if n < 0 {
		return 0
	}
	return uint64(n)
}

func (c *Conn) readFrame() ([]byte, int, error) {
	if err := c.socket.SetReadDeadline(time.Now().Add(c.idleDeadline)); err != nil {
		return nil, 0, fmt.Errorf("wire read deadline: %w", err)
	}
	var prefix [4]byte
	n, err := io.ReadFull(c.socket, prefix[:1])
	if err != nil {
		return nil, n, errors.Join(fmt.Errorf("wire read length: %w", err), c.Close())
	}
	if err := c.socket.SetReadDeadline(time.Now().Add(c.deadline)); err != nil {
		return nil, n, errors.Join(fmt.Errorf("wire frame deadline: %w", err), c.Close())
	}
	rest, err := io.ReadFull(c.socket, prefix[1:])
	n += rest
	if err != nil {
		return nil, n, errors.Join(fmt.Errorf("wire read length: %w", err), c.Close())
	}
	length := binary.BigEndian.Uint32(prefix[:])
	if length < 1 || length > MaxBody {
		return nil, n, c.refuse(fmt.Errorf("body length %d", length))
	}
	body := make([]byte, int(length))
	got, err := io.ReadFull(c.socket, body)
	if err != nil {
		return nil, n + got, errors.Join(fmt.Errorf("wire read body: %w", err), c.Close())
	}
	return body, n + got, nil
}
