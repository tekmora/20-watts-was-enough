package wire

import (
	"context"
	"errors"
	"fmt"
	"net"
	"strconv"
	"sync"
	"time"
)

const (
	MaxConnections = 64
	MaxBody        = 65536
	IODeadline     = time.Second
)

// Listener adds no goroutines. Caller drives Accept and owns connection loops;
// Close interrupts Accept and closes all at most 64 admitted connections.
// Excess connections are accepted then immediately closed by Accept.
type Listener struct {
	listener     net.Listener
	deadline     time.Duration
	idleDeadline time.Duration
	max          int
	mu           sync.Mutex
	active       map[*Conn]bool
	closed       bool
	counters     Counters
}

// Listen uses separate frame-I/O and idle deadlines (R30(f));
// 0 < ioDeadline <= idleDeadline <= one hour.
func Listen(addr string, maxConns int, ioDeadline, idleDeadline time.Duration) (*Listener, error) {
	if err := loopbackAddress(addr); err != nil {
		return nil, fmt.Errorf("wire listen: %w", err)
	}
	if maxConns < 1 || maxConns > MaxConnections || ioDeadline <= 0 || idleDeadline < ioDeadline || idleDeadline > time.Hour {
		return nil, fmt.Errorf("wire listen: connections must be 1..64 and 0 < I/O deadline <= idle deadline <= one hour")
	}
	socket, err := net.Listen("tcp4", addr)
	if err != nil {
		return nil, fmt.Errorf("wire listen socket: %w", err)
	}
	return &Listener{listener: socket, deadline: ioDeadline, idleDeadline: idleDeadline, max: maxConns, active: make(map[*Conn]bool)}, nil
}
func loopbackAddress(addr string) error {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return fmt.Errorf("address parse: %w", err)
	}
	if host != "127.0.0.1" || port == "" {
		return fmt.Errorf("address: require 127.0.0.1 and numeric port")
	}
	if _, err := strconv.ParseUint(port, 10, 16); err != nil {
		return fmt.Errorf("address port: %w", err)
	}
	return nil
}
func (l *Listener) Addr() net.Addr     { return l.listener.Addr() }
func (l *Listener) Counters() Snapshot { return l.counters.Snapshot() }

// Accept's channel identifies this control port; replica/agent and agent/aggregator
// connections carry replies on their reverse message channels. Replica/aggregator
// connections carry only reports. No connection-count permit is queued.
func (l *Listener) Accept(channel Channel) (*Conn, error) {
	if _, err := channelIndex(channel); err != nil {
		return nil, fmt.Errorf("wire accept: %w", err)
	}
	socket, err := l.listener.Accept()
	if err != nil {
		return nil, fmt.Errorf("wire accept socket: %w", err)
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed || len(l.active) >= l.max {
		l.counters.refusedConnections.Add(1)
		return nil, errors.Join(fmt.Errorf("wire accept: connection limit or closed listener"), socket.Close())
	}
	c := newConn(socket, channel, l.deadline, l.idleDeadline, &l.counters)
	c.release = func() { l.mu.Lock(); delete(l.active, c); l.mu.Unlock() }
	l.active[c] = true
	return c, nil
}
func (l *Listener) Close() error {
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return nil
	}
	l.closed = true
	connections := make([]*Conn, 0, len(l.active))
	for c := range l.active {
		connections = append(connections, c)
	}
	l.mu.Unlock()
	err := l.listener.Close()
	// At most max <= 64 entries; release callbacks never run under l.mu.
	for _, c := range connections {
		err = errors.Join(err, c.Close())
	}
	if err != nil {
		return fmt.Errorf("wire listener close: %w", err)
	}
	return nil
}

// Dial uses separate frame-I/O and idle deadlines (R30(f));
// 0 < ioDeadline <= idleDeadline <= one hour.
func Dial(ctx context.Context, addr string, channel Channel, ioDeadline, idleDeadline time.Duration) (*Conn, error) {
	if ctx == nil || ioDeadline <= 0 || idleDeadline < ioDeadline || idleDeadline > time.Hour {
		return nil, fmt.Errorf("wire dial: context and 0 < I/O deadline <= idle deadline <= one hour required")
	}
	if err := loopbackAddress(addr); err != nil {
		return nil, fmt.Errorf("wire dial: %w", err)
	}
	if _, err := channelIndex(channel); err != nil {
		return nil, fmt.Errorf("wire dial: %w", err)
	}
	socket, err := (&net.Dialer{Timeout: ioDeadline}).DialContext(ctx, "tcp4", addr)
	if err != nil {
		return nil, fmt.Errorf("wire dial socket: %w", err)
	}
	return newConn(socket, channel, ioDeadline, idleDeadline, &Counters{}), nil
}
