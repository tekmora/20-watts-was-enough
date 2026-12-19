// Package stream implements candidate-001 seeded streams. See
// experiments/candidates/001-adaptive-topology.md, Cluster-placement track, Arms.
// This is NO_RESULT development code; it supplies no scientific evidence.
package stream

import (
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"math/bits"
	"strconv"
)

const dxsmMultiplier uint64 = 0xda942042e4dd58b5

// Generator is the label-seeded PCG64-DXSM, distinct from math/rand/v2.PCG.
// A replica owns its generator; concurrent use requires external serialization.
type Generator struct{ lo, hi, incLo, incHi uint64 }

// New hashes the UTF-8 label into little-endian state and odd increment.
func New(label string) *Generator {
	digest := sha256.Sum256([]byte(label))
	return &Generator{
		lo: binary.LittleEndian.Uint64(digest[:8]), hi: binary.LittleEndian.Uint64(digest[8:16]),
		incLo: binary.LittleEndian.Uint64(digest[16:24]) | 1, incHi: binary.LittleEndian.Uint64(digest[24:]),
	}
}

// Uint64 emits DXSM(state), then advances modulo 2^128 using a 64-bit multiplier.
func (g *Generator) Uint64() uint64 {
	hi := g.hi ^ (g.hi >> 32)
	hi *= dxsmMultiplier
	hi ^= hi >> 48
	out := hi * (g.lo | 1)
	carry, lo := bits.Mul64(g.lo, dxsmMultiplier)
	hi = g.hi*dxsmMultiplier + carry
	g.lo, carry = bits.Add64(lo, g.incLo, 0)
	g.hi, _ = bits.Add64(hi, g.incHi, carry)
	return out
}

// Uniform uses the candidate-001 midpoint conversion, strictly inside (0, 1).
func (g *Generator) Uniform() float64 { return (float64(g.Uint64()>>12) + 0.5) / (1 << 52) }

// Bounded returns an unbiased value in [0, span), or a rejection-cap error.
func (g *Generator) Bounded(span uint64) (uint64, error) { return bounded(g, span) }

type source interface{ Uint64() uint64 }

func bounded(rng source, span uint64) (uint64, error) {
	if span == 0 {
		return 0, fmt.Errorf("stream bounded: span must be positive")
	}
	// Unsigned negation computes 2^64 mod span without representing 2^64.
	remainder := -span % span
	limit := -remainder
	for range 10000 {
		draw := rng.Uint64()
		if remainder == 0 || draw < limit {
			return draw % span, nil
		}
	}
	return 0, fmt.Errorf("stream bounded: 10000-attempt rejection cap exhausted")
}

// Label validates the JS registry contract; probe streams pair A1, A3 and A3f.
func Label(seed uint32, phase, scope, canonicalID string) (string, error) {
	if !oneOf(phase, []string{"development", "confirmation", "transfer", "ablation"}) {
		return "", fmt.Errorf("stream label: invalid phase %q", phase)
	}
	if !oneOf(scope, []string{"nodes", "arrivals", "classes", "lifetimes", "order", "analysis", "probe", "shard"}) {
		return "", fmt.Errorf("stream label: invalid scope %q", scope)
	}
	if !validCanonicalID(canonicalID) {
		return "", fmt.Errorf("stream label: canonical ID must be unpadded ASCII decimal")
	}
	var bytes [8]byte
	binary.LittleEndian.PutUint64(bytes[:], uint64(seed))
	return fmt.Sprintf("c001.v1|%s|cluster-placement|%X|%s|%s", phase, bytes, scope, canonicalID), nil
}

func validCanonicalID(id string) bool {
	if len(id) == 0 || (len(id) > 1 && id[0] == '0') {
		return false
	}
	for i := range len(id) {
		if id[i] < '0' || id[i] > '9' {
			return false
		}
	}
	return true
}

func oneOf(value string, values []string) bool {
	for _, candidate := range values {
		if value == candidate {
			return true
		}
	}
	return false
}

// ArmCanonicalID encodes a trace, scenario and replica without decimal padding.
// The two trailing digits reserve indices 0..9; overflow is rejected.
func ArmCanonicalID(traceID uint64, scenarioIndex, replicaIndex int) (string, error) {
	if scenarioIndex < 0 || scenarioIndex > 9 || replicaIndex < 0 || replicaIndex > 9 {
		return "", fmt.Errorf("arm canonical ID: scenario and replica indices must be in [0, 9]")
	}
	suffix := uint64(scenarioIndex*10 + replicaIndex)
	if traceID > (^uint64(0)-suffix)/100 {
		return "", fmt.Errorf("arm canonical ID: trace ID overflows uint64")
	}
	return strconv.FormatUint(traceID*100+suffix, 10), nil
}
