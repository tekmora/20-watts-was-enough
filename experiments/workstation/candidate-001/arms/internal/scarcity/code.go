// Package scarcity implements the A4 context channel. See
// experiments/candidates/001-adaptive-topology.md (Cluster-placement track,
// Arms, A4) and experiments/candidates/013-deficit-capability-routing.md
// (State and units). NO_RESULT development code; no scientific evidence.
package scarcity

import "fmt"

const (
	MessageBits = 24
	RateBits    = 24
)

// Code carries three two-bit fields in cpu_m, memory_Mi and slots order.
type Code struct{ CPU, Mem, Slots uint8 }

// Encode refuses values that cannot fit their two-bit fields.
func (c Code) Encode() (byte, error) {
	if c.CPU > 3 || c.Mem > 3 || c.Slots > 3 {
		return 0, fmt.Errorf("scarcity encode: field exceeds two bits")
	}
	return c.CPU<<4 | c.Mem<<2 | c.Slots, nil
}

// Decode refuses reserved high bits rather than silently masking them.
func Decode(b byte) (Code, error) {
	if b&0xc0 != 0 {
		return Code{}, fmt.Errorf("scarcity decode: reserved bits set in %02x", b)
	}
	return Code{CPU: b >> 4, Mem: b >> 2 & 3, Slots: b & 3}, nil
}

// Versioned occupies three payload bytes: one code byte and a uint16 version.
// A receiver instance belongs to one aggregator epoch; replace it on epoch change.
type Versioned struct {
	Code    Code
	Version uint16
}

// Traffic accounts messages and payload bytes, excluding transport envelopes.
type Traffic struct{ Count, Bytes uint64 }
