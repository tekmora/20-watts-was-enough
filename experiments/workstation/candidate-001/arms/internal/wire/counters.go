package wire

import (
	"fmt"
	"sync/atomic"
)

type Channel string

const (
	ReplicaAgent      Channel = "replica_agent"
	AgentReplica      Channel = "agent_replica"
	ReplicaAggregator Channel = "replica_aggregator"
	AgentAggregator   Channel = "agent_aggregator"
	AggregatorAgent   Channel = "aggregator_agent"
)

// Traffic counts accepted frames and actual wire bytes, including bytes read
// before refusal or transport failure. Refused frames do not count as accepted.
type Traffic struct{ Sent, Received, SentBytes, ReceivedBytes, Refused uint64 }
type Snapshot struct {
	ReplicaAgent, AgentReplica, ReplicaAggregator, AgentAggregator, AggregatorAgent Traffic
	RefusedConnections                                                              uint64
}
type traffic struct{ sent, received, sentBytes, receivedBytes, refused atomic.Uint64 }

// Counters is owned by a listener or dialed connection, never global.
type Counters struct {
	channels           [5]traffic
	refusedConnections atomic.Uint64
}

func (c *Counters) Snapshot() Snapshot {
	var out [5]Traffic
	for i := range c.channels {
		m := &c.channels[i]
		out[i] = Traffic{m.sent.Load(), m.received.Load(), m.sentBytes.Load(), m.receivedBytes.Load(), m.refused.Load()}
	}
	return Snapshot{out[0], out[1], out[2], out[3], out[4], c.refusedConnections.Load()}
}
func channelIndex(ch Channel) (int, error) {
	switch ch {
	case ReplicaAgent:
		return 0, nil
	case AgentReplica:
		return 1, nil
	case ReplicaAggregator:
		return 2, nil
	case AgentAggregator:
		return 3, nil
	case AggregatorAgent:
		return 4, nil
	default:
		return 0, fmt.Errorf("wire channel: unknown channel %q", ch)
	}
}
func messageChannel(kind string) Channel {
	switch kind {
	case "admit", "enqueue", "release", "accept", "cancel":
		return ReplicaAgent
	case "admit_result", "offer", "accept_result":
		return AgentReplica
	case "replica_report":
		return ReplicaAggregator
	case "agent_report":
		return AgentAggregator
	case "versioned_code":
		return AggregatorAgent
	default:
		return ""
	}
}
func compatible(a, b Channel) bool {
	return a == b || a == ReplicaAgent && b == AgentReplica || a == AgentReplica && b == ReplicaAgent ||
		a == AgentAggregator && b == AggregatorAgent || a == AggregatorAgent && b == AgentAggregator
}
