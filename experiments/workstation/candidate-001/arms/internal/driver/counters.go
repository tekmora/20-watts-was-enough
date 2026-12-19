package driver

// RoleCounters contains the shared, flat JSON counters for every process role.
type RoleCounters[C any] struct {
	// Core contains an independent snapshot of the underlying core counters.
	Core C `json:"core"`
	// ProtocolFaults counts dropped frames by protocol reason.
	ProtocolFaults map[string]uint64 `json:"protocol_faults"`
	// PeerRebinds counts replacement connections for an established identity.
	PeerRebinds uint64 `json:"peer_rebinds"`
}

func (c *RoleCounters[C]) roleCounters() *RoleCounters[C] { return c }
func (c *RoleCounters[C]) fault(reason string) {
	if c.ProtocolFaults == nil {
		c.ProtocolFaults = make(map[string]uint64)
	}
	c.ProtocolFaults[reason]++
}
func snapshot[T, C any, P interface {
	*T
	roleCounters() *RoleCounters[C]
}](counts T, core C) T {
	shared := P(&counts).roleCounters()
	shared.Core = core
	shared.ProtocolFaults = copyFaults(shared.ProtocolFaults)
	return counts
}
