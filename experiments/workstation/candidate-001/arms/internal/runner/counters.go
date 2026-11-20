package runner

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"
)

// Snapshot contains the R37 executor accounting for a single process.
type Snapshot struct {
	Events               uint64 `json:"events"`                // Events delivered to the role.
	QueueMax             uint64 `json:"queue_max"`             // Largest sampled producer queue occupancy.
	ProducerWaits        uint64 `json:"producer_waits"`        // Producers that found the queue full.
	Jobs                 uint64 `json:"jobs"`                  // API effects dispatched.
	NotLeadingDrops      uint64 `json:"not_leading_drops"`     // Bindings refused by the lease gate.
	RPCStale             uint64 `json:"rpc_stale"`             // Unmatched or wrong-peer RPC replies.
	AdmitTransport       uint64 `json:"admit_transport"`       // Transport outcomes treated as rejects.
	ReleaseUndeliverable uint64 `json:"release_undeliverable"` // Releases without delivery.
}
type counts struct {
	queueMu                                                sync.Mutex
	events, queueMax, producerWaits, jobs, notLeadingDrops atomic.Uint64
	rpcStale, admitTransport, releaseUndeliverable         atomic.Uint64
}

func (c *counts) snapshot() Snapshot {
	return Snapshot{c.events.Load(), c.queueMax.Load(), c.producerWaits.Load(), c.jobs.Load(), c.notLeadingDrops.Load(), c.rpcStale.Load(), c.admitTransport.Load(), c.releaseUndeliverable.Load()}
}
func (c *counts) occupancy(n int) {
	c.queueMu.Lock()
	defer c.queueMu.Unlock()
	c.queueMax.Store(max(c.queueMax.Load(), uint64(n)))
}

// Stop records why and when the process stopped.
type Stop struct {
	Reason string    `json:"reason"` // Stable stop classification.
	At     time.Time `json:"at"`     // Receiver clock at shutdown.
}

// Record is the common R37(i) counters object; API types remain owned by cmd.
type Record struct {
	Schema    string   `json:"schema"`    // Always c001.arm-counters.v1 on disk.
	Command   string   `json:"command"`   // Executable name.
	Arm       string   `json:"arm"`       // Validated arm label.
	Index     int      `json:"index"`     // Replica or agent index; zero for aggregator.
	Stop      Stop     `json:"stop"`      // Stop classification and receiver time.
	Role      any      `json:"role"`      // Driver counters snapshot.
	API       any      `json:"api"`       // API snapshot, or null without an API client.
	Informers any      `json:"informers"` // Translation snapshots by informer name.
	Wire      any      `json:"wire"`      // Listener and dial snapshots by channel.
	Executor  Snapshot `json:"executor"`  // Executor counters.
}

// WriteCounters exclusively creates one mode-0600 JSON counters file.
func WriteCounters(path string, record Record) error {
	if !filepath.IsAbs(path) {
		return fmt.Errorf("runner counters: absolute path required")
	}
	record.Schema = "c001.arm-counters.v1"
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return fmt.Errorf("runner counters create: %w", err)
	}
	writeErr := json.NewEncoder(file).Encode(record)
	syncErr := file.Sync()
	if err := errors.Join(writeErr, syncErr, file.Close()); err != nil {
		return fmt.Errorf("runner counters write: %w", err)
	}
	return nil
}
